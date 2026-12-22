// The addresses of the catalog (docs/spec/README.md chapter 16, "路由模板"; chapter 18, "Webhook 事件";
// chapter 28: "路由解析、改 slug 后的 301"; docs/adr/0039): which keys a catalog type may have,
// what renaming a type, a category or an item does to the old addresses (301), what deleting
// does (410), and which webhook events tell the frontend. Needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webhookPayloadSchema, type WebhookPayload } from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset, validateConfig } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { currentRouting, resolvePath } from '../../content/routes.ts';
import { activeModules, exportInstanceConfig, initializeInstance } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { rotateWebhookSecret, saveWebhookSettings } from '../api/webhooks.ts';
import type { MediaContext } from '../media/library.ts';
import { PageError } from '../pages/errors.ts';
import { changeStatus, createPage, deletePage } from '../pages/pages.ts';
import { PostError } from '../posts/errors.ts';
import { changePostStatus, createPost, deletePost } from '../posts/posts.ts';
import { saveRedirect } from '../seo/redirects.ts';
import { saveFrontend, saveRouteTemplates } from '../site/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import { createBrand, updateBrand } from './brands.ts';
import {
  createCategory,
  deleteCategory,
  deleteCategoryTranslation,
  saveCategory,
  type CategoryInput,
} from './categories.ts';
import { CatalogError, type CatalogErrorCode, type CatalogErrorDetails } from './errors.ts';
import {
  changeItemStatus,
  createItem,
  createItemTranslation,
  deleteItem,
  deleteItemTranslation,
  publishItem,
  saveItem,
  type ItemShared,
} from './items.ts';
import { createType, deleteType, getType, updateType } from './types.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const KEY = Buffer.alloc(32, 9);

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe.skipIf(!baseUrl)('catalog addresses', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let ctx: MediaContext;
  let root: string;
  let actor: { id: string; ip: string };
  const ids: Record<string, string> = {};
  let counter = 0;

  async function refused(
    run: Promise<unknown>,
  ): Promise<{ code: CatalogErrorCode; details: CatalogErrorDetails }> {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CatalogError);
    const { code, details } = error as CatalogError;
    return { code, details };
  }

  async function invalid(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    const { fields, reason, details } = error as InvalidInputError;
    return { fields, reason, details };
  }

  /** What a frontend path is: `200 catalogItem`, `301 /to`, `410` or `404`. */
  async function at(path: string): Promise<string> {
    const found = await resolvePath(db, await currentRouting(db), path);
    if (found.status === 200) return `200 ${found.type}`;
    if (found.status === 301) return `301 ${found.location}`;
    return String(found.status);
  }

  async function redirectOf(path: string) {
    const r = schema.redirects;
    const [row] = await db
      .select({ to: r.toPath, status: r.status })
      .from(r)
      .where(eq(r.fromPath, path));
    return row ?? null;
  }

  async function deliveries(): Promise<WebhookPayload[]> {
    const rows = await db
      .select({ payload: schema.webhookDeliveries.payload })
      .from(schema.webhookDeliveries)
      .orderBy(asc(schema.webhookDeliveries.createdAt), asc(schema.webhookDeliveries.event));
    return rows.map((r) => webhookPayloadSchema.parse(r.payload));
  }
  const events = async () => (await deliveries()).map((d) => d.event).sort();
  const eventOf = async (event: string) => (await deliveries()).find((d) => d.event === event)!;

  const lastAuditOf = async (action: string) =>
    (await listAudit(db, { limit: 20 })).find((entry) => entry.action === action);

  const type = (key: string, name = key) =>
    createType(db, { key, name: { en: name }, sortOrder: 0, enabled: true }, actor);

  const category = (patch: Partial<CategoryInput>): CategoryInput => ({
    name: 'Pumps',
    slug: 'pumps',
    description: '',
    seo: {},
    cover: null,
    sortOrder: 0,
    showFilters: true,
    ...patch,
  });

  const shared = (categoryId: string, patch: Partial<ItemShared> = {}): ItemShared => ({
    categoryId,
    model: '',
    brandId: null,
    gallery: [],
    downloads: [],
    relatedIds: [],
    sortOrder: 0,
    defaultBusinessType: null,
    specs: {},
    ...patch,
  });

  const content = (name: string, slug: string, categoryId?: string) => ({
    name,
    slug,
    description: doc(`${name}.`),
    applications: [],
    seo: {},
    ...(categoryId && { shared: shared(categoryId) }),
  });

  /** An item published in English, with a slug of its own unless one is given. */
  async function published(categoryId: string, slug?: string) {
    counter += 1;
    const own = slug ?? `item-${counter}`;
    const id = await createItem(ctx, { locale: 'en', name: own, slug: own, categoryId }, actor);
    await changeItemStatus(db, id, 'en', 'publish', actor);
    return { id, slug: own };
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'catalog_addresses'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Corp',
        contentLanguages: ['en', 'zh-CN'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: 'https://www.example.com',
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-catalog-addresses-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    if (!(await activeModules(db, registry)).has('catalog')) {
      await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
    }
    await saveWebhookSettings(db, { url: 'http://127.0.0.1:9/hook', allowPrivate: true }, actor);
    await rotateWebhookSecret(db, KEY, actor);

    // Only the types of this test.
    await db.delete(schema.catalogTypes);
    ids.products = await type('products', 'Products');
    ids.pumps = await createCategory(
      db,
      { typeId: ids.products, locale: 'en', name: 'Pumps', slug: 'pumps' },
      actor,
    );
    await saveCategory(ctx, ids.pumps, 'zh-CN', category({ name: '泵', slug: 'beng' }), actor);
    ids.valves = await createCategory(
      db,
      { typeId: ids.products, locale: 'en', name: 'Valves', slug: 'valves' },
      actor,
    );
    ids.about = await createPage(ctx, { locale: 'en', title: 'About', slug: 'about' }, actor);
    ids.hello = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello' }, actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.delete(schema.webhookDeliveries);
  });

  describe('the key of a catalog type', () => {
    it('is not a reserved slug, a fixed segment of the templates or a slug in use', async () => {
      await saveFrontend(db, { reservedSlugs: ['shop'] }, actor);
      for (const key of ['shop', 'blog', 'authors', 'category']) {
        expect(await refused(type(key)), key).toEqual({
          code: 'key_reserved',
          details: { fields: ['key'] },
        });
      }
      // The slug of a page or post, a draft included: /en/about is the page.
      expect(await refused(type('about'))).toMatchObject({
        code: 'key_in_use',
        details: { fields: ['key'], count: 1, title: 'About' },
      });
      expect(await refused(type('hello'))).toMatchObject({
        code: 'key_in_use',
        details: { fields: ['key'], count: 1, title: 'Hello' },
      });
      expect(await refused(type('products'))).toMatchObject({ code: 'key_taken' });
      await saveFrontend(db, { reservedSlugs: [] }, actor);
      // Now it is free.
      const id = await type('shop');
      await deleteType(db, id, actor);
    });

    it('is a reserved slug itself: no page or post takes it, whether the type is on or off', async () => {
      const off = await createType(
        db,
        { key: 'archive', name: { en: 'Archive' }, sortOrder: 5, enabled: false },
        actor,
      );
      for (const slug of ['products', 'archive']) {
        const page = await createPage(ctx, { locale: 'en', title: 'T', slug }, actor).then(
          () => null,
          (e: unknown) => e,
        );
        expect(page, slug).toBeInstanceOf(PageError);
        expect((page as PageError).code).toBe('slug_reserved');
        const post = await createPost(ctx, { locale: 'en', title: 'T', slug }, actor).then(
          () => null,
          (e: unknown) => e,
        );
        expect(post, slug).toBeInstanceOf(PostError);
        expect((post as PostError).code).toBe('slug_reserved');
      }
      await deleteType(db, off, actor);
    });

    it('cannot become a reserved slug or a fixed segment of a template', async () => {
      expect(
        await invalid(saveFrontend(db, { reservedSlugs: ['news', 'products'] }, actor)),
      ).toEqual({
        fields: ['reservedSlugs'],
        reason: 'catalog_type_key',
        details: { keys: ['products'] },
      });
      expect(
        await invalid(
          saveRouteTemplates(
            db,
            { routes: { tag: '/{locale}/products/{slug}' }, confirmed: null },
            actor,
          ),
        ),
      ).toEqual({
        fields: ['routes.tag'],
        reason: 'catalog_type_key',
        details: { keys: ['products'] },
      });
      expect((await exportInstanceConfig(db)).frontend.reservedSlugs).toEqual([]);
    });

    it('is checked in a configuration file too', async () => {
      // The exported file names the type `products`.
      const config = await exportInstanceConfig(db);
      expect(config.catalog?.types.map((t) => t.key)).toEqual(['products']);
      expect(() => validateConfig(config)).not.toThrow();
      expect(() =>
        validateConfig({
          ...config,
          frontend: { ...config.frontend, reservedSlugs: ['products'] },
        }),
      ).toThrow(/catalog\.types\.0\.key/);
      expect(() =>
        validateConfig({
          ...config,
          frontend: {
            ...config.frontend,
            routes: { ...config.frontend.routes, post: '/{locale}/products/{slug}' },
          },
        }),
      ).toThrow(/catalog\.types\.0\.key/);
    });
  });

  describe('renaming a catalog type', () => {
    it('renames a type without addresses at once', async () => {
      const id = await type('tools', 'Tools');
      await db.delete(schema.webhookDeliveries);
      await updateType(
        db,
        id,
        { key: 'gear', name: { en: 'Tools' }, sortOrder: 0, enabled: true },
        actor,
      );
      expect((await getType(db, id))!.key).toBe('gear');
      expect(await lastAuditOf('catalog.type_key_change')).toMatchObject({
        targetId: id,
        details: { from: 'tools', to: 'gear', addresses: [] },
      });
      // `/site` lists the types.
      expect(await events()).toEqual(['catalog.updated', 'site.updated']);
      await deleteType(db, id, actor);
    });

    it('asks to confirm the addresses that move, then leaves a 301 at every one', async () => {
      const item = await published(ids.pumps!, 'p-1');
      await createItemTranslation(
        ctx,
        item.id,
        { locale: 'zh-CN', name: '一号', slug: 'p-1-zh' },
        actor,
      );
      await changeItemStatus(db, item.id, 'zh-CN', 'publish', actor);
      await db.delete(schema.webhookDeliveries);
      const rename = (confirmed: number | null) =>
        updateType(
          db,
          ids.products!,
          { key: 'goods', name: { en: 'Products' }, sortOrder: 0, enabled: true },
          actor,
          { confirmed },
        );
      // The type page and the categories in two languages, and the item in two: 7 addresses.
      const asked = await refused(rename(null));
      expect(asked).toEqual({
        code: 'confirm_required',
        details: {
          fields: ['key'],
          count: 7,
          moves: [
            { from: '/en/products', to: '/en/goods' },
            { from: '/en/products/pumps', to: '/en/goods/pumps' },
            { from: '/en/products/pumps/p-1', to: '/en/goods/pumps/p-1' },
            { from: '/en/products/valves', to: '/en/goods/valves' },
            { from: '/zh-cn/products', to: '/zh-cn/goods' },
            { from: '/zh-cn/products/beng', to: '/zh-cn/goods/beng' },
            { from: '/zh-cn/products/beng/p-1-zh', to: '/zh-cn/goods/beng/p-1-zh' },
          ],
        },
      });
      // A number that is not the current one is no confirmation.
      expect(await refused(rename(6))).toMatchObject({ code: 'confirm_required' });
      // Nothing changed, nothing announced.
      expect((await getType(db, ids.products!))!.key).toBe('products');
      expect(await at('/en/products/pumps/p-1')).toBe('200 catalogItem');
      expect(await events()).toEqual([]);

      await rename(7);
      expect((await getType(db, ids.products!))!.key).toBe('goods');
      for (const move of asked.details.moves!) {
        expect(await at(move.from), move.from).toBe(`301 ${move.to}`);
        expect(await at(move.to), move.to).toMatch(/^200 catalog/);
      }
      expect(await lastAuditOf('catalog.type_key_change')).toMatchObject({
        targetType: 'catalog_type',
        targetId: ids.products,
        details: { from: 'products', to: 'goods' },
      });
      expect(
        ((await lastAuditOf('catalog.type_key_change'))!.details as { addresses: unknown[] })
          .addresses,
      ).toHaveLength(7);
      expect(await lastAuditOf('seo.redirects_auto')).toMatchObject({
        details: { reason: 'type_key_change' },
      });
      // The frontend hears of the type list, of every old and new address, and of the table.
      expect(await events()).toEqual(['catalog.updated', 'redirects.updated', 'site.updated']);
      const updated = await eventOf('catalog.updated');
      expect(updated.paths).toEqual(
        expect.arrayContaining(['/en/products', '/en/goods', '/zh-cn/goods/beng/p-1-zh']),
      );
      expect(updated.paths).toHaveLength(14);
      // The new key is taken like any other.
      expect(await refused(type('goods'))).toMatchObject({ code: 'key_taken' });
    });

    it('renames back without a loop: the newer address wins', async () => {
      await updateType(
        db,
        ids.products!,
        { key: 'products', name: { en: 'Products' }, sortOrder: 0, enabled: true },
        actor,
        { confirmed: 7 },
      );
      expect(await at('/en/products')).toBe('200 catalogType');
      expect(await at('/en/products/pumps/p-1')).toBe('200 catalogItem');
      expect(await at('/en/goods')).toBe('301 /en/products');
      expect(await at('/zh-cn/goods/beng/p-1-zh')).toBe('301 /zh-cn/products/beng/p-1-zh');
      expect(await redirectOf('/en/products')).toBeNull();
    });

    it('announces a new and a deleted type: the type list and its addresses', async () => {
      const id = await type('leaflets', 'Leaflets');
      expect(await events()).toEqual(['catalog.updated', 'site.updated']);
      await db.delete(schema.webhookDeliveries);
      await deleteType(db, id, actor);
      expect(await events()).toEqual(['catalog.updated', 'site.updated']);
    });

    it('asks and leaves 301s while the type is off, and when it is switched off with the new key', async () => {
      const change = (key: string, enabled: boolean, confirmed: number | null = null) =>
        updateType(
          db,
          ids.products!,
          { key, name: { en: 'Products' }, sortOrder: 0, enabled },
          actor,
          { confirmed },
        );
      // Off and renamed in one save: the addresses were live a moment ago.
      expect(await refused(change('wares', false))).toMatchObject({
        code: 'confirm_required',
        details: { count: 7 },
      });
      expect((await getType(db, ids.products!))!.key).toBe('products');
      await change('wares', false, 7);
      expect(await redirectOf('/en/products/pumps/p-1')).toEqual({
        to: '/en/wares/pumps/p-1',
        status: 301,
      });
      // Nothing is live yet at the end of it.
      expect(await at('/en/wares')).toBe('404');
      // Renamed again while it is off.
      expect(await refused(change('stock', false))).toMatchObject({
        code: 'confirm_required',
        details: { count: 7 },
      });
      await change('stock', false, 7);
      await change('stock', true);
      expect(await at('/en/stock/pumps/p-1')).toBe('200 catalogItem');
      expect(await at('/en/wares/pumps/p-1')).toBe('301 /en/stock/pumps/p-1');
      expect(await at('/en/products/pumps/p-1')).toBe('301 /en/stock/pumps/p-1');
      expect(await at('/zh-cn/products/beng')).toBe('301 /zh-cn/stock/beng');
      await change('products', true, 7);
      expect(await at('/en/products/pumps/p-1')).toBe('200 catalogItem');
    });

    it('lets the addresses of a type win over entries written while it was off', async () => {
      const set = (enabled: boolean) =>
        updateType(db, ids.products!, { name: { en: 'Products' }, sortOrder: 0, enabled }, actor);
      await set(false);
      await saveRedirect(
        db,
        null,
        { from: '/en/products/valves', to: '/en/about', status: '301' },
        actor,
      );
      expect(await at('/en/products/valves')).toBe('301 /en/about');
      await set(true);
      expect(await at('/en/products/valves')).toBe('200 catalogCategory');
      expect(await redirectOf('/en/products/valves')).toBeNull();
    });

    it('moves nothing when a type is switched off or on: its addresses answer 404 meanwhile', async () => {
      const set = (enabled: boolean) =>
        updateType(db, ids.products!, { name: { en: 'Products' }, sortOrder: 0, enabled }, actor);
      await set(false);
      expect(await at('/en/products')).toBe('404');
      expect(await at('/en/products/pumps/p-1')).toBe('404');
      expect(await redirectOf('/en/products/pumps/p-1')).toBeNull();
      const off = await eventOf('catalog.updated');
      expect(off.paths).toEqual(expect.arrayContaining(['/en/products', '/en/products/pumps/p-1']));
      await set(true);
      expect(await at('/en/products/pumps/p-1')).toBe('200 catalogItem');
    });
  });

  describe('categories', () => {
    it('leaves a 301 at the category and at its items when the slug changes', async () => {
      const id = await createCategory(
        db,
        { typeId: ids.products!, locale: 'en', name: 'Seals', slug: 'seals' },
        actor,
      );
      const item = await published(id);
      await db.delete(schema.webhookDeliveries);
      await saveCategory(ctx, id, 'en', category({ name: 'Seals', slug: 'gaskets' }), actor);
      expect(await at('/en/products/seals')).toBe('301 /en/products/gaskets');
      expect(await at(`/en/products/seals/${item.slug}`)).toBe(
        `301 /en/products/gaskets/${item.slug}`,
      );
      expect(await at(`/en/products/gaskets/${item.slug}`)).toBe('200 catalogItem');
      expect(await events()).toEqual(['catalog.updated', 'redirects.updated']);
      expect((await eventOf('catalog.updated')).paths).toEqual(
        expect.arrayContaining([
          '/en/products',
          '/en/products/seals',
          '/en/products/gaskets',
          `/en/products/seals/${item.slug}`,
          `/en/products/gaskets/${item.slug}`,
        ]),
      );
      // A name alone moves nothing.
      await db.delete(schema.webhookDeliveries);
      await saveCategory(ctx, id, 'en', category({ name: 'Gaskets', slug: 'gaskets' }), actor);
      expect(await events()).toEqual(['catalog.updated']);
      // A new category that takes an old address makes it its own again.
      const again = await createCategory(
        db,
        { typeId: ids.products!, locale: 'en', name: 'Seals', slug: 'seals' },
        actor,
      );
      expect(await at('/en/products/seals')).toBe('200 catalogCategory');
      expect(await redirectOf('/en/products/seals')).toBeNull();
      await deleteCategory(db, again, actor);
      expect(await at('/en/products/seals')).toBe('410');
      ids.gaskets = id;
      ids.gasket = item.id;
    });

    it('leaves the same 301s and 410s while the type is off', async () => {
      const set = (enabled: boolean) =>
        updateType(db, ids.products!, { name: { en: 'Products' }, sortOrder: 0, enabled }, actor);
      const create = (name: string, slug: string) =>
        createCategory(db, { typeId: ids.products!, locale: 'en', name, slug }, actor);
      const moved = await create('Belts', 'belts');
      const item = await published(moved);
      const removed = await create('Cords', 'cords');
      await set(false);
      await saveCategory(ctx, moved, 'en', category({ name: 'Belts', slug: 'straps' }), actor);
      await deleteCategory(db, removed, actor);
      await set(true);
      expect(await at('/en/products/belts')).toBe('301 /en/products/straps');
      expect(await at(`/en/products/belts/${item.slug}`)).toBe(
        `301 /en/products/straps/${item.slug}`,
      );
      expect(await at('/en/products/cords')).toBe('410');
    });

    it('answers 410 where a deleted language or category was', async () => {
      const id = await createCategory(
        db,
        { typeId: ids.products!, locale: 'en', name: 'Hoses', slug: 'hoses' },
        actor,
      );
      await saveCategory(ctx, id, 'zh-CN', category({ name: '软管', slug: 'ruanguan' }), actor);
      await db.delete(schema.webhookDeliveries);
      await deleteCategoryTranslation(db, id, 'zh-CN', actor);
      expect(await at('/zh-cn/products/ruanguan')).toBe('410');
      expect(await at('/en/products/hoses')).toBe('200 catalogCategory');
      expect(await events()).toEqual(['catalog.updated', 'redirects.updated']);
      expect((await eventOf('catalog.updated')).paths).toContain('/zh-cn/products/ruanguan');
      await deleteCategory(db, id, actor);
      expect(await at('/en/products/hoses')).toBe('410');
      expect(await redirectOf('/en/products/hoses')).toEqual({ to: null, status: 410 });
    });
  });

  describe('items', () => {
    it('announces a publication with the item, its category and its type page', async () => {
      const id = await createItem(
        ctx,
        { locale: 'en', name: 'Rotor', slug: 'rotor', categoryId: ids.valves! },
        actor,
      );
      expect(await events()).toEqual([]);
      await changeItemStatus(db, id, 'en', 'publish', actor);
      expect(await events()).toEqual(['content.published']);
      expect(await eventOf('content.published')).toMatchObject({
        contentType: 'catalogItem',
        contentId: id,
        locale: 'en',
        allPaths: false,
        // The pages that list it are named in every language: a publication also puts the
        // shared fields live, which every language shows.
        paths: [
          '/en/products',
          '/en/products/valves',
          '/en/products/valves/rotor',
          '/zh-cn/products',
        ],
      });
      expect(await redirectOf('/en/products/valves/rotor')).toBeNull();
      ids.rotor = id;
    });

    it('leaves a 301 when a published item changes its slug', async () => {
      // An edit of a live item is a working copy: nothing moves until it is published.
      await saveItem(ctx, ids.rotor!, 'en', content('Rotor', 'rotor-2'), actor);
      expect(await at('/en/products/valves/rotor')).toBe('200 catalogItem');
      expect(await events()).toEqual([]);
      await publishItem(db, ids.rotor!, 'en', actor);
      expect(await at('/en/products/valves/rotor')).toBe('301 /en/products/valves/rotor-2');
      expect(await at('/en/products/valves/rotor-2')).toBe('200 catalogItem');
      expect(await events()).toEqual([
        'content.published',
        'content.slug_changed',
        'redirects.updated',
      ]);
      expect(await eventOf('content.slug_changed')).toMatchObject({
        contentType: 'catalogItem',
        contentId: ids.rotor,
        locale: 'en',
        pathChange: { from: '/en/products/valves/rotor', to: '/en/products/valves/rotor-2' },
      });
      expect((await eventOf('content.published')).paths).toEqual(
        expect.arrayContaining(['/en/products/valves/rotor', '/en/products/valves/rotor-2']),
      );
    });

    it('leaves a 301 when a published item moves to another category', async () => {
      await saveItem(ctx, ids.rotor!, 'en', content('Rotor', 'rotor-2', ids.pumps!), actor, {
        status: 'publish',
      });
      expect(await at('/en/products/valves/rotor-2')).toBe('301 /en/products/pumps/rotor-2');
      // The chain of the older address is shortened to the current one.
      expect(await at('/en/products/valves/rotor')).toBe('301 /en/products/pumps/rotor-2');
      expect(await at('/en/products/pumps/rotor-2')).toBe('200 catalogItem');
      // Both category pages show a changed list.
      expect((await eventOf('content.published')).paths).toEqual(
        expect.arrayContaining(['/en/products/valves', '/en/products/pumps']),
      );
    });

    it('answers 404 while an item is offline, and 301 from there once it is back elsewhere', async () => {
      await changeItemStatus(db, ids.rotor!, 'en', 'unpublish', actor);
      expect(await events()).toEqual(['content.unpublished']);
      expect((await eventOf('content.unpublished')).paths).toEqual(
        expect.arrayContaining(['/en/products/pumps/rotor-2', '/en/products/pumps']),
      );
      expect(await at('/en/products/pumps/rotor-2')).toBe('404');
      expect(await redirectOf('/en/products/pumps/rotor-2')).toBeNull();
      // Renamed while offline, then published again: the last live address leads to the new.
      await saveItem(ctx, ids.rotor!, 'en', content('Rotor', 'rotor-3'), actor, {
        status: 'publish',
      });
      expect(await at('/en/products/pumps/rotor-2')).toBe('301 /en/products/pumps/rotor-3');
      expect(await at('/en/products/pumps/rotor-3')).toBe('200 catalogItem');
    });

    it('tells the frontend of every language that another category moves', async () => {
      const item = await published(ids.valves!, 'twin');
      await createItemTranslation(
        ctx,
        item.id,
        { locale: 'zh-CN', name: '双子', slug: 'shuangzi' },
        actor,
      );
      // Valves get a Chinese version, so the Chinese item has an address.
      await saveCategory(ctx, ids.valves!, 'zh-CN', category({ name: '阀', slug: 'fa' }), actor);
      await changeItemStatus(db, item.id, 'zh-CN', 'publish', actor);
      await db.delete(schema.webhookDeliveries);
      await saveItem(ctx, item.id, 'en', content('Twin', 'twin', ids.pumps!), actor, {
        status: 'publish',
        confirmShared: 'all',
      });
      const moves = (await deliveries()).filter((d) => d.event === 'content.slug_changed');
      expect(moves.map((d) => [d.locale, d.pathChange]).sort()).toEqual([
        ['en', { from: '/en/products/valves/twin', to: '/en/products/pumps/twin' }],
        ['zh-CN', { from: '/zh-cn/products/fa/shuangzi', to: '/zh-cn/products/beng/shuangzi' }],
      ]);
      expect(await at('/zh-cn/products/fa/shuangzi')).toBe('301 /zh-cn/products/beng/shuangzi');
      await deleteItem(db, item.id, actor);
    });

    describe('offline while its address changes', () => {
      const TEMPLATE = '/{locale}/{type}/{category}/{slug}';
      const template = async (catalogItem: string) => {
        const input = { routes: { catalogItem } };
        const error = await saveRouteTemplates(db, { ...input, confirmed: null }, actor).then(
          () => null,
          (e: unknown) => e as InvalidInputError,
        );
        if (!error) return;
        const { count } = error.details as { count: number };
        await saveRouteTemplates(db, { ...input, confirmed: count }, actor);
      };
      const renameType = async (key: string) => {
        const input = { key, name: { en: 'Products' }, sortOrder: 0, enabled: true };
        const { details } = await refused(updateType(db, ids.products!, input, actor));
        await updateType(db, ids.products!, input, actor, { confirmed: details.count! });
      };
      /** An item of a category of its own that was live and is offline now. */
      async function offline(slug: string) {
        const categoryId = await createCategory(
          db,
          { typeId: ids.products!, locale: 'en', name: slug, slug: `${slug}-line` },
          actor,
        );
        const item = await published(categoryId, slug);
        await changeItemStatus(db, item.id, 'en', 'unpublish', actor);
        return { ...item, categoryId, old: `/en/products/${slug}-line/${slug}` };
      }

      it('leads from the last live address to the new one after a new category slug', async () => {
        const item = await offline('off-a');
        await saveCategory(
          ctx,
          item.categoryId,
          'en',
          category({ name: 'A', slug: 'line-a' }),
          actor,
        );
        expect(await at(item.old)).toBe('404');
        await changeItemStatus(db, item.id, 'en', 'publish', actor);
        expect(await at(item.old)).toBe('301 /en/products/line-a/off-a');
      });

      it('does after a new type key', async () => {
        const item = await offline('off-b');
        await renameType('wares');
        await changeItemStatus(db, item.id, 'en', 'publish', actor);
        expect(await at(item.old)).toBe('301 /en/wares/off-b-line/off-b');
        await renameType('products');
        expect(await at(item.old)).toBe('200 catalogItem');
      });

      it('does after a new template', async () => {
        const item = await offline('off-c');
        await template('/{locale}/{type}/{category}/i/{slug}');
        await changeItemStatus(db, item.id, 'en', 'publish', actor);
        expect(await at(item.old)).toBe('301 /en/products/off-c-line/i/off-c');
        await template(TEMPLATE);
        expect(await at(item.old)).toBe('200 catalogItem');
      });

      it('does after a move to another category from another language', async () => {
        const item = await offline('off-d');
        await createItemTranslation(
          ctx,
          item.id,
          { locale: 'zh-CN', name: '丁', slug: 'ding' },
          actor,
        );
        await saveItem(ctx, item.id, 'zh-CN', content('丁', 'ding', ids.pumps!), actor, {
          status: 'publish',
        });
        expect(await at(item.old)).toBe('404');
        await changeItemStatus(db, item.id, 'en', 'publish', actor);
        expect(await at(item.old)).toBe('301 /en/products/pumps/off-d');
      });

      it('answers 410 at the last live address when it is deleted, not at the new one', async () => {
        const item = await offline('off-e');
        await saveCategory(
          ctx,
          item.categoryId,
          'en',
          category({ name: 'E', slug: 'line-e' }),
          actor,
        );
        await deleteItem(db, item.id, actor);
        expect(await at(item.old)).toBe('410');
        expect(await redirectOf('/en/products/line-e/off-e')).toBeNull();
        expect(await db.select().from(schema.offlineAddresses)).not.toContainEqual(
          expect.objectContaining({ entityId: item.id }),
        );
      });

      it('leaves an address alone that other content has taken meanwhile', async () => {
        for (const end of ['publish', 'delete'] as const) {
          const slug = `off-f-${end}`;
          const item = await offline(slug);
          // The old category slug and item slug go to others.
          await saveCategory(
            ctx,
            item.categoryId,
            'en',
            category({ name: 'F', slug: `line-${slug}` }),
            actor,
          );
          const taker = await createCategory(
            db,
            { typeId: ids.products!, locale: 'en', name: 'Taker', slug: `${slug}-line` },
            actor,
          );
          // Item slugs are unique in a language, so the old one has to be free first.
          await saveItem(ctx, item.id, 'en', content('F', `${slug}-new`), actor);
          await published(taker, slug);
          expect(await at(item.old)).toBe('200 catalogItem');
          if (end === 'publish') await changeItemStatus(db, item.id, 'en', 'publish', actor);
          else await deleteItem(db, item.id, actor);
          expect(await at(item.old), end).toBe('200 catalogItem');
          expect(await redirectOf(item.old), end).toBeNull();
        }
      });

      it('keeps an entry that was made at the address meanwhile', async () => {
        const item = await offline('off-g');
        await saveRedirect(db, null, { from: item.old, to: '/en/about', status: '301' }, actor);
        await saveCategory(
          ctx,
          item.categoryId,
          'en',
          category({ name: 'G', slug: 'line-g' }),
          actor,
        );
        await changeItemStatus(db, item.id, 'en', 'publish', actor);
        expect(await at(item.old)).toBe('301 /en/about');
      });

      it('falls back to the newest version for what went offline before addresses were kept', async () => {
        const item = await offline('off-h');
        // As an instance from before the table has it.
        await db
          .delete(schema.offlineAddresses)
          .where(eq(schema.offlineAddresses.entityId, item.id));
        await saveItem(ctx, item.id, 'en', content('H', 'off-h2'), actor, { status: 'publish' });
        expect(await at(item.old)).toBe('301 /en/products/off-h-line/off-h2');
      });

      it('works the same for pages and posts when their template changes', async () => {
        const page = await createPage(ctx, { locale: 'en', title: 'Terms', slug: 'terms' }, actor);
        const gone = await createPage(ctx, { locale: 'en', title: 'Press', slug: 'press' }, actor);
        const post = await createPost(ctx, { locale: 'en', title: 'News', slug: 'news' }, actor);
        const lost = await createPost(ctx, { locale: 'en', title: 'Lost', slug: 'lost' }, actor);
        for (const id of [page, gone]) {
          await changeStatus(db, id, 'en', 'publish', actor);
          await changeStatus(db, id, 'en', 'unpublish', actor);
        }
        for (const id of [post, lost]) {
          await changePostStatus(db, id, 'en', 'publish', actor);
          await changePostStatus(db, id, 'en', 'unpublish', actor);
        }
        const before = (await exportInstanceConfig(db)).frontend.routes;
        await saveRouteTemplates(
          db,
          {
            routes: { page: '/{locale}/p/{slug}', post: '/{locale}/stories/{slug}' },
            confirmed: null,
          },
          actor,
        );
        await changeStatus(db, page, 'en', 'publish', actor);
        await changePostStatus(db, post, 'en', 'publish', actor);
        await deletePage(db, gone, actor);
        await deletePost(db, lost, actor);
        expect(await at('/en/terms')).toBe('301 /en/p/terms');
        expect(await at('/en/blog/news')).toBe('301 /en/stories/news');
        expect(await at('/en/press')).toBe('410');
        expect(await at('/en/blog/lost')).toBe('410');
        expect(await redirectOf('/en/p/press')).toBeNull();
        expect(await redirectOf('/en/stories/lost')).toBeNull();
        await saveRouteTemplates(
          db,
          { routes: { page: before.page, post: before.post }, confirmed: 2 },
          actor,
        );
        expect(await at('/en/terms')).toBe('200 page');
      });
    });

    it('answers 410 where a deleted language or item was live', async () => {
      await createItemTranslation(
        ctx,
        ids.rotor!,
        { locale: 'zh-CN', name: '转子', slug: 'zhuanzi' },
        actor,
      );
      await changeItemStatus(db, ids.rotor!, 'zh-CN', 'publish', actor);
      await db.delete(schema.webhookDeliveries);
      await deleteItemTranslation(db, ids.rotor!, 'zh-CN', actor);
      expect(await at('/zh-cn/products/beng/zhuanzi')).toBe('410');
      expect(await events()).toEqual(['content.deleted', 'redirects.updated']);
      expect(await eventOf('content.deleted')).toMatchObject({
        contentType: 'catalogItem',
        contentId: ids.rotor,
        locale: 'zh-CN',
      });
      await db.delete(schema.webhookDeliveries);
      await deleteItem(db, ids.rotor!, actor);
      expect(await at('/en/products/pumps/rotor-3')).toBe('410');
      // The older addresses lead nowhere any more either.
      expect(await at('/en/products/valves/rotor')).toBe('410');
      expect(await events()).toEqual(['content.deleted', 'redirects.updated']);
    });

    it('records nothing for a draft that never had an address', async () => {
      const id = await createItem(
        ctx,
        { locale: 'en', name: 'Sketch', slug: 'sketch', categoryId: ids.valves! },
        actor,
      );
      await deleteItem(db, id, actor);
      expect(await at('/en/products/valves/sketch')).toBe('404');
      expect(await redirectOf('/en/products/valves/sketch')).toBeNull();
      expect(await events()).toEqual([]);
    });

    it('answers 410 where an item was that is deleted while its type is off', async () => {
      const item = await published(ids.valves!, 'ghost');
      const set = (enabled: boolean) =>
        updateType(db, ids.products!, { name: { en: 'Products' }, sortOrder: 0, enabled }, actor);
      await set(false);
      await deleteItem(db, item.id, actor);
      await set(true);
      expect(await at('/en/products/valves/ghost')).toBe('410');
    });
  });

  describe('dictionaries', () => {
    it('announces a change of a brand with every address of the catalog', async () => {
      const id = await createBrand(
        ctx,
        { key: 'acme', name: { en: 'Acme' }, logo: null, sortOrder: 0 },
        actor,
      );
      expect(await events()).toEqual(['catalog.updated']);
      await db.delete(schema.webhookDeliveries);
      await updateBrand(ctx, id, { name: { en: 'ACME' }, logo: null, sortOrder: 0 }, actor);
      const updated = await eventOf('catalog.updated');
      expect(updated).toMatchObject({ contentType: null, contentId: null, allPaths: false });
      expect(updated.paths).toEqual(
        expect.arrayContaining([
          '/en/products',
          '/en/products/pumps',
          '/en/products/pumps/p-1',
          '/zh-cn/products/beng/p-1-zh',
        ]),
      );
    });

    it('moves the addresses of the catalog while its module is off, after the same confirmation', async () => {
      await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
      try {
        await db.delete(schema.webhookDeliveries);
        expect(await at('/en/products/pumps/p-1')).toBe('404');
        const input = { routes: { catalogItem: '/{locale}/{type}/{category}/i/{slug}' } };
        const asked = await invalid(saveRouteTemplates(db, { ...input, confirmed: null }, actor));
        expect(asked.reason).toBe('confirm_required');
        await saveRouteTemplates(
          db,
          { ...input, confirmed: (asked.details as { count: number }).count },
          actor,
        );
        expect(await redirectOf('/en/products/pumps/p-1')).toEqual({
          to: '/en/products/pumps/i/p-1',
          status: 301,
        });
        expect(await events()).not.toContain('catalog.updated');
      } finally {
        await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
      }
      expect(await at('/en/products/pumps/i/p-1')).toBe('200 catalogItem');
      expect(await at('/en/products/pumps/p-1')).toBe('301 /en/products/pumps/i/p-1');
      // With the module on it is the same.
      const back = { routes: { catalogItem: '/{locale}/{type}/{category}/{slug}' } };
      const asked = await invalid(saveRouteTemplates(db, { ...back, confirmed: null }, actor));
      expect(asked.reason).toBe('confirm_required');
      const count = (asked.details as { count: number }).count;
      expect(count).toBeGreaterThan(0);
      await saveRouteTemplates(db, { ...back, confirmed: count }, actor);
      expect(await at('/en/products/pumps/i/p-1')).toBe('301 /en/products/pumps/p-1');
    });
  });
});
