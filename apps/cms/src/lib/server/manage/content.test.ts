// Reading content and inquiries through the Management API (docs/spec/README.md chapter 19,
// "Management API"; docs/adr/0049): the `content:read` scope, every state of pages, posts and
// catalog items with their working copies and schedules, the admin search, inquiries read only,
// optional modules answering 404 while off, strict query parameters, paging limits, caching, and
// that nothing beyond the contract leaves the CMS. Integration test: needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANAGEMENT_ENDPOINTS,
  managedInquiryListSchema,
  managedInquirySchema,
  managedItemListSchema,
  managedItemSchema,
  managedPageListSchema,
  managedPageSchema,
  managedPostListSchema,
  managedPostSchema,
  managedSearchSchema,
  managementErrorSchema,
} from '@bluepax/cms-client/manage';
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { PublishQueue } from '../content/schedules.ts';
import { activeModules, initializeInstance } from '../instance.ts';
import { switchModule } from '../module-switches.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { issueToken } from '../modules/api/tokens.ts';
import { createCategory } from '../modules/catalog/categories.ts';
import { createItem, saveItem } from '../modules/catalog/items.ts';
import { addNote, updateInquiry } from '../modules/inquiries/inquiries.ts';
import type { MediaContext } from '../modules/media/library.ts';
import type { BlockOffer } from '../modules/pages/blocks.ts';
import { createPage, pagesSetup, saveTranslation } from '../modules/pages/pages.ts';
import { createPost, savePost } from '../modules/posts/posts.ts';
import { SlidingWindowLimiter } from '../security/rate-limit.ts';
import { ConcurrencyGate, handleManageRequest, MANAGEMENT_PREFIX } from './http.ts';
import { manageOpenApiDocument } from './openapi.ts';
import { MANAGE_OPERATIONS } from './operations.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe('content endpoints in the contract', () => {
  it('lists the query parameters each operation accepts', () => {
    for (const op of MANAGE_OPERATIONS) {
      const endpoint = MANAGEMENT_ENDPOINTS[op.operationId as keyof typeof MANAGEMENT_ENDPOINTS];
      expect([...endpoint.query].sort(), op.operationId).toEqual(
        (op.query ?? []).map((q) => q.name).sort(),
      );
    }
  });

  it('is read only: nothing changes content or inquiries', () => {
    const reading = MANAGE_OPERATIONS.filter((op) => op.scope === 'content:read');
    expect(reading.length).toBe(9);
    expect(reading.every((op) => op.method === 'GET')).toBe(true);
    expect(reading.every((op) => op.etag === true)).toBe(true);
  });

  it('documents query parameters, ETag and 304 in the OpenAPI document', () => {
    const doc = manageOpenApiDocument() as {
      paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
    };
    const list = doc.paths['/inquiries']!.get!;
    expect(list.parameters!.filter((p) => p.in === 'query').map((p) => p.name)).toEqual([
      'status',
      'businessType',
      'assignee',
      'from',
      'to',
      'q',
      'page',
      'pageSize',
    ]);
    const one = doc.paths['/pages/{id}']!.get! as unknown as {
      responses: Record<string, { headers?: Record<string, unknown> }>;
    };
    expect(one.responses['304']).toBeDefined();
    expect(Object.keys(one.responses['200']!.headers!)).toContain('ETag');
    const search = doc.paths['/search']!.get! as unknown as {
      parameters: { name: string; required: boolean }[];
    };
    expect(search.parameters.find((p) => p.name === 'q')!.required).toBe(true);
  });
});

