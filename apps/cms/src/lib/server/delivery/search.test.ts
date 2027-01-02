// `GET /search` (docs/spec/README.md chapter 17, "站内搜索"; chapter 28: "搜索对大小写、重音符号、
// 阿拉伯文变体做归一化；草稿不可搜"; docs/adr/0024). Needs a PostgreSQL server (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { snippetParts } from '@bluepax/cms-client';
import { errorSchema, searchResultsSchema, type SearchResults } from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type ContentStatus,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { eq, isNull, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptySeo } from '../content/seo.ts';
import { activeModules, initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret } from '../modules/api/frontend.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import { uploadMedia, type MediaContext } from '../modules/media/library.ts';
import { createPage, pagesSetup, saveTranslation } from '../modules/pages/pages.ts';
import { createPost, publishPost, savePost } from '../modules/posts/posts.ts';
import { fillBodyText } from '../search/fill.ts';
import { fold, snippetOf } from '../search/highlight.ts';
import { SlidingWindowLimiter } from '../security/rate-limit.ts';
import { handleDeliveryRequest, type DeliveryDeps } from './http.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const KEY = Buffer.alloc(32, 5);

const doc = (...paragraphs: string[]) => ({
  type: 'doc' as const,
  content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
});

describe.skipIf(!baseUrl)('delivery search', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let token: string;
  const ids: Record<string, string> = {};

  async function call(path: string, extra: Partial<DeliveryDeps> = {}, headers = {}) {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1${path}`, {
        headers: { authorization: `Bearer ${token}`, ...headers },
      }),
      {
        db,
        storage,
        registry,
        origin: CMS,
        clientIp: '203.0.113.9',
        previewSecret: () => previewSecret(db, KEY),
        ...extra,
      },
    );
    const text = await response.text();
    return { response, status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** A search that must answer 200 with a body that is exactly its contract. */
  async function search(query: string): Promise<SearchResults> {
    const { status, body } = await call(`/search?${query}`);
    expect(status, JSON.stringify(body)).toBe(200);
    const parsed = searchResultsSchema.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  const q = (value: string, rest = '') => `q=${encodeURIComponent(value)}${rest}`;
  const titles = async (query: string) => (await search(query)).items.map((item) => item.title);
  const marks = (item: { snippet: string; highlights: { start: number; end: number }[] }) =>
    snippetParts(item.snippet, item.highlights)
      .filter((part) => part.match)
      .map((part) => part.text);

  async function errorOf(path: string) {
    const { status, body } = await call(path);
    return { status, code: errorSchema.parse(body).error.code };
  }

  async function insertPage(
    title: string,
    locale: string,
    status: ContentStatus,
    options: { isHome?: boolean; noindex?: boolean; blocks?: { type: string; data: unknown }[] },
  ) {
    const [page] = await db
      .insert(schema.pages)
      .values({ isHome: options.isHome ?? false })
      .returning();
    const [translation] = await db
      .insert(schema.pagesTranslations)
      .values({
        entityId: page!.id,
        locale,
        slug: title.toLowerCase().replace(/[^a-z]+/g, '-'),
        title,
        status,
        publishedAt: status === 'published' ? new Date('2026-11-01T00:00:00Z') : null,
        seo: { ...emptySeo(), robots: { index: !options.noindex, follow: true } },
      })
      .returning();
    if (options.blocks?.length) {
      await db.insert(schema.pageBlocks).values(
        options.blocks.map((b, sortOrder) => ({
          translationId: translation!.id,
          sortOrder,
          ...b,
        })),
      );
    }
    return page!.id;
  }

  async function insertPost(
    key: string,
    locale: string,
    fields: { title: string; body: string[]; excerpt?: string; day: number; cover?: string },
  ) {
    const [post] = await db
      .insert(schema.posts)
      .values({ cover: fields.cover ?? null })
      .returning();
    ids[key] = post!.id;
    const body = doc(...fields.body);
    await db.insert(schema.postsTranslations).values({
      entityId: post!.id,
      locale,
      slug: key,
      title: fields.title,
      excerpt: fields.excerpt ?? '',
      body,
      bodyText: fields.body.join('\n'),
      status: 'published',
      publishedAt: new Date(`2026-11-${String(fields.day).padStart(2, '0')}T08:00:00Z`),
      seo: emptySeo(),
    });
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-delivery-search-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    pool = createPool(await freshTestDatabase(baseUrl!, 'delivery_search'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Blog',
      contentLanguages: ['en', 'zh-CN', 'ar'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://www.example.com',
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
    ctx = { db, storage };
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;
    const cover = await sharp({
      create: { width: 120, height: 60, channels: 3, background: '#335577' },
    })
      .png()
      .toBuffer();
    ids.cover = (
      await uploadMedia(
        ctx,
        { name: 'cover.png', data: cover },
        null,
        { image: 20, document: 50, video: 200 },
        actor,
      )
    ).id;

    // Saved through the editor: the body text is written with the content.
    const offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
    ids.guide = await createPage(ctx, { locale: 'en', title: 'Guide', slug: 'guide' }, actor);
    await saveTranslation(
      ctx,
      ids.guide,
      'en',
      {
        title: 'Guide',
        slug: 'guide',
        seo: { metaDescription: 'How this site works' },
        blocks: [
          {
            type: 'rich-text',
            data: {
              title: 'Search engines',
              body: doc('Search engines index every page. Ranking comes later.'),
            },
          },
        ],
      },
      actor,
      { offer, status: 'publish' },
    );
    ids.running = await createPost(
      ctx,
      { locale: 'en', title: 'Running tips', slug: 'running' },
      actor,
    );
    await savePost(
      ctx,
      ids.running,
      'en',
      {
        title: 'Running tips',
        slug: 'running',
        excerpt: 'Tips for runners',
        body: doc('She runs every morning before work, zebra crossing included.'),
        keyTakeaways: [],
        seo: {},
      },
      actor,
      { status: 'publish' },
    );

    // Written before search existed: no body text until the startup fills it.
    ids.home = await insertPage('Welcome', 'en', 'published', {
      isHome: true,
      blocks: [{ type: 'hero', data: { title: 'Café latte for everyone', subtitle: '' } }],
    });
    await insertPage('Hidden search page', 'en', 'published', { noindex: true });
    await insertPage('Draft search page', 'en', 'draft', {});

    await insertPost('ranking', 'en', {
      title: 'Search ranking',
      body: ['Why the best page comes first.'],
      excerpt: 'Ranking explained',
      day: 5,
      cover: ids.cover,
    });
    await insertPost('engine', 'zh-CN', {
      title: '站内搜索引擎',
      body: ['全文检索支持中文双字切分。', '搜索结果按相关度排序。'],
      day: 6,
    });
    await insertPost('school', 'ar', {
      title: 'أحمد في المدرسة',
      body: ['ذهب احمد الى مدرسه جديده.'],
      day: 7,
    });

    const [category] = await db.insert(schema.postCategories).values({}).returning();
    await db.insert(schema.postCategoriesTranslations).values({
      entityId: category!.id,
      locale: 'en',
      slug: 'engines',
      name: 'Engines',
      description: 'All about search engines',
      seo: emptySeo(),
    });
    const [tag] = await db.insert(schema.tags).values({}).returning();
    await db
      .insert(schema.tagsTranslations)
      .values({ entityId: tag!.id, locale: 'en', slug: 'tips', name: 'Tips', seo: emptySeo() });
    for (const [slug, name, publicPage] of [
      ['alex', 'Alex Searcher', true],
      ['sam', 'Sam Searcher', false],
    ] as const) {
      const [author] = await db.insert(schema.authors).values({ publicPage }).returning();
      ids[slug] = author!.id;
      await db.insert(schema.authorsTranslations).values({
        entityId: author!.id,
        locale: 'en',
        slug,
        name,
        jobTitle: 'Editor',
        bio: 'Writes about running and search.',
        seo: emptySeo(),
      });
    }
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('fills the body text of content saved before search existed', async () => {
    expect(await titles(q('latte'))).toEqual([]);
    expect(await fillBodyText(db)).toBeGreaterThanOrEqual(1);
    const [home] = await db
      .select({ bodyText: schema.pagesTranslations.bodyText })
      .from(schema.pagesTranslations)
      .where(eq(schema.pagesTranslations.entityId, ids.home!));
    expect(home!.bodyText).toBe('Café latte for everyone');
    expect(
      await db
        .select({ id: schema.pagesTranslations.id })
        .from(schema.pagesTranslations)
        .where(isNull(schema.pagesTranslations.bodyText)),
    ).toEqual([]);
    expect(await fillBodyText(db)).toBe(0);
    const found = await search(q('latte'));
    expect(found.items).toEqual([
      expect.objectContaining({ type: 'page', id: ids.home, path: '/en', title: 'Welcome' }),
    ]);
  });

  it('finds live content of every type, but no drafts, noindex pages or hidden authors', async () => {
    const found = await search(q('search'));
    expect(found.items.map((item) => [item.type, item.title]).sort()).toEqual(
      [
        ['author', 'Alex Searcher'],
        ['page', 'Guide'],
        ['post', 'Search ranking'],
        ['postCategory', 'Engines'],
      ].sort(),
    );
    expect(found.total).toBe(4);
    const post = found.items.find((item) => item.type === 'post')!;
    expect(post).toMatchObject({
      id: ids.ranking,
      locale: 'en',
      slug: 'ranking',
      path: '/en/blog/ranking',
      excerpt: 'Ranking explained',
      publishedAt: '2026-11-05T08:00:00.000Z',
      cover: { id: ids.cover },
    });
    const page = found.items.find((item) => item.type === 'page')!;
    expect(page).toMatchObject({ path: '/en/guide', excerpt: 'How this site works', cover: null });
    expect(marks(page)).toEqual(['Search', 'Search']);
    const category = found.items.find((item) => item.type === 'postCategory')!;
    expect(category).toMatchObject({ path: '/en/blog/category/engines', publishedAt: null });
    expect(marks(category)).toEqual(['search']);
    const author = found.items.find((item) => item.type === 'author')!;
    expect(author).toMatchObject({
      path: '/en/authors/alex',
      excerpt: 'Writes about running and search.',
    });
  });

  it('ranks title matches first and pages through the results', async () => {
    expect(await titles(q('ranking'))).toEqual(['Search ranking', 'Guide']);
    const second = await search(q('search', '&pageSize=1&page=2'));
    expect(second).toMatchObject({ page: 2, pageSize: 1, total: 4 });
    expect(second.items).toHaveLength(1);
    const all = await search(q('search', '&pageSize=1'));
    expect(all.items[0]!.id).not.toBe(second.items[0]!.id);
    expect(await search(q('search', '&page=9'))).toEqual({
      items: [],
      page: 9,
      pageSize: 20,
      total: 4,
    });
  });

  it('needs every word, folds case and accents, and stems English', async () => {
    expect(await titles(q('SEARCH Ranking'))).toEqual(['Search ranking', 'Guide']);
    expect(await titles(q('search zebra'))).toEqual([]);
    expect(await titles(q('CAFE'))).toEqual(['Welcome']);
    expect(await titles(q('café   LATTÉ'))).toEqual(['Welcome']);
    const running = await search(q('run'));
    expect(running.items.map((item) => item.title).sort()).toEqual([
      'Alex Searcher',
      'Running tips',
    ]);
    const post = running.items.find((item) => item.title === 'Running tips')!;
    expect(post.excerpt).toBe('Tips for runners');
    expect(marks(post)).toEqual(['runs']);
  });

  it('splits Chinese into pieces and finds single characters', async () => {
    const found = await search(q('搜索', '&locale=zh-CN'));
    expect(found.items.map((item) => item.title)).toEqual(['站内搜索引擎']);
    expect(found.items[0]).toMatchObject({ locale: 'zh-CN', path: '/zh-cn/blog/engine' });
    expect(marks(found.items[0]!)).toEqual(['搜索']);
    expect(await titles(q('检', '&locale=zh-CN'))).toEqual(['站内搜索引擎']);
    expect(await titles(q('双字切分', '&locale=zh-cn'))).toEqual(['站内搜索引擎']);
    expect(await titles(q('切分双字', '&locale=zh-CN'))).toEqual([]);
    // Each language searches its own versions.
    expect(await titles(q('搜索'))).toEqual([]);
  });

  it('folds and stems Arabic variants', async () => {
    for (const query of ['احمد مدرسة', 'أحمد المدرسه', 'المدرسة', 'مَدْرَسَة']) {
      expect(await titles(q(query, '&locale=ar'))).toEqual(['أحمد في المدرسة']);
    }
    const [result] = (await search(q('المدرسة', '&locale=ar'))).items;
    expect(marks(result!)).toEqual(['مدرسه']);
  });

  it('folds texts for the highlights as the database does for the search (#22)', async () => {
    // Whole characters, their parts, and marks that are kept or removed, in any order.
    const parts = Array.from(
      'aZß eéÅŁøǿİΣςﬁ①½Ａｶｷﾊﾞﾟｰガパゟヿㇰ漢﨑豈𠀋' +
        'مؤئأإآٱىةهولاﷲﺍ한국하ㅎㅏㄴﾡￂ' +
        'कि😀\u0301\u0327\u0654\u0655\u0651\u064e\u0640\u0670\u3099\u309a\u1112\u1161\u11ab\u11a8\u0344',
    );
    let seed = 20;
    const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const texts = Array.from({ length: 4000 }, () =>
      Array.from({ length: 1 + next(8) }, () => parts[next(parts.length)]!).join(''),
    );
    const { rows } = await db.execute<{ folded: string }>(
      sql`select bluepax_search_fold(value) as folded
            from jsonb_array_elements_text(${JSON.stringify(texts)}::jsonb) with ordinality as t(value, n)
           order by n`,
    );
    const hex = (value: string) =>
      Array.from(value, (c) => c.codePointAt(0)!.toString(16)).join(' ');
    const different = texts.flatMap((text, i) =>
      fold(text) === rows[i]!.folded
        ? []
        : [`${hex(text)}: ${hex(fold(text))}, not ${hex(rows[i]!.folded)}`],
    );
    expect(different).toEqual([]);
  });

  it('highlights what it finds in text written in parts, and to the last character (#22, #23)', async () => {
    for (const [locale, term, text] of [
      ['ja', 'ガイド', 'ｶﾞｲﾄﾞブック'],
      ['ko', '한국', '한국'.normalize('NFD')],
      ['ar', 'مؤمن', 'مؤمن'.normalize('NFD')],
      ['en', 'needle', `${'😀'.repeat(10)}${'.'.repeat(39_981)} needle`],
      ['en', 'needle', `${'.'.repeat(39_992)} needle😀`],
      ['zh', '搜索', '搜索'.repeat(500)],
    ] as const) {
      const { rows } = await db.execute<{ found: boolean }>(
        sql`select bluepax_search_vector(${locale}, ${text}) @@ bluepax_search_term(${locale}, ${term}) as found`,
      );
      expect(rows[0]!.found, term).toBe(true);
      expect(snippetOf([text], [text], [term], locale).highlights, term).toHaveLength(1);
    }
  });

  it('only finds the published version, not the working copy', async () => {
    await savePost(
      ctx,
      ids.running!,
      'en',
      {
        title: 'Running tips',
        slug: 'running',
        excerpt: 'Tips for runners',
        body: doc('She runs every morning, giraffe spotting included.'),
        keyTakeaways: [],
        seo: {},
      },
      actor,
    );
    expect(await titles(q('giraffe'))).toEqual([]);
    expect(await titles(q('zebra'))).toEqual(['Running tips']);
    await publishPost(db, ids.running!, 'en', actor);
    expect(await titles(q('giraffe'))).toEqual(['Running tips']);
    expect(await titles(q('zebra'))).toEqual([]);
  });

  it('filters by type', async () => {
    const found = await search(q('search', '&type=post,%20author'));
    expect(found.items.map((item) => item.type).sort()).toEqual(['author', 'post']);
    expect(await titles(q('tips', '&type=tag'))).toEqual(['Tips']);
    expect(await errorOf(`/search?${q('x', '&type=page,product')}`)).toEqual({
      status: 400,
      code: 'invalid_query',
    });
  });

  it('answers 400 for a missing or too long query and nothing for stop words', async () => {
    expect(await errorOf('/search')).toEqual({ status: 400, code: 'invalid_query' });
    expect(await errorOf(`/search?${q('   ')}`)).toEqual({ status: 400, code: 'invalid_query' });
    expect(await errorOf(`/search?${q('a'.repeat(201))}`)).toEqual({
      status: 400,
      code: 'query_too_long',
    });
    expect(await errorOf(`/search?${q('a b c d e f g h i j k')}`)).toEqual({
      status: 400,
      code: 'query_too_long',
    });
    expect((await search(q('a'.repeat(200)))).total).toBe(0);
    expect(await errorOf(`/search?${q('x', '&locale=fr')}`)).toEqual({
      status: 400,
      code: 'invalid_locale',
    });
    expect(await search(q('the'))).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
    expect(await search(q('!!! ???'))).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
    // A stop word next to a real word is dropped, not required.
    expect(await titles(q('the latte'))).toEqual(['Welcome']);
  });

  it('revalidates with an ETag', async () => {
    const first = await call(`/search?${q('search')}`);
    const etag = first.response.headers.get('etag')!;
    expect(first.response.headers.get('cache-control')).toBe('private, no-cache');
    expect((await call(`/search?${q('search')}`, {}, { 'if-none-match': etag })).status).toBe(304);
  });

  it('counts searches against their own rate limit', async () => {
    const limiters = {
      token: new SlidingWindowLimiter(100, 60_000),
      invalid: new SlidingWindowLimiter(100, 60_000),
      search: new SlidingWindowLimiter(2, 60_000),
    };
    const first = await call(`/search?${q('search')}`, { limiters });
    expect(first.response.headers.get('x-ratelimit-limit')).toBe('2');
    expect((await call(`/search?${q('search')}`, { limiters })).status).toBe(200);
    const limited = await call(`/search?${q('search')}`, { limiters });
    expect(limited.status).toBe(429);
    expect(limited.response.headers.get('retry-after')).toBeTruthy();
    // Reading content is limited separately.
    expect((await call('/posts', { limiters })).status).toBe(200);
  });
});
