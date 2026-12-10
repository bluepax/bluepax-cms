// The Delivery API only reads live data (chapter 3: "线上数据只由发布写入"; chapter 12: "编辑已
// 发布内容并保存后线上不变，发布后才生效"; docs/adr/0020): a saved working copy changes nothing
// the frontend gets, the preview shows it, and publishing puts it live. Needs a PostgreSQL
// server (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { pageSchema, postSchema, previewSchema } from '@bluepax/cms-client/contract';
import { activeModules, initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret, rotatePreviewSecret } from '../modules/api/frontend.ts';
import { createPreviewToken } from '../modules/api/preview.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import type { MediaContext } from '../modules/media/library.ts';
import {
  createPage,
  pagesSetup,
  publishPage,
  rollbackTranslation,
  pageRevisions,
  saveTranslation,
} from '../modules/pages/pages.ts';
import { createPost, publishPost, savePost } from '../modules/posts/posts.ts';
import { createTerm } from '../modules/posts/terms.ts';
import { handleDeliveryRequest } from './http.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const KEY = Buffer.alloc(32, 9);

describe.skipIf(!baseUrl)('delivery and working copies', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let token: string;
  let secret: string;

  async function call(path: string, headers: Record<string, string> = {}) {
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
      },
    );
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get('etag'),
      body: text ? JSON.parse(text) : null,
    };
  }

  /** A body that matches its contract exactly (no fields the contract does not describe). */
  function described<S extends z.ZodType>(contract: S, body: unknown): z.output<S> {
    const parsed = contract.parse(body);
    expect(parsed).toEqual(body);
    return parsed;
  }

  const preview = async (type: 'page' | 'post', id: string, locale = 'en') =>
    described(
      previewSchema,
      (await call(`/preview/${createPreviewToken(secret, { type, id, locale }).token}`)).body,
    );

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-delivery-copies-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    pool = createPool(await freshTestDatabase(baseUrl!, 'delivery_copies'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Blog',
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
    ctx = { db, storage };
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;
    secret = await rotatePreviewSecret(db, KEY, actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('serves a page as published while its working copy changes, until it is published', async () => {
    const offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
    const id = await createPage(ctx, { locale: 'en', title: 'About', slug: 'about' }, actor);
    const hero = (title: string) => [{ type: 'hero', data: { title } }];
    await saveTranslation(
      ctx,
      id,
      'en',
      { title: 'About', slug: 'about', seo: {}, blocks: hero('Live hero') },
      actor,
      { offer, status: 'publish' },
    );
    const before = await call('/pages/about?locale=en');
    expect(before.status).toBe(200);
    const resolveBefore = await call('/routes/resolve?path=%2Fen%2Fabout');

    // The editor saves new content and a new slug: nothing the frontend gets changes.
    await saveTranslation(
      ctx,
      id,
      'en',
      { title: 'About us', slug: 'about-us', seo: {}, blocks: hero('Draft hero') },
      actor,
      { offer },
    );
    const after = await call('/pages/about?locale=en');
    expect(after.body).toEqual(before.body);
    expect(after.etag).toBe(before.etag);
    expect((await call('/pages/about?locale=en', { 'if-none-match': before.etag! })).status).toBe(
      304,
    );
    expect((await call('/pages/about-us?locale=en')).status).toBe(404);
    expect((await call('/routes/resolve?path=%2Fen%2Fabout')).body).toEqual(resolveBefore.body);
    expect((await call('/routes/resolve?path=%2Fen%2Fabout-us')).body).toEqual({ status: 404 });

    // The preview shows the working copy, at the address it will have.
    const shown = await preview('page', id);
    expect(shown).toMatchObject({
      type: 'page',
      status: 'published',
      workingCopy: true,
      page: { title: 'About us', slug: 'about-us', path: '/en/about-us' },
    });
    if (shown.type === 'page') {
      expect(shown.page.blocks[0]).toMatchObject({ data: { title: 'Draft hero' } });
      expect(shown.page.seo.hreflang).toContainEqual(
        expect.objectContaining({ hreflang: 'en', href: 'https://www.example.com/en/about-us' }),
      );
    }

    // Published: live now.
    await publishPage(db, id, 'en', actor);
    expect((await call('/pages/about?locale=en')).status).toBe(404);
    const live = described(pageSchema, (await call('/pages/about-us?locale=en')).body);
    expect(live).toMatchObject({ title: 'About us', blocks: [{ data: { title: 'Draft hero' } }] });
    expect(await preview('page', id)).toMatchObject({ workingCopy: false });

    // A rollback only changes the working copy: the API still serves the published version.
    const [, first] = await pageRevisions(db, id, 'en');
    await rollbackTranslation(ctx, id, 'en', first!.id, actor, { offer });
    expect(described(pageSchema, (await call('/pages/about-us?locale=en')).body)).toEqual(live);
    expect(await preview('page', id)).toMatchObject({
      workingCopy: true,
      page: { title: 'About', slug: 'about' },
    });
  });

  it('serves a post and its shared fields as published while their working copies change', async () => {
    const news = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'News', slug: 'news' },
      actor,
    );
    const id = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello' }, actor);
    const body = (text: string) => ({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    });
    const input = (title: string, text: string) => ({
      title,
      slug: 'hello',
      excerpt: '',
      body: body(text),
      keyTakeaways: [],
      seo: {},
    });
    await savePost(ctx, id, 'en', input('Hello', 'Live words'), actor, { status: 'publish' });
    const before = await call('/posts/hello?locale=en');
    const list = await call('/posts?locale=en');

    await savePost(
      ctx,
      id,
      'en',
      {
        ...input('Hello again', 'Draft words'),
        shared: { cover: null, categoryIds: [news], tagIds: [], authorIds: [] },
      },
      actor,
    );
    expect((await call('/posts/hello?locale=en')).body).toEqual(before.body);
    expect((await call('/posts?locale=en')).body).toEqual(list.body);
    expect((await call('/posts?locale=en&category=news')).body.items).toEqual([]);

    const shown = await preview('post', id);
    expect(shown).toMatchObject({
      type: 'post',
      workingCopy: true,
      post: { title: 'Hello again', categories: [{ slug: 'news' }] },
    });
    if (shown.type === 'post') expect(shown.post.bodyHtml).toContain('Draft words');

    await publishPost(db, id, 'en', actor);
    const live = described(postSchema, (await call('/posts/hello?locale=en')).body);
    expect(live).toMatchObject({ title: 'Hello again', categories: [{ slug: 'news' }] });
    expect(live.bodyHtml).toContain('Draft words');
    expect((await call('/posts?locale=en&category=news')).body.items).toHaveLength(1);
  });
});