describe.skipIf(!baseUrl)('management api: content and inquiries', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let offer: BlockOffer;
  let actor: { id: string; ip: string };
  let reader: string;
  let systemOnly: string;
  let deliveryToken: string;
  const ids: Record<string, string> = {};
  const queue: PublishQueue = {
    send: async (_name, _data, options) => options.id,
    cancel: async () => {},
  };

  async function call(
    path: string,
    init: {
      token?: string;
      headers?: HeadersInit;
      method?: string;
      limiters?: { search?: SlidingWindowLimiter; searchGate?: ConcurrencyGate };
    } = {},
  ) {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${init.token ?? reader}`);
    const response = await handleManageRequest(
      new Request(`${CMS}${MANAGEMENT_PREFIX}${path}`, { method: init.method ?? 'GET', headers }),
      {
        db,
        origin: CMS,
        clientIp: '203.0.113.9',
        jobs: { send: async () => 'job' },
        systemStatus: async () => {
          throw new Error('not used');
        },
        limiters: {
          token: new SlidingWindowLimiter(10_000, 60_000),
          invalid: new SlidingWindowLimiter(10_000, 60_000),
          search: new SlidingWindowLimiter(10_000, 60_000),
          searchGate: new ConcurrencyGate(10),
          ...init.limiters,
        },
      },
    );
    const text = await response.text();
    return { response, status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
  }

  /** The body matches the contract and carries nothing it does not describe. */
  function described<S extends z.ZodType>(contract: S, body: unknown): z.output<S> {
    const parsed = contract.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  async function ok<S extends z.ZodType>(contract: S, path: string): Promise<z.output<S>> {
    const { status, body, response } = await call(path);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return described(contract, body);
  }

  async function refused(path: string, init?: Parameters<typeof call>[1]) {
    const { status, body } = await call(path, init);
    const { error } = described(managementErrorSchema, body);
    return { status, code: error.code, details: error.details };
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'manage_content'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example Corp',
      contentLanguages: ['en', 'zh-CN'],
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
    for (const id of ['catalog', 'inquiries'] as const) {
      if (!(await activeModules(db, registry)).has(id)) {
        await switchModule(db, registry, { id, enabled: true }, actor);
      }
    }
    root = await mkdtemp(join(tmpdir(), 'bluepax-manage-content-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;

    reader = (await issueToken(db, 'management', { name: 'crm', scopes: ['content:read'] }, actor))
      .token;
    systemOnly = (
      await issueToken(db, 'management', { name: 'monitor', scopes: ['system:read'] }, actor)
    ).token;
    deliveryToken = (
      await issueToken(db, 'delivery', { name: 'site', scopes: ['delivery:read'] }, actor)
    ).token;

    // Pages: a draft, a published one with a working copy, and a draft scheduled to go live.
    const content = (title: string, slug: string, blocks: unknown[] = []) => ({
      title,
      slug,
      seo: {},
      blocks,
    });
    ids.draftPage = await createPage(
      ctx,
      { locale: 'en', title: 'Café Draft', slug: 'cafe-draft' },
      actor,
    );
    ids.livePage = await createPage(ctx, { locale: 'en', title: 'About', slug: 'about' }, actor);
    await saveTranslation(
      ctx,
      ids.livePage,
      'en',
      content('About', 'about', [{ type: 'hero', data: { title: 'Live hero' } }]),
      actor,
      { offer, status: 'publish' },
    );
    await saveTranslation(
      ctx,
      ids.livePage,
      'en',
      content('About 2027', 'about', [{ type: 'hero', data: { title: 'New hero' } }]),
      actor,
      { offer },
    );
    ids.scheduledPage = await createPage(
      ctx,
      { locale: 'en', title: 'Launch', slug: 'launch' },
      actor,
    );
    await saveTranslation(ctx, ids.scheduledPage, 'en', content('Launch', 'launch'), actor, {
      offer,
      schedule: { at: new Date(Date.now() + 86_400_000), queue },
    });

    // A post, published, with a working copy of one language.
    const postInput = (title: string) => ({
      title,
      slug: 'hello',
      excerpt: '',
      body: doc(title),
      keyTakeaways: [],
      seo: {},
      shared: { cover: null, categoryIds: [], tagIds: [], authorIds: [] },
    });
    ids.post = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello' }, actor);
    await savePost(ctx, ids.post, 'en', postInput('Hello'), actor, { status: 'publish' });
    await savePost(ctx, ids.post, 'en', postInput('Hello again'), actor);

    // A catalog item, published.
    const [type] = await db
      .insert(schema.catalogTypes)
      .values({ key: 'products', name: { en: 'Products' }, sortOrder: 10 })
      .returning({ id: schema.catalogTypes.id });
    ids.type = type!.id;
    ids.category = await createCategory(
      db,
      { typeId: ids.type, locale: 'en', name: 'Pumps', slug: 'pumps' },
      actor,
    );
    ids.item = await createItem(
      ctx,
      { locale: 'en', name: 'Pump A100', slug: 'pump-a100', categoryId: ids.category },
      actor,
    );
    await saveItem(
      ctx,
      ids.item,
      'en',
      {
        name: 'Pump A100',
        slug: 'pump-a100',
        description: doc('Moves water.'),
        applications: [],
        seo: {},
        shared: {
          categoryId: ids.category,
          model: 'BX-100',
          brandId: null,
          gallery: [],
          downloads: [],
          relatedIds: [],
          sortOrder: 0,
          defaultBusinessType: null,
          specs: {},
        },
      },
      actor,
      { status: 'publish' },
    );

    // Inquiries: three handled ones and one stopped by the honeypot.
    const inquiry = (patch: Partial<typeof schema.inquiries.$inferInsert>) => ({
      locale: 'en',
      name: 'Ada Example',
      message: 'We need 40 pumps.',
      email: 'ada@example.com',
      clientIp: '203.0.113.50',
      userAgent: 'Mozilla/5.0 (Test)',
      turnstile: 'off' as const,
      ...patch,
    });
    const rows = await db
      .insert(schema.inquiries)
      .values([
        inquiry({ name: 'First', createdAt: new Date('2026-12-01T10:00:00Z') }),
        inquiry({
          name: 'Second',
          businessType: 'parts',
          createdAt: new Date('2026-12-02T10:00:00Z'),
        }),
        inquiry({
          name: 'Third',
          submissionKey: 'secret-submission-key',
          utmSource: 'newsletter',
          clickIds: { gclid: 'abc' },
          createdAt: new Date('2026-12-03T10:00:00Z'),
        }),
        inquiry({
          name: 'Bot',
          status: 'spam',
          honeypotAt: new Date('2026-12-04T10:00:00Z'),
          createdAt: new Date('2026-12-04T10:00:00Z'),
        }),
      ])
      .returning({ id: schema.inquiries.id });
    [ids.first, ids.second, ids.third, ids.spam] = rows.map((r) => r.id);
    await addNote(db, ids.third!, 'Called back on Monday.', actor);
    await updateInquiry(db, ids.third!, { status: 'in_progress', assigneeId: actor.id }, actor);
  }, 60_000); // Every migration set, on a busy database server.

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('access', () => {
    /** The nine operations of content:read, with an existing ID in their path. */
    const contentPaths = () => {
      const idFor: Record<string, string> = {
        '/pages/{id}': ids.livePage!,
        '/posts/{id}': ids.post!,
        '/catalog/items/{id}': ids.item!,
        '/inquiries/{id}': ids.first!,
      };
      const paths = MANAGE_OPERATIONS.filter((op) => op.scope === 'content:read').map((op) =>
        op.path.includes('{id}') ? op.path.replace('{id}', idFor[op.path]!) : op.path,
      );
      expect(paths).toHaveLength(9);
      return paths.map((path) => (path === '/search' ? '/search?q=a' : path));
    };

    it('needs the content:read scope, a Management Token and nothing else', async () => {
      for (const path of contentPaths()) {
        expect(await refused(path, { token: systemOnly }), path).toMatchObject({
          status: 403,
          code: 'insufficient_scope',
          details: { scope: 'content:read' },
        });
        expect(await refused(path, { token: deliveryToken }), path).toMatchObject({
          status: 401,
          code: 'invalid_token',
        });
        expect((await call(path)).status, path).toBe(200);
      }
      // A Delivery Token is unknown here.
      expect(await refused('/pages', { token: deliveryToken })).toMatchObject({
        status: 401,
        code: 'invalid_token',
      });
      // The new scope gives nothing else either.
      expect((await call('/system/status')).status).toBe(403);
      expect((await call('/storage/checks/latest')).status).toBe(403);
    });

    it('offers no way to change or delete an inquiry or content', async () => {
      for (const path of contentPaths()) {
        for (const method of ['PUT', 'PATCH', 'POST', 'DELETE']) {
          const { status, response } = await call(path.split('?')[0]!, { method });
          expect(status, `${method} ${path}`).toBe(405);
          expect(response.headers.get('allow'), `${method} ${path}`).toBe('GET, HEAD');
        }
      }
      // Nothing under an inquiry either: no notes, no pushes.
      expect((await refused(`/inquiries/${ids.first}/notes`, { method: 'POST' })).status).toBe(404);
      expect((await refused(`/inquiries/${ids.first}/webhooks`)).status).toBe(404);
    });

    it('answers 404 for the endpoints of a module that is off, and again once it is on', async () => {
      await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
      try {
        expect(await refused('/inquiries')).toMatchObject({ status: 404, code: 'not_found' });
        expect((await refused(`/inquiries/${ids.first}`)).status).toBe(404);
        // Scope first: a token without it learns nothing about the module.
        expect((await refused('/inquiries', { token: systemOnly })).status).toBe(403);
      } finally {
        await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
      }
      expect((await call('/inquiries')).status).toBe(200);

      await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
      try {
        expect((await refused('/catalog/items')).status).toBe(404);
        expect((await refused(`/catalog/items/${ids.item}`)).status).toBe(404);
        // The search leaves catalog items out instead of failing.
        const found = await ok(managedSearchSchema, '/search?q=pump');
        expect(found.items.map((i) => i.type)).not.toContain('catalog_item');
      } finally {
        await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
      }
      expect((await call('/catalog/items')).status).toBe(200);
    });
  });

  describe('pages', () => {
    it('lists pages in every state with copies and schedules', async () => {
      const list = await ok(managedPageListSchema, '/pages');
      const byId = new Map(list.items.map((i) => [i.id, i]));
      expect(byId.get(ids.draftPage!)).toMatchObject({ status: 'draft', workingCopy: null });
      expect(byId.get(ids.livePage!)).toMatchObject({
        status: 'published',
        title: 'About',
        workingCopy: 'draft',
      });
      expect(byId.get(ids.scheduledPage!)!.schedule).toMatchObject({ status: 'scheduled' });
      const scheduled = await ok(managedPageListSchema, '/pages?status=scheduled');
      expect(scheduled.items.map((i) => i.id)).toEqual([ids.scheduledPage]);
      // Pages without a Chinese version.
      const missing = await ok(managedPageListSchema, '/pages?locale=ZH-cn&status=missing');
      expect(missing.items.length).toBe(missing.total);
      expect(missing.items.every((i) => i.locale === null && i.status === null)).toBe(true);
    });

    it('gives one page with the live content and the working copy apart', async () => {
      const page = await ok(managedPageSchema, `/pages/${ids.livePage}`);
      const [en] = page.translations;
      expect(en!.content.title).toBe('About');
      expect(en!.content.blocks[0]).toMatchObject({ type: 'hero', data: { title: 'Live hero' } });
      expect(en!.workingCopy).toMatchObject({ status: 'draft', content: { title: 'About 2027' } });
      const scheduled = await ok(managedPageSchema, `/pages/${ids.scheduledPage}`);
      expect(scheduled.translations[0]!.schedule).toMatchObject({
        status: 'scheduled',
        overdue: false,
        error: null,
      });
      // No accounts: neither who scheduled it nor who edited it.
      const text = JSON.stringify(scheduled) + JSON.stringify(page);
      expect(text).not.toContain('Owner');
      expect(text).not.toContain('owner@example.com');
    });

    it('tells an AI draft of a page from a reviewed and a hand-written one', async () => {
      // The same two fields as on posts (docs/adr/0081).
      const t = schema.pagesTranslations;
      const read = async () =>
        (await ok(managedPageSchema, `/pages/${ids.draftPage}`)).translations[0]!;
      expect(await read()).toMatchObject({ source: 'manual', aiReviewedAt: null });
      await db.update(t).set({ source: 'ai' }).where(eq(t.entityId, ids.draftPage!));
      expect(await read()).toMatchObject({ source: 'ai', aiReviewedAt: null });
      const at = new Date('2026-12-30T08:00:00.000Z');
      await db.update(t).set({ aiReviewedAt: at }).where(eq(t.entityId, ids.draftPage!));
      expect(await read()).toMatchObject({ source: 'ai', aiReviewedAt: at.toISOString() });
      await db
        .update(t)
        .set({ source: 'manual', aiReviewedAt: null })
        .where(eq(t.entityId, ids.draftPage!));
    });

    it('answers 404 for unknown pages and ids that are no UUIDs', async () => {
      expect((await refused('/pages/00000000-0000-4000-8000-000000000000')).status).toBe(404);
      expect((await refused('/pages/not-a-uuid')).status).toBe(404);
      expect((await refused('/pages/%00')).status).toBe(404);
      expect((await refused('/pages/' + 'a'.repeat(5000))).status).toBe(404);
    });
  });

  describe('posts and catalog items', () => {
    it('gives posts with their shared fields and working copies', async () => {
      const list = await ok(managedPostListSchema, '/posts?status=published');
      expect(list.items.map((i) => i.id)).toContain(ids.post);
      const post = await ok(managedPostSchema, `/posts/${ids.post}`);
      expect(post.shared).toMatchObject({ cover: null, categoryIds: [] });
      expect(post.translations[0]).toMatchObject({
        status: 'published',
        // Written by hand: nothing to review (docs/adr/0076).
        source: 'manual',
        aiReviewedAt: null,
        content: { title: 'Hello' },
        workingCopy: { content: { title: 'Hello again' } },
      });
    });

    it('gives catalog items, by type and model number', async () => {
      const list = await ok(managedItemListSchema, '/catalog/items?type=products&q=bx-100');
      expect(list.items.map((i) => [i.id, i.model])).toEqual([[ids.item, 'BX-100']]);
      expect((await ok(managedItemListSchema, '/catalog/items?type=nothing')).total).toBe(0);
      const item = await ok(managedItemSchema, `/catalog/items/${ids.item}`);
      expect(item).toMatchObject({ catalogTypeId: ids.type, shared: { model: 'BX-100' } });
      expect(item.translations[0]).toMatchObject({ status: 'published', workingCopy: null });
    });

    it('tells an AI draft of a catalog item from a reviewed and a hand-written one', async () => {
      // The same two fields as on posts (docs/adr/0081).
      const t = schema.catalogItemsTranslations;
      const read = async () =>
        (await ok(managedItemSchema, `/catalog/items/${ids.item}`)).translations[0]!;
      expect(await read()).toMatchObject({ source: 'manual', aiReviewedAt: null });
      await db.update(t).set({ source: 'ai' }).where(eq(t.entityId, ids.item!));
      expect(await read()).toMatchObject({ source: 'ai', aiReviewedAt: null });
      const at = new Date('2026-12-30T08:00:00.000Z');
      await db.update(t).set({ aiReviewedAt: at }).where(eq(t.entityId, ids.item!));
      expect(await read()).toMatchObject({ source: 'ai', aiReviewedAt: at.toISOString() });
      await db
        .update(t)
        .set({ source: 'manual', aiReviewedAt: null })
        .where(eq(t.entityId, ids.item!));
    });
  });

  describe('search', () => {
    it('finds titles, slugs and model numbers in every state, folded', async () => {
      const found = await ok(managedSearchSchema, '/search?q=CAFE');
      expect(found.items).toEqual([
        expect.objectContaining({ type: 'page', id: ids.draftPage, status: 'draft' }),
      ]);
      const model = await ok(managedSearchSchema, '/search?q=bx-1&type=catalog_item');
      expect(model.items.map((i) => i.id)).toEqual([ids.item]);
      // A working copy in the results' state; only the given kinds and language.
      const about = await ok(managedSearchSchema, '/search?q=about&type=page,post&locale=en');
      expect(about.items).toEqual([
        expect.objectContaining({ id: ids.livePage, workingCopy: 'draft' }),
      ]);
      expect((await ok(managedSearchSchema, '/search?q=about&locale=zh-CN')).total).toBe(0);
      // `%` and `_` are plain characters, not patterns.
      expect((await ok(managedSearchSchema, '/search?q=%25')).total).toBe(0);
      expect((await ok(managedSearchSchema, '/search?q=_')).total).toBe(0);
      expect((await ok(managedSearchSchema, `/search?q=${encodeURIComponent('\\')}`)).total).toBe(
        0,
      );
    });

    it('gives the working copy of each hit as the lists do, null without one', async () => {
      const plainPost = await createPost(
        ctx,
        { locale: 'en', title: 'Plain Notes', slug: 'plain-notes' },
        actor,
      );
      const hit = async (q: string, id: string) => {
        const found = await ok(managedSearchSchema, `/search?q=${encodeURIComponent(q)}&locale=en`);
        const one = found.items.find((i) => i.id === id);
        expect(one, q).toBeDefined();
        return one!.workingCopy;
      };
      const listed = async (path: string, id: string) =>
        (
          (
            await ok(
              managedPageListSchema.or(managedPostListSchema).or(managedItemListSchema),
              path,
            )
          ).items as { id: string; workingCopy: string | null }[]
        ).find((i) => i.id === id)!.workingCopy;
      const cases = [
        ['Café Draft', ids.draftPage!, '/pages?pageSize=100', null],
        ['Launch', ids.scheduledPage!, '/pages?pageSize=100', null],
        ['About', ids.livePage!, '/pages?pageSize=100', 'draft'],
        ['Plain Notes', plainPost, '/posts?pageSize=100', null],
        ['Hello', ids.post!, '/posts?pageSize=100', 'draft'],
        ['Pump A100', ids.item!, '/catalog/items?pageSize=100', null],
      ] as const;
      for (const [q, id, list, expected] of cases) {
        expect(await hit(q, id), q).toBe(expected);
        expect(await listed(list, id), q).toBe(expected);
      }
    });

    it('limits searches a minute and at once, with Retry-After', async () => {
      const search = new SlidingWindowLimiter(2, 60_000);
      expect((await call('/search?q=a', { limiters: { search } })).status).toBe(200);
      expect((await call('/search?q=a', { limiters: { search } })).status).toBe(200);
      const third = await call('/search?q=a', { limiters: { search } });
      expect(third.status).toBe(429);
      expect(described(managementErrorSchema, third.body).error.code).toBe('rate_limited');
      expect(Number(third.response.headers.get('retry-after'))).toBeGreaterThan(0);
      // The lists are not searches.
      expect((await call('/pages', { limiters: { search } })).status).toBe(200);

      const searchGate = new ConcurrencyGate(1);
      const leave = searchGate.enter()!;
      const busy = await call('/search?q=a', { limiters: { searchGate } });
      expect(busy.status).toBe(429);
      expect(busy.response.headers.get('retry-after')).toBe('1');
      leave();
      expect((await call('/search?q=a', { limiters: { searchGate } })).status).toBe(200);
      // Its place is given back after every search, refused or answered.
      expect((await call('/search', { limiters: { searchGate } })).status).toBe(400);
      expect((await call('/search?q=a', { limiters: { searchGate } })).status).toBe(200);
    });

    it('pages through the results', async () => {
      const all = await ok(managedSearchSchema, '/search?q=a&pageSize=100');
      expect(all.total).toBeGreaterThan(2);
      const first = await ok(managedSearchSchema, '/search?q=a&pageSize=2');
      const second = await ok(managedSearchSchema, '/search?q=a&pageSize=2&page=2');
      expect([...first.items, ...second.items]).toEqual(all.items.slice(0, 4));
      const beyond = await ok(managedSearchSchema, '/search?q=a&page=999');
      expect(beyond).toMatchObject({ items: [], total: all.total, page: 999 });
    });

    it('refuses a search without q, with an unknown type or too long', async () => {
      expect(await refused('/search')).toMatchObject({ status: 400, details: { parameter: 'q' } });
      expect(await refused('/search?q=%20%20')).toMatchObject({ status: 400 });
      expect(await refused('/search?q=a&type=author')).toMatchObject({
        status: 400,
        details: { parameter: 'type' },
      });
      expect(await refused(`/search?q=${'x'.repeat(201)}`)).toMatchObject({ status: 400 });
      // 200 characters, CJK or emoji, are fine.
      expect((await call(`/search?q=${encodeURIComponent('泵'.repeat(200))}`)).status).toBe(200);
      expect((await call(`/search?q=${encodeURIComponent('🙂'.repeat(200))}`)).status).toBe(200);
    });
  });

  describe('query parameters', () => {
    it.each([
      ['/pages?pageSize=0', 'pageSize'],
      ['/pages?pageSize=101', 'pageSize'],
      ['/pages?page=0', 'page'],
      ['/pages?page=abc', 'page'],
      ['/pages?page=1.5', 'page'],
      ['/pages?page=10001', 'page'],
      ['/pages?status=deleted', 'status'],
      ['/pages?sort=name', 'sort'],
      ['/pages?page=1&page=2', 'page'],
      ['/pages?q=a%00b', 'q'],
      ['/inquiries?status=open', 'status'],
      ['/inquiries?assignee=me', 'assignee'],
      ['/inquiries?from=2026-13-01', 'from'],
      ['/inquiries?from=0000-01-01', 'from'],
      ['/inquiries?to=yesterday', 'to'],
      ['/inquiries?businessType=' + 'x'.repeat(41), 'businessType'],
    ])('refuses %s', async (path, parameter) => {
      expect(await refused(path)).toMatchObject({
        status: 400,
        code: 'invalid_query',
        details: { parameter },
      });
    });

    it('refuses a language the site does not have', async () => {
      expect(await refused('/pages?locale=fr')).toMatchObject({
        status: 400,
        code: 'invalid_locale',
        details: { languages: ['en', 'zh-CN'] },
      });
    });

    it('takes the page size limits and pages beyond the last', async () => {
      const one = await ok(managedPageListSchema, '/pages?pageSize=1');
      expect(one).toMatchObject({ page: 1, pageSize: 1 });
      expect(one.items).toHaveLength(1);
      const hundred = await ok(managedPageListSchema, '/pages?pageSize=100');
      expect(hundred.items).toHaveLength(hundred.total);
      const last = await ok(managedPageListSchema, `/pages?pageSize=1&page=${one.total}`);
      expect(last.items).toHaveLength(1);
      const beyond = await ok(managedPageListSchema, `/pages?pageSize=1&page=${one.total + 1}`);
      expect(beyond).toMatchObject({ items: [], total: one.total });
    });
  });

  describe('inquiries', () => {
    it('lists them newest first, without spam unless asked', async () => {
      const list = await ok(managedInquiryListSchema, '/inquiries');
      expect(list.items.map((i) => i.name)).toEqual(['Third', 'Second', 'First']);
      expect(list.items[0]).toMatchObject({
        status: 'in_progress',
        assignee: { id: actor.id, name: 'Owner' },
      });
      const all = await ok(managedInquiryListSchema, '/inquiries?status=all');
      expect(all.total).toBe(4);
      const spam = await ok(managedInquiryListSchema, '/inquiries?status=spam');
      expect(spam.items.map((i) => i.id)).toEqual([ids.spam]);
      const filtered = await ok(
        managedInquiryListSchema,
        '/inquiries?businessType=parts&from=2026-12-02&to=2026-12-02',
      );
      expect(filtered.items.map((i) => i.name)).toEqual(['Second']);
      expect((await ok(managedInquiryListSchema, '/inquiries?assignee=none')).total).toBe(2);
      expect((await ok(managedInquiryListSchema, '/inquiries?q=THIRD')).total).toBe(1);
      const paged = await ok(managedInquiryListSchema, '/inquiries?pageSize=2&page=2');
      expect(paged).toMatchObject({ page: 2, pageSize: 2, total: 3 });
      expect(paged.items.map((i) => i.name)).toEqual(['First']);
      expect((await ok(managedInquiryListSchema, '/inquiries?page=3&pageSize=2')).items).toEqual(
        [],
      );
    });

    it('gives one inquiry with notes, attribution and the visitor', async () => {
      const inquiry = await ok(managedInquirySchema, `/inquiries/${ids.third}`);
      expect(inquiry).toMatchObject({
        name: 'Third',
        status: 'in_progress',
        visitor: { ip: '203.0.113.50', userAgent: 'Mozilla/5.0 (Test)' },
        attribution: { utmSource: 'newsletter', clickIds: { gclid: 'abc' } },
        assignee: { id: actor.id, name: 'Owner' },
        notes: [{ body: 'Called back on Monday.', author: 'Owner' }],
      });
      // Internal fields stay in the CMS.
      const text = JSON.stringify(inquiry);
      expect(text).not.toContain('secret-submission-key');
      expect(text).not.toContain('owner@example.com');
      const spam = await ok(managedInquirySchema, `/inquiries/${ids.spam}`);
      expect(spam).toMatchObject({ status: 'spam', releasedAt: null });
      expect(spam.honeypotAt).not.toBeNull();
      expect((await refused('/inquiries/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    });

    it('changes nothing by reading', async () => {
      const [before] = await db
        .select()
        .from(schema.inquiries)
        .where(eq(schema.inquiries.id, ids.spam!));
      const auditBefore = await db.$count(schema.auditLog);
      await call(`/inquiries/${ids.spam}`);
      await call('/inquiries?status=all');
      const [after] = await db
        .select()
        .from(schema.inquiries)
        .where(eq(schema.inquiries.id, ids.spam!));
      expect(after).toEqual(before);
      expect(await db.$count(schema.auditLog)).toBe(auditBefore);
    });
  });

  describe('caching', () => {
    it('answers with an ETag, 304 when unchanged, and never for shared caches', async () => {
      const first = await call(`/pages/${ids.livePage}`);
      const etag = first.response.headers.get('etag');
      expect(etag).toBeTruthy();
      expect(first.response.headers.get('cache-control')).toBe('no-store');
      const again = await call(`/pages/${ids.livePage}`, { headers: { 'if-none-match': etag! } });
      expect(again.status).toBe(304);
      await saveTranslation(
        ctx,
        ids.livePage!,
        'en',
        { title: 'About 2028', slug: 'about', seo: {}, blocks: [] },
        actor,
        { offer },
      );
      const changed = await call(`/pages/${ids.livePage}`, { headers: { 'if-none-match': etag! } });
      expect(changed.status).toBe(200);
    });
  });
});
