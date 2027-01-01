// The SEO data and the Event API of the Delivery API (docs/spec/README.md chapter 17, "SEO 数据与
// 事件"; docs/adr/0023): sitemap index and segments, robots.txt, llms.txt, the redirect table,
// the RSS feed and `/routes/resolve` with 301 and 410, each checked against the contract; the
// Event API with its scope, body checks, own rate limit and CORS; the global defaults as the last
// fallback of the `seo` object. Needs PostgreSQL (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  crawlerListSchema,
  errorSchema,
  eventsResultSchema,
  feedSchema,
  llmsSchema,
  pageSchema,
  postSchema,
  redirectListSchema,
  resolutionSchema,
  robotsSchema,
  sitemapIndexSchema,
  sitemapSegmentSchema,
  MAX_EVENTS_BODY_BYTES,
} from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { activeModules, initializeInstance } from '../instance.ts';
import { switchModule } from '../module-switches.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret } from '../modules/api/frontend.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import { uploadMedia, type MediaContext } from '../modules/media/library.ts';
import { processMedia } from '../modules/media/processing.ts';
import type { BlockOffer } from '../modules/pages/blocks.ts';
import {
  createPage,
  createTranslation,
  pagesSetup,
  saveTranslation,
  setHomePage,
  type ContentInput,
} from '../modules/pages/pages.ts';
import { createAuthor } from '../modules/posts/authors.ts';
import { createPost, savePost, type PostInput } from '../modules/posts/posts.ts';
import { createTerm } from '../modules/posts/terms.ts';
import { CrawlerVerifier, useCrawlerVerifier } from '../modules/seo/crawler-verify.ts';
import { listCrawlers, saveCrawlerTicks } from '../modules/seo/crawlers.ts';
import { saveRedirect } from '../modules/seo/redirects.ts';
import { saveRobots, saveSeoDefaults } from '../modules/seo/settings.ts';
import { SlidingWindowLimiter } from '../security/rate-limit.ts';
import { handleDeliveryRequest, type DeliveryDeps } from './http.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const FRONTEND = 'https://www.example.com';
const KEY = Buffer.alloc(32, 9);

