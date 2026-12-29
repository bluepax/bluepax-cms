// The pages of all posts and of all post categories (docs/spec/README.md chapter 16;
// docs/adr/0069), from the content that makes them exist to everything that names them: the
// Delivery API, menus, sitemap, llms.txt, the redirect table, the route templates and webhooks.
// Needs PostgreSQL (TEST_DATABASE_URL).
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebhookPayload } from '@bluepax/cms-client';
import {
  errorSchema,
  listPageSchema,
  llmsSchema,
  resolutionSchema,
  sitemapIndexSchema,
  sitemapSegmentSchema,
  siteSchema,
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
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { listAudit } from '../audit.ts';
import { exportInstanceConfig, initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret } from '../modules/api/frontend.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import { rotateWebhookSecret, saveWebhookSettings } from '../modules/api/webhooks.ts';
import type { MediaContext } from '../modules/media/library.ts';
import {
  changePostStatus,
  createPost,
  createPostTranslation,
  deletePost,
} from '../modules/posts/posts.ts';
import { createTerm, deleteTermTranslation, saveTerm } from '../modules/posts/terms.ts';
import { saveRedirect } from '../modules/seo/redirects.ts';
import { saveListPages, saveSeoDefaults } from '../modules/seo/settings.ts';
import { navItemInput } from '../modules/site/forms.ts';
import { createNavItem, type NavItemInput } from '../modules/site/navigation.ts';
import { saveRouteTemplates, type RouteTemplatesInput } from '../modules/site/settings.ts';
import { InvalidInputError } from '../modules/site/values.ts';
import { handleDeliveryRequest } from './http.ts';
import { defaultListTitle } from './list-pages.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const FRONTEND = 'https://www.example.com';
const KEY = randomBytes(32);

it('has a title for the list pages in every language', () => {
  expect(defaultListTitle('postList', 'zh-CN')).toBe('全部文章');
  expect(defaultListTitle('postCategoryList', 'zh')).toBe('全部分类');
  expect(defaultListTitle('postList', 'en')).toBe('All posts');
  expect(defaultListTitle('postCategoryList', 'ar')).toBe('All categories');
});

describe.skipIf(!baseUrl)('list pages', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let token: string;
  const ids: Record<string, string> = {};

  async function call(path: string) {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1${path}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      {
        db,
        storage: ctx.storage,
        registry,
        origin: CMS,
        clientIp: '203.0.113.9',
        previewSecret: () => previewSecret(db, KEY),
      },
    );
    return { status: response.status, body: JSON.parse(await response.text()) };
  }

  /** The body, checked against the contract: nothing in it is undescribed. */
  async function get<S extends z.ZodType>(path: string, contract: S): Promise<z.output<S>> {
    const { status, body } = await call(path);
    expect(status, JSON.stringify(body)).toBe(200);
    const parsed = contract.parse(body);
    expect(parsed).toEqual(body);
    return parsed;
  }

  async function missing(path: string): Promise<void> {
    const { status, body } = await call(path);
    expect(status, path).toBe(404);
    expect(errorSchema.parse(body).error.code).toBe('not_found');
  }

  const resolve = (path: string) => get(`/routes/resolve?path=${path}`, resolutionSchema);
  const menu = async (locale: string) =>
    (await get(`/site?locale=${locale}`, siteSchema)).navigation.header;
  const pageLocs = async () =>
    (await get('/seo/sitemap/page', sitemapSegmentSchema)).entries.map((e) => e.loc);

  const newPost = async (slug: string) =>
    createPost(ctx, { locale: 'en', title: slug, slug }, actor);
  const setStatus = (id: string, locale: string, action: 'publish' | 'unpublish') =>
    changePostStatus(db, id, locale, action, actor, { confirmShared: 'all' });
  const templates = (routes: RouteTemplatesInput['routes'], confirmed: number | null = null) =>
    saveRouteTemplates(db, { routes, confirmed }, actor);

  const navItem = (label: string, patch: Partial<NavItemInput>): NavItemInput => ({
    parentId: null,
    label: { en: label, 'zh-CN': label },
    url: '',
    newTab: false,
    sortOrder: 0,
    ...patch,
  });

  async function deliveries(): Promise<WebhookPayload[]> {
    const d = schema.webhookDeliveries;
    const rows = await db
      .select({ payload: d.payload })
      .from(d)
      .orderBy(asc(d.createdAt), asc(d.event));
    return rows.map((row) => row.payload as unknown as WebhookPayload);
  }
  const events = async () => (await deliveries()).map((d) => d.event);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-list-pages-'));
    pool = createPool(await freshTestDatabase(baseUrl!, 'list_pages'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'blog',
        name: 'Example Blog',
        contentLanguages: ['en', 'zh-CN'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: FRONTEND,
      }),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'en',
        },
      },
    );
    actor = { id: adminId!, ip: '203.0.113.7' };
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;
    // Start without any category.
    await db.delete(schema.postCategories);
    ids.menu = await createNavItem(db, 'header', navItem('Blog', { listPage: 'postList' }), actor);
    await createNavItem(db, 'header', navItem('Below', { parentId: ids.menu, url: '/x' }), actor);
    await createNavItem(
      db,
      'header',
      navItem('Topics', { listPage: 'postCategoryList', sortOrder: 1 }),
      actor,
    );
    await saveWebhookSettings(
      db,
      { url: 'http://127.0.0.1:9/webhook', allowPrivate: true },
      { ...actor },
    );
    await rotateWebhookSecret(db, KEY, actor);
  });

  beforeEach(async () => {
    await db.delete(schema.webhookDeliveries);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('has no list pages while there is nothing to list', async () => {
    ids.first = await newPost('first');
    expect(await resolve('/en/blog')).toEqual({ status: 404 });
    expect(await resolve('/en/blog/category')).toEqual({ status: 404 });
    await missing('/list-pages/postList');
    await missing('/list-pages/postCategoryList');
    await missing('/list-pages/tagList');
    // Neither the items nor what is below them.
    expect(await menu('en')).toEqual([]);
    expect(await get('/seo/sitemap', sitemapIndexSchema)).toMatchObject({ segments: [] });
    // Its address can be redirected until then.
    await saveRedirect(db, null, { from: '/en/blog', to: '/en', status: '301' }, actor);
    expect(await resolve('/en/blog')).toEqual({ status: 301, location: '/en' });
  });

  it('gets the page of all posts with the first published post of a language', async () => {
    await setStatus(ids.first!, 'en', 'publish');
    expect(await resolve('/en/blog')).toEqual({
      status: 200,
      type: 'postList',
      route: 'postList',
      id: null,
      locale: 'en',
      slug: '',
      path: '/en/blog',
      alternates: { en: '/en/blog' },
    });
    // Content comes first: the redirect that started there is gone, and no new one is taken.
    expect(await db.select().from(schema.redirects)).toEqual([]);
    await expect(
      saveRedirect(db, null, { from: '/en/blog', to: '/en', status: '301' }, actor),
    ).rejects.toMatchObject({ code: 'from_live' });

    expect(await resolve('/zh-cn/blog')).toEqual({ status: 404 });
    await missing('/list-pages/postList?locale=zh-CN');
    expect(await menu('en')).toMatchObject([
      {
        label: 'Blog',
        href: '/en/blog',
        target: { type: 'postList', id: null },
        children: [{ label: 'Below' }],
      },
    ]);
    expect(await menu('zh-CN')).toEqual([]);
    expect(await pageLocs()).toEqual([`${FRONTEND}/en/blog`]);

    // The event names the new page, and the menu that links to it changed.
    const sent = await deliveries();
    expect(sent.map((d) => d.event).sort()).toEqual([
      'content.published',
      'redirects.updated',
      'site.updated',
    ]);
    expect(sent.find((d) => d.event === 'content.published')!.paths).toEqual([
      '/en/blog',
      '/en/blog/first',
    ]);
  });

  it('announces the menus only when a language gets or loses the page', async () => {
    ids.second = await newPost('second');
    await setStatus(ids.second, 'en', 'publish');
    expect(await events()).toEqual(['content.published']);
    await db.delete(schema.webhookDeliveries);
    await createPostTranslation(
      ctx,
      ids.second,
      { locale: 'zh-CN', title: '第二篇', slug: 'di-er' },
      actor,
    );
    await setStatus(ids.second, 'zh-CN', 'publish');
    const sent = await deliveries();
    expect(sent.map((d) => d.event).sort()).toEqual(['content.published', 'site.updated']);
    // Every language's page: they link to each other (hreflang).
    expect(sent.find((d) => d.event === 'content.published')!.paths).toEqual(
      expect.arrayContaining(['/en/blog', '/zh-cn/blog', '/zh-cn/blog/di-er']),
    );
  });

  it('gets the page of all categories with the first category of a language', async () => {
    ids.news = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'News', slug: 'news' },
      actor,
    );
    const [created] = (await deliveries()).filter((d) => d.contentType === 'postCategory');
    expect(created!.paths).toEqual([
      '/en/blog',
      '/en/blog/category',
      '/en/blog/category/news',
      '/zh-cn/blog',
    ]);
    expect(await events()).toContain('site.updated');
    expect(await resolve('/en/blog/category')).toMatchObject({
      type: 'postCategoryList',
      id: null,
      alternates: { en: '/en/blog/category' },
    });
    expect(await resolve('/zh-cn/blog/category')).toEqual({ status: 404 });
    expect((await menu('en')).map((item) => item.href)).toEqual(['/en/blog', '/en/blog/category']);
    expect((await menu('zh-CN')).map((item) => item.href)).toEqual(['/zh-cn/blog']);

    // A tag shows on the cards of the page of all posts, not on that of the categories.
    await db.delete(schema.webhookDeliveries);
    await createTerm(db, 'tag', { locale: 'en', name: 'Tips', slug: 'tips' }, actor);
    const [tag] = await deliveries();
    expect(tag!.paths).toEqual(['/en/blog', '/en/blog/tag/tips', '/zh-cn/blog']);

    await saveTerm(
      ctx,
      'category',
      ids.news,
      'zh-CN',
      { name: '新闻', slug: 'xinwen', description: '', seo: {} },
      actor,
    );
    expect(await resolve('/zh-cn/blog/category')).toMatchObject({ status: 200 });
    await deleteTermTranslation(db, 'category', ids.news, 'zh-CN', actor);
    expect(await resolve('/zh-cn/blog/category')).toEqual({ status: 404 });
  });

  it('serves title, description, address and seo, with the built-in title and the default description', async () => {
    await saveSeoDefaults(ctx, { description: { en: 'Notes.' }, image: null }, actor);
    const before = await get('/list-pages/postList?locale=en', listPageSchema);
    expect(before).toMatchObject({
      type: 'postList',
      locale: 'en',
      title: 'All posts',
      description: '',
      path: '/en/blog',
      seo: {
        title: 'All posts',
        description: 'Notes.',
        canonical: `${FRONTEND}/en/blog`,
        robots: 'index, follow',
        og: { type: 'website', siteName: 'Example Blog' },
        hreflang: [
          { hreflang: 'en', href: `${FRONTEND}/en/blog` },
          { hreflang: 'zh-CN', href: `${FRONTEND}/zh-cn/blog` },
          { hreflang: 'x-default', href: `${FRONTEND}/en/blog` },
        ],
        jsonLd: {
          '@type': 'CollectionPage',
          name: 'All posts',
          url: `${FRONTEND}/en/blog`,
          inLanguage: 'en',
          isPartOf: { '@type': 'WebSite' },
        },
      },
    });
    expect(await get('/list-pages/postList?locale=zh-cn', listPageSchema)).toMatchObject({
      locale: 'zh-CN',
      title: '全部文章',
      path: '/zh-cn/blog',
    });

    await db.delete(schema.webhookDeliveries);
    const texts = {
      postList: { title: { en: ' Journal ' }, description: { en: 'Everything we wrote.' } },
      postCategoryList: { title: {}, description: {} },
    };
    await saveListPages(db, texts, actor);
    expect(await events()).toEqual(['site.updated']);
    expect(await get('/list-pages/postList', listPageSchema)).toMatchObject({
      title: 'Journal',
      description: 'Everything we wrote.',
      seo: { title: 'Journal', description: 'Everything we wrote.' },
    });
    const [entry] = await listAudit(db, { limit: 1 });
    expect(entry).toMatchObject({
      action: 'seo.update',
      targetId: 'seo.lists',
      details: { 'seo.lists': ['postList'] },
    });
    await expect(
      saveListPages(
        db,
        { ...texts, postList: { title: { en: 'x'.repeat(201) }, description: {} } },
        actor,
      ),
    ).rejects.toMatchObject({ fields: ['postList.title.en'] });
  });

  it('lists both in the sitemap among the pages, and in llms.txt', async () => {
    const index = await get('/seo/sitemap', sitemapIndexSchema);
    // No segment type of their own: a frontend with an older SDK would not serve it.
    expect(index.segments.map((s) => s.type)).toEqual(['page', 'post', 'postCategory', 'tag']);
    const { entries } = await get('/seo/sitemap/page', sitemapSegmentSchema);
    expect(entries.map((e) => [e.loc, e.alternates.length])).toEqual([
      [`${FRONTEND}/en/blog`, 3],
      [`${FRONTEND}/en/blog/category`, 0],
      [`${FRONTEND}/zh-cn/blog`, 3],
    ]);
    expect(entries.every((e) => e.lastModified !== null)).toBe(true);

    const llms = await get('/seo/llms', llmsSchema);
    expect(llms.sections[0]!.pages).toEqual([]);
    expect(llms.sections[0]!.lists).toEqual([
      { title: 'Journal', url: `${FRONTEND}/en/blog`, description: 'Everything we wrote.' },
      { title: 'All categories', url: `${FRONTEND}/en/blog/category`, description: '' },
    ]);
    expect(llms.sections[1]!.lists.map((l) => l.title)).toEqual(['全部文章']);
    expect(llms.text).toContain(`- [Journal](${FRONTEND}/en/blog): Everything we wrote.\n`);
  });

  it('moves with its template, by 301s without a content ID', async () => {
    await expect(templates({ postList: '/{locale}/articles' })).rejects.toMatchObject({
      reason: 'confirm_required',
      details: {
        count: 2,
        changes: [
          { from: '/en/blog', to: '/en/articles' },
          { from: '/zh-cn/blog', to: '/zh-cn/articles' },
        ],
      },
    });
    await templates({ postList: '/{locale}/articles' }, 2);
    expect(await resolve('/en/blog')).toEqual({ status: 301, location: '/en/articles' });
    expect(await resolve('/en/articles')).toMatchObject({ status: 200, type: 'postList' });
    const rows = await db
      .select()
      .from(schema.redirects)
      .where(eq(schema.redirects.fromPath, '/en/blog'));
    expect(rows[0]).toMatchObject({ contentType: 'postList', contentId: null, locale: 'en' });
    await templates({ postList: '/{locale}/blog' }, 2);
    expect(await resolve('/en/blog')).toMatchObject({ status: 200, type: 'postList' });
    expect(await resolve('/en/articles')).toEqual({ status: 301, location: '/en/blog' });
    await db.delete(schema.redirects);
  });

  it('is switched off by an empty template, and claims its address when it is on again', async () => {
    // No address moves, so there is nothing to confirm.
    await templates({ postList: ' ', postCategoryList: '' });
    expect((await exportInstanceConfig(db)).frontend.routes).toMatchObject({
      postList: '',
      postCategoryList: '',
    });
    for (const path of ['/en/blog', '/zh-cn/blog', '/en/blog/category']) {
      expect(await resolve(path), path).toEqual({ status: 404 });
    }
    expect(await resolve('/en/blog/first')).toMatchObject({ status: 200, type: 'post' });
    await missing('/list-pages/postList');
    expect(await menu('en')).toEqual([]);
    expect((await get('/seo/sitemap', sitemapIndexSchema)).segments.map((s) => s.type)).toEqual([
      'post',
      'postCategory',
      'tag',
    ]);
    expect((await get('/seo/llms', llmsSchema)).sections[0]!.lists).toEqual([]);
    expect(await db.select().from(schema.redirects)).toEqual([]);
    await db.delete(schema.webhookDeliveries);
    await setStatus(ids.first!, 'en', 'unpublish');
    await setStatus(ids.first!, 'en', 'publish');
    expect((await deliveries()).map((d) => d.paths)).toEqual([
      ['/en/blog/first'],
      ['/en/blog/first'],
    ]);

    await saveRedirect(db, null, { from: '/en/blog', to: '/en', status: '301' }, actor);
    await templates({ postList: '/{locale}/blog', postCategoryList: '/{locale}/blog/category' });
    expect(await db.select().from(schema.redirects)).toEqual([]);
    expect(await resolve('/en/blog')).toMatchObject({ status: 200, type: 'postList' });
  });

  it('refuses templates that meet another one', async () => {
    for (const postList of ['/{locale}', '/{locale}/blog/category', '/{locale}/blog/{slug}']) {
      await expect(templates({ postList }), postList).rejects.toMatchObject({
        reason: 'route_templates',
      });
    }
  });

  it('answers 404 after the last post, not 410, and comes back with the next one', async () => {
    await setStatus(ids.second!, 'zh-CN', 'unpublish');
    expect(await resolve('/zh-cn/blog')).toEqual({ status: 404 });
    expect(await resolve('/en/blog')).toMatchObject({ alternates: { en: '/en/blog' } });
    await db.delete(schema.webhookDeliveries);
    await deletePost(db, ids.first!, actor);
    expect(await events()).not.toContain('site.updated');
    await db.delete(schema.webhookDeliveries);
    await deletePost(db, ids.second!, actor);
    expect(await resolve('/en/blog/second')).toEqual({ status: 410 });
    expect(await resolve('/en/blog')).toEqual({ status: 404 });
    const sent = await deliveries();
    expect(sent.map((d) => d.event)).toContain('site.updated');
    expect(sent.find((d) => d.event === 'content.deleted')!.paths).toContain('/en/blog');
    const again = await newPost('third');
    await setStatus(again, 'en', 'publish');
    expect(await resolve('/en/blog')).toMatchObject({ status: 200 });
  });

  it('takes one target per menu item, read from the form', async () => {
    const form = new FormData();
    form.set('label.en', 'All');
    form.set('link', 'list:postCategoryList');
    form.set('url', '/ignored');
    expect(navItemInput(form, ['en'])).toMatchObject({
      listPage: 'postCategoryList',
      url: '',
      pageId: null,
    });
    form.set('link', 'list:tagList');
    await expect(
      createNavItem(db, 'header', navItemInput(form, ['en']), actor),
    ).rejects.toMatchObject({ fields: ['listPage'] });
    await expect(
      createNavItem(db, 'header', navItem('Two', { listPage: 'postList', url: '/x' }), actor),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });
});