describe.skipIf(!baseUrl)('delivery api: seo data and events', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let offer: BlockOffer;
  let actor: { id: string; ip: string };
  /** Both scopes; read only; events only. */
  const tokens = { all: '', read: '', events: '' };
  const ids: Record<string, string> = {};

  const deps = (extra: Partial<DeliveryDeps> = {}): DeliveryDeps => ({
    db,
    storage: ctx.storage,
    registry,
    origin: CMS,
    clientIp: '203.0.113.9',
    previewSecret: () => previewSecret(db, KEY),
    ...extra,
  });

  async function call(
    path: string,
    init: {
      token?: string;
      method?: string;
      body?: string;
      headers?: Record<string, string>;
    } = {},
    extra: Partial<DeliveryDeps> = {},
  ) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${init.token ?? tokens.all}`,
      ...init.headers,
    };
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined && { body: init.body }),
      }),
      deps(extra),
    );
    const text = await response.text();
    return { response, status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** The contract test: the parsed body equals the raw one (no undescribed fields). */
  async function get<S extends z.ZodType>(path: string, contract: S): Promise<z.output<S>> {
    const { status, body } = await call(path);
    expect(status, JSON.stringify(body)).toBe(200);
    const parsed = contract.parse(body);
    expect(parsed).toEqual(body);
    return parsed;
  }

  async function errorOf(
    path: string,
    init?: Parameters<typeof call>[1],
    extra?: Partial<DeliveryDeps>,
  ) {
    const { status, body } = await call(path, init, extra);
    return { status, code: errorSchema.parse(body).error.code, body };
  }

  const post = (patch: Partial<PostInput> = {}): PostInput => ({
    title: 'Hello',
    slug: 'hello',
    excerpt: 'A first post',
    body: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }],
    },
    keyTakeaways: [],
    seo: {},
    ...patch,
  });

  async function publishedPage(
    versions: [locale: string, title: string, slug: string][],
    seo: ContentInput['seo'] = {},
  ): Promise<string> {
    const [first, ...rest] = versions;
    const id = await createPage(
      ctx,
      { locale: first![0], title: first![1], slug: first![2] },
      actor,
    );
    for (const [locale, title, slug] of rest) {
      await createTranslation(ctx, id, { locale, title, slug }, actor);
    }
    for (const [locale, title, slug] of versions) {
      await saveTranslation(ctx, id, locale, { title, slug, seo, blocks: [] }, actor, {
        offer,
        status: 'publish',
      });
    }
    return id;
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-delivery-seo-'));
    pool = createPool(await freshTestDatabase(baseUrl!, 'delivery_seo'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Blog',
      contentLanguages: ['en', 'zh-CN'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: FRONTEND,
    });
    const { adminId } = await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    actor = { id: adminId!, ip: '203.0.113.7' };
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
    const issue = async (scopes: ('delivery:read' | 'events:write')[]) =>
      (await issueDeliveryToken(db, { name: scopes.join(' '), scopes }, actor)).token;
    tokens.all = await issue(['delivery:read', 'events:write']);
    tokens.read = await issue(['delivery:read']);
    tokens.events = await issue(['events:write']);

    // Start from no terms and authors but ours.
    await db.delete(schema.postCategories);
    await db.delete(schema.tags);
    await db.delete(schema.authors);

    ids.home = await publishedPage([
      ['en', 'Home', 'home'],
      ['zh-CN', '首页', 'home'],
    ]);
    await setHomePage(db, ids.home, actor);
    ids.about = await publishedPage([
      ['en', 'About us', 'about'],
      ['zh-CN', '关于我们', 'guanyu'],
    ]);
    ids.hidden = await publishedPage([['en', 'Hidden', 'hidden']], {
      robots: { index: false, follow: true },
    });
    ids.elsewhere = await publishedPage([['en', 'Copied', 'copied']], {
      canonical: 'https://other.example.org/original',
    });
    ids.news = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'News', slug: 'news' },
      actor,
    );
    ids.tag = await createTerm(db, 'tag', { locale: 'en', name: 'Tips', slug: 'tips' }, actor);
    ids.author = await createAuthor(db, { locale: 'en', name: 'Alex Writer', slug: 'alex' }, actor);
    ids.post = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello' }, actor);
    await savePost(
      ctx,
      ids.post,
      'en',
      post({
        shared: {
          cover: null,
          categoryIds: [ids.news],
          tagIds: [ids.tag],
          authorIds: [ids.author],
        },
      }),
      actor,
      { status: 'publish' },
    );
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('lists indexable addresses in sitemap segments by type, with alternates', async () => {
    const index = await get('/seo/sitemap', sitemapIndexSchema);
    expect(index.pageSize).toBe(5000);
    expect(index.segments.map((s) => [s.type, s.page, s.count])).toEqual([
      // The pages of all posts and of all categories are in it too (docs/adr/0069).
      ['page', 1, 6],
      ['post', 1, 1],
      ['postCategory', 1, 1],
      ['tag', 1, 1],
      ['author', 1, 1],
    ]);
    expect(index.segments.every((s) => s.lastModified !== null)).toBe(true);

    const pages = await get('/seo/sitemap/page', sitemapSegmentSchema);
    expect(pages).toMatchObject({ type: 'page', page: 1, total: 6 });
    // Not listed: the noindex page and the one whose canonical URL is elsewhere.
    expect(pages.entries.map((e) => e.loc)).toEqual([
      `${FRONTEND}/en`,
      `${FRONTEND}/en/about`,
      `${FRONTEND}/en/blog`,
      `${FRONTEND}/en/blog/category`,
      `${FRONTEND}/zh-cn`,
      `${FRONTEND}/zh-cn/guanyu`,
    ]);
    expect(pages.entries[1]!.alternates).toEqual([
      { hreflang: 'en', href: `${FRONTEND}/en/about` },
      { hreflang: 'zh-CN', href: `${FRONTEND}/zh-cn/guanyu` },
      { hreflang: 'x-default', href: `${FRONTEND}/en/about` },
    ]);
    const posts = await get('/seo/sitemap/post', sitemapSegmentSchema);
    expect(posts.entries).toEqual([
      { loc: `${FRONTEND}/en/blog/hello`, lastModified: expect.any(String), alternates: [] },
    ]);
    expect((await get('/seo/sitemap/author', sitemapSegmentSchema)).entries[0]!.loc).toBe(
      `${FRONTEND}/en/authors/alex`,
    );

    expect(await errorOf('/seo/sitemap/page?page=2')).toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(await errorOf('/seo/sitemap/page?page=0')).toMatchObject({
      status: 400,
      code: 'invalid_query',
    });
    expect(await errorOf('/seo/sitemap/product')).toMatchObject({ status: 404, code: 'not_found' });
    // An empty type has one empty page.
    await db.delete(schema.tags);
    expect(await get('/seo/sitemap/tag', sitemapSegmentSchema)).toMatchObject({
      total: 0,
      entries: [],
    });
    expect(
      (await get('/seo/sitemap', sitemapIndexSchema)).segments.map((s) => s.type),
    ).not.toContain('tag');
    ids.tag = await createTerm(db, 'tag', { locale: 'en', name: 'Tips', slug: 'tips' }, actor);
  });

  it('writes robots.txt from the settings', async () => {
    expect(await get('/seo/robots', robotsSchema)).toEqual({
      index: true,
      blockedAiCrawlers: [],
      extra: '',
      sitemap: `${FRONTEND}/sitemap.xml`,
      text: `User-agent: *\nAllow: /\n\nSitemap: ${FRONTEND}/sitemap.xml\n`,
    });
    await saveRobots(
      db,
      {
        index: true,
        blockedAiCrawlers: ['GPTBot', 'ClaudeBot'],
        extra: 'User-agent: *\nDisallow: /drafts',
      },
      actor,
    );
    expect((await get('/seo/robots', robotsSchema)).text).toBe(
      [
        'User-agent: *\nAllow: /',
        'User-agent: GPTBot\nDisallow: /',
        'User-agent: ClaudeBot\nDisallow: /',
        'User-agent: *\nDisallow: /drafts',
        `Sitemap: ${FRONTEND}/sitemap.xml\n`,
      ].join('\n\n'),
    );
    await saveRobots(db, { index: false, blockedAiCrawlers: ['GPTBot'], extra: '' }, actor);
    expect(await get('/seo/robots', robotsSchema)).toMatchObject({
      sitemap: null,
      text: 'User-agent: *\nDisallow: /\n',
    });
    await saveRobots(db, { index: true, blockedAiCrawlers: [], extra: '' }, actor);
  });

  it('writes llms.txt per language from indexable content', async () => {
    await saveSeoDefaults(
      ctx,
      { description: { en: 'Notes on building sites.', 'zh-CN': '建站笔记。' }, image: null },
      actor,
    );
    const llms = await get('/seo/llms', llmsSchema);
    expect(llms).toMatchObject({ title: 'Example Blog', summary: 'Notes on building sites.' });
    expect(llms.sections.map((s) => [s.locale, s.name])).toEqual([
      ['en', 'English'],
      ['zh-CN', expect.stringMatching(/中文/)],
    ]);
    const [en, zh] = llms.sections;
    expect(en!.home).toEqual({
      title: 'Home',
      url: `${FRONTEND}/en`,
      description: 'Notes on building sites.',
    });
    expect(en!.pages.map((p) => p.title)).toEqual(['About us']);
    expect(en!.posts).toEqual([
      { title: 'Hello', url: `${FRONTEND}/en/blog/hello`, description: 'A first post' },
    ]);
    expect(en!.categories.map((c) => c.url)).toEqual([`${FRONTEND}/en/blog/category/news`]);
    expect(zh!.home!.description).toBe('建站笔记。');
    expect(zh!.posts).toEqual([]);
    expect(llms.text).toContain(
      '# Example Blog\n\n> Notes on building sites.\n\n## English (en)\n\n',
    );
    expect(llms.text).toContain(`- [About us](${FRONTEND}/en/about)\n`);
    expect(llms.text).toContain(
      `### Posts\n\n- [Hello](${FRONTEND}/en/blog/hello): A first post\n`,
    );
    expect(llms.text).not.toContain('Hidden');
    expect(llms.text).not.toContain('Copied');
  });

  it('serves the redirect table, and resolves 301 and 410', async () => {
    await saveRedirect(db, null, { from: '/old-about', to: '/en/about', status: '301' }, actor);
    await saveRedirect(
      db,
      null,
      { from: '/%E6%97%A7', to: 'https://other.example.org/', status: '301' },
      actor,
    );
    await saveRedirect(db, null, { from: '/closed', to: '', status: '410' }, actor);
    const list = await get('/seo/redirects', redirectListSchema);
    expect(list).toEqual({
      // In the order of the stored (decoded) sources, encoded for the frontend.
      items: [
        { from: '/closed', to: null, status: 410 },
        { from: '/old-about', to: '/en/about', status: 301 },
        { from: '/%E6%97%A7', to: 'https://other.example.org/', status: 301 },
      ],
      page: 1,
      pageSize: 1000,
      total: 3,
    });
    expect((await get('/seo/redirects?page=2&pageSize=2', redirectListSchema)).items).toEqual([
      { from: '/%E6%97%A7', to: 'https://other.example.org/', status: 301 },
    ]);
    expect(await errorOf('/seo/redirects?pageSize=5001')).toMatchObject({
      status: 400,
      code: 'invalid_query',
    });

    expect(await get('/routes/resolve?path=/Old-About/', resolutionSchema)).toEqual({
      status: 301,
      location: '/en/about',
    });
    expect(
      await get(`/routes/resolve?path=${encodeURIComponent('/旧')}`, resolutionSchema),
    ).toEqual({
      status: 301,
      location: 'https://other.example.org/',
    });
    expect(await get('/routes/resolve?path=/closed', resolutionSchema)).toEqual({ status: 410 });
    expect(await get('/routes/resolve?path=/nothing-here', resolutionSchema)).toEqual({
      status: 404,
    });
  });

  it('serves the RSS feed data of a language', async () => {
    const feed = await get('/feed?locale=en', feedSchema);
    expect(feed).toMatchObject({
      locale: 'en',
      title: 'Example Blog',
      description: 'Notes on building sites.',
      link: `${FRONTEND}/en`,
    });
    expect(feed.items).toEqual([
      {
        id: ids.post,
        title: 'Hello',
        url: `${FRONTEND}/en/blog/hello`,
        summary: 'A first post',
        publishedAt: expect.any(String),
        modifiedAt: expect.any(String),
        authors: ['Alex Writer'],
        categories: ['News'],
        image: null,
      },
    ]);
    expect(feed.updated).toBe(feed.items[0]!.modifiedAt);
    expect(await get('/feed?locale=zh-CN', feedSchema)).toMatchObject({ items: [], updated: null });
    expect((await errorOf('/feed?locale=fr')).status).toBe(400);
  });

  it('records 404 events with the events:write scope', async () => {
    const send = (body: unknown, token = tokens.all, extra?: Partial<DeliveryDeps>) =>
      call(
        '/events',
        {
          method: 'POST',
          token,
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        },
        extra,
      );
    const events = {
      events: [
        {
          type: 'not_found',
          path: '/Missing-Page?ref=x',
          referrer: 'https://search.example/',
          userAgent: 'UA',
        },
        { type: 'not_found', path: 'not a path' },
        { type: 'search', path: '/search' },
      ],
    };
    const accepted = await send(events);
    expect(accepted.status).toBe(202);
    expect(accepted.response.headers.get('cache-control')).toBe('no-store');
    expect(eventsResultSchema.parse(accepted.body)).toEqual({ accepted: 3, recorded: 1 });
    const rows = await db.select().from(schema.notFoundLog);
    expect(rows).toMatchObject([{ path: '/missing-page', hits: 1, lastUserAgent: 'UA' }]);

    const read = await send(events, tokens.read);
    expect(read.status).toBe(403);
    expect(read.body.error).toMatchObject({
      code: 'insufficient_scope',
      details: { scope: 'events:write' },
    });
    expect((await errorOf('/site', { token: tokens.events })).code).toBe('insufficient_scope');

    expect((await send({ events: [] })).status).toBe(422);
    expect((await send({ events: [{ type: 'not_found' }] })).body.error.code).toBe('invalid_body');
    expect(
      (await send({ events: Array.from({ length: 101 }, () => events.events[0]) })).status,
    ).toBe(422);
    expect((await send('{not json')).body.error.code).toBe('invalid_json');
    const large = await send(
      JSON.stringify({
        events: [{ type: 'x', path: '/', pad: 'x'.repeat(MAX_EVENTS_BODY_BYTES) }],
      }),
    );
    expect(large.status).toBe(413);
    expect(large.body.error.code).toBe('payload_too_large');

    const wrongMethod = await call('/events');
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.response.headers.get('allow')).toContain('POST');
    expect((await call('/seo/robots', { method: 'POST', body: '{}' })).status).toBe(405);
  });

  it('limits events per token on their own, and answers CORS preflights for POST', async () => {
    const limiters = {
      token: new SlidingWindowLimiter(100, 60_000),
      invalid: new SlidingWindowLimiter(100, 60_000),
      events: new SlidingWindowLimiter(2, 60_000),
    };
    const send = () =>
      call(
        '/events',
        { method: 'POST', body: JSON.stringify({ events: [{ type: 'not_found', path: '/x' }] }) },
        { limiters },
      );
    const first = await send();
    expect(first.response.headers.get('x-ratelimit-limit')).toBe('2');
    expect((await send()).status).toBe(202);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(limited.response.headers.get('retry-after')).toBeTruthy();
    // Reading is limited separately.
    expect((await call('/seo/robots', {}, { limiters })).status).toBe(200);

    const preflight = await call('/events', {
      method: 'OPTIONS',
      headers: {
        origin: FRONTEND,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.response.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.response.headers.get('access-control-allow-headers')).toContain(
      'Content-Type',
    );
    const fromBrowser = await call('/events', {
      method: 'POST',
      body: JSON.stringify({ events: [{ type: 'not_found', path: '/from-browser' }] }),
      headers: { origin: FRONTEND },
    });
    expect(fromBrowser.status).toBe(202);
    expect(fromBrowser.response.headers.get('access-control-allow-origin')).toBe(FRONTEND);
    const elsewhere = await call('/events', {
      method: 'POST',
      body: JSON.stringify({ events: [{ type: 'not_found', path: '/x' }] }),
      headers: { origin: 'https://evil.example' },
    });
    expect(elsewhere.status).toBe(403);
  });

  it('hands out the counted crawlers and stores their visits and the 301 hits (docs/adr/0057)', async () => {
    // No lookup leaves the machine: the DNS of this test knows nobody.
    useCrawlerVerifier(
      new CrawlerVerifier({
        dns: {
          reverse: async () => {
            throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
          },
          forward: async () => [],
        },
      }),
    );
    const send = (events: unknown[], token = tokens.all) =>
      call('/events', {
        method: 'POST',
        token,
        body: JSON.stringify({ events }),
        headers: { 'content-type': 'application/json' },
      });
    const list = await get('/seo/crawlers', crawlerListSchema);
    expect(list.reporting).toBe(true);
    expect(list.crawlers).toHaveLength(40);
    expect(list.crawlers).toContainEqual({ token: 'GPTBot', match: 'GPTBot' });
    expect(list.crawlers).toContainEqual({ token: 'Bingbot', match: 'bingbot' });
    // Names that exist in robots.txt only cannot be looked for.
    expect(list.crawlers.map((rule) => rule.token)).not.toContain('Google-Extended');
    expect((await errorOf('/seo/crawlers', { token: tokens.events })).code).toBe(
      'insufficient_scope',
    );
    // A crawler that is no longer counted leaves the list.
    const all = await listCrawlers(db);
    const tracked = all.filter((crawler) => crawler.tracked).map((crawler) => crawler.id);
    const ccbot = all.find((crawler) => crawler.token === 'CCBot')!.id;
    await saveCrawlerTicks(
      db,
      { tracked: tracked.filter((id) => id !== ccbot), blocked: [] },
      actor,
    );
    expect(
      (await get('/seo/crawlers', crawlerListSchema)).crawlers.map((rule) => rule.token),
    ).not.toContain('CCBot');
    await saveCrawlerTicks(db, { tracked, blocked: [] }, actor);

    const gptbot = 'Mozilla/5.0 (compatible; GPTBot/1.3; +https://openai.com/gptbot)';
    const events = [
      {
        type: 'crawler_visit',
        path: '/en/about?x=1',
        status: 200,
        userAgent: gptbot,
        ip: '20.171.206.5',
      },
      {
        type: 'crawler_visit',
        path: '/en/about',
        status: 200,
        userAgent: gptbot,
        ip: '198.51.100.99',
      },
      {
        type: 'crawler_visit',
        path: '/en/about',
        status: 200,
        userAgent: 'Mozilla/5.0 Chrome/140',
      },
      { type: 'redirect_hit', path: '/Old-About/' },
      { type: 'redirect_hit', path: '/closed' },
      { type: 'not_found', path: '/nowhere-at-all' },
    ];
    const stored = await send(events);
    expect(stored.status).toBe(202);
    expect(eventsResultSchema.parse(stored.body)).toEqual({ accepted: 6, recorded: 4 });
    const hits = await db.select().from(schema.crawlerHitsDaily);
    expect(
      hits
        .map((row) => `${row.crawler} ${row.path} ${row.status} ${row.verified} ${row.hits}`)
        .sort(),
    ).toEqual(['GPTBot /en/about 200 false 1', 'GPTBot /en/about 200 true 1']);
    expect(await db.$count(schema.crawlerVisits)).toBe(2);
    expect(await db.select().from(schema.redirectHitsDaily)).toMatchObject([
      { path: '/old-about', hits: 1 },
    ]);
    // One event the CMS cannot use is skipped alone (docs/adr/0062): the request is not
    // refused for a status code out of range or of the wrong kind, a whole X-Forwarded-For
    // chain as the address, or a time that is none — and the 404 of the same batch is stored.
    const visits = await db.$count(schema.crawlerVisits);
    const odd = await send([
      { type: 'crawler_visit', path: '/en/about', status: 0, userAgent: gptbot },
      { type: 'crawler_visit', path: '/en/about', status: 'ok', userAgent: gptbot },
      { type: 'crawler_visit', path: '/en/about', status: 200.5, userAgent: gptbot },
      {
        type: 'crawler_visit',
        path: '/en/odd',
        status: 200,
        userAgent: gptbot,
        ip: Array.from({ length: 40 }, (_, i) => `203.0.113.${i}`).join(', '),
        at: 20261224,
      },
      { type: 'redirect_hit', path: '/old-about', at: 'yesterday' },
      { type: 'not_found', path: '/nowhere-at-all', status: 'gone', ip: 7 },
    ]);
    expect(odd.status).toBe(202);
    expect(odd.body).toEqual({ accepted: 6, recorded: 3 });
    expect(await db.$count(schema.crawlerVisits)).toBe(visits + 1);
    const [kept] = await db
      .select()
      .from(schema.crawlerVisits)
      .where(eq(schema.crawlerVisits.path, '/en/odd'));
    expect(kept).toMatchObject({ ip: null, verified: false, reason: 'no_address' });
    await db.delete(schema.crawlerVisits).where(eq(schema.crawlerVisits.path, '/en/odd'));
    await db.delete(schema.crawlerHitsDaily).where(eq(schema.crawlerHitsDaily.path, '/en/odd'));
    await db
      .update(schema.redirectHitsDaily)
      .set({ hits: 1 })
      .where(eq(schema.redirectHitsDaily.path, '/old-about'));
    // The body is still checked: a path is needed.
    expect((await send([{ type: 'crawler_visit', status: 200 }])).body.error.code).toBe(
      'invalid_body',
    );
    expect((await send(events, tokens.read)).status).toBe(403);

    // While the module is off the frontend is told not to report, and what still arrives is
    // answered like before and dropped; 404s are stored as ever.
    await switchModule(db, registry, { id: 'insights', enabled: false }, actor);
    expect(await get('/seo/crawlers', crawlerListSchema)).toMatchObject({ reporting: false });
    const dropped = await send(events);
    expect(dropped.status).toBe(202);
    expect(dropped.body).toEqual({ accepted: 6, recorded: 1 });
    expect(await db.$count(schema.crawlerVisits)).toBe(2);
    expect(await db.select().from(schema.redirectHitsDaily)).toMatchObject([{ hits: 1 }]);
    await switchModule(db, registry, { id: 'insights', enabled: true }, actor);
    expect((await send(events)).body).toEqual({ accepted: 6, recorded: 4 });
    expect(await db.$count(schema.crawlerVisits)).toBe(4);
  });

  it('falls back to the global defaults for the description and the share image (13b)', async () => {
    const data = await sharp({
      create: { width: 1600, height: 900, channels: 3, background: '#336699' },
    })
      .png()
      .toBuffer();
    const share = await uploadMedia(
      ctx,
      { name: 'share.png', data },
      null,
      { image: 20, document: 50, video: 200 },
      actor,
    );
    // Without defaults (the llms.txt test set a description) the page has neither.
    await saveSeoDefaults(ctx, { description: { en: '', 'zh-CN': '' }, image: null }, actor);
    const before = await get('/pages/about?locale=en', pageSchema);
    expect(before.seo.description).toBe('');
    expect(before.seo.og.image).toBeNull();

    await saveSeoDefaults(
      ctx,
      { description: { en: 'Notes on building sites.', 'zh-CN': '建站笔记。' }, image: share.id },
      actor,
    );
    const waiting = await get('/pages/about?locale=en', pageSchema);
    expect(waiting.seo.description).toBe('Notes on building sites.');
    expect(waiting.seo.og.description).toBe('Notes on building sites.');
    // Until the worker made its 1200×630 JPG (docs/adr/0028), the upload itself stands in.
    expect(waiting.seo.og.image).toMatchObject({ type: 'image/png', width: 1600, height: 900 });
    expect(await processMedia(ctx, share.id, { final: true })).toBe('done');
    const page = await get('/pages/about?locale=en', pageSchema);
    // The 1200×630 JPG made for OG images, not the upload itself.
    expect(page.seo.og.image).toMatchObject({ type: 'image/jpeg', width: 1200, height: 630 });
    expect(page.seo.og.image!.url).toMatch(/^https:\/\/cms\.example\.com\/uploads\//);
    const zh = await get('/pages/home?locale=zh-CN', pageSchema);
    expect(zh.seo.description).toBe('建站笔记。');

    // Content's own values come first: the post's excerpt is its description.
    const own = await get('/posts/hello?locale=en', postSchema);
    expect(own.seo.description).toBe('A first post');
    expect(own.seo.og.image).toEqual(page.seo.og.image);
  });
});
