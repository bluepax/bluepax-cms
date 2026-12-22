// The catalog outside its own addresses (docs/spec/README.md chapters 7, 8 and 15; chapter 28:
// "区块 7、8"; docs/adr/0040): the category entry, the catalog list and the Hero's selector bar
// in `GET /pages/{slug}`, catalog item cards in rich text, the related items of posts, menu
// items that point at the catalog, the protection of what is in use, the blocks that follow a
// catalog type's new key, the webhook paths and the one-time offer of blocks 7 and 8. Needs a
// PostgreSQL server (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCK_KEYS } from '@bluepax/cms-blocks';
import {
  catalogItemSchema,
  pageSchema,
  postSchema,
  previewSchema,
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
import { freshTestDatabase, recordQueries } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { desc, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { listAudit } from '../audit.ts';
import { setAvailableBlocks } from '../available-blocks.ts';
import { emptySeo } from '../content/seo.ts';
import { InvalidInputError } from '../modules/site/values.ts';
import {
  activeModules,
  exportInstanceConfig,
  initializeInstance,
  instanceSettings,
} from '../instance.ts';
import { offerArrivedBlocks, switchModule } from '../module-switches.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret, rotatePreviewSecret } from '../modules/api/frontend.ts';
import { createPreviewToken } from '../modules/api/preview.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import { rotateWebhookSecret, saveWebhookSettings } from '../modules/api/webhooks.ts';
import { createBrand, setBrandsEnabled } from '../modules/catalog/brands.ts';
import {
  createCategory,
  deleteCategory,
  deleteCategoryTranslation,
  saveCategory,
} from '../modules/catalog/categories.ts';
import { CatalogError } from '../modules/catalog/errors.ts';
import {
  changeItemStatus,
  createItem,
  deleteItem,
  getItem,
  saveItem,
  type ItemShared,
} from '../modules/catalog/items.ts';
import {
  catalogCategoryUses,
  catalogItemUses,
  catalogTypeUses,
} from '../modules/catalog/references.ts';
import { deleteType, updateType } from '../modules/catalog/types.ts';
import { replaceMedia, uploadMedia, type MediaContext } from '../modules/media/library.ts';
import { saveBusinessTypes, saveFormSettings } from '../modules/inquiries/definitions.ts';
import { PageError } from '../modules/pages/errors.ts';
import {
  createPage,
  createTranslation,
  getTranslation,
  pageRevisions,
  pagesSetup,
  publishPage,
  rollbackTranslation,
  saveTranslation,
  deletePage,
} from '../modules/pages/pages.ts';
import { PostError } from '../modules/posts/errors.ts';
import { createPost, getPost, savePost } from '../modules/posts/posts.ts';
import { createNavItem, deleteNavItem } from '../modules/site/navigation.ts';
import { handleDeliveryRequest } from './http.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const SITE = 'https://www.example.com';
const MISSING = '00000000-0000-4000-8000-00000000dead';
const KEY = Buffer.alloc(32, 7);

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const card = (itemId: string) => ({ type: 'catalogItem', attrs: { itemId } });
const doc = (...content: unknown[]) => ({ type: 'doc', content });

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe.skipIf(!baseUrl)('the catalog in pages, posts and menus', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let token: string;
  let secret: string;
  /** Types, categories, specs, options and items by key. */
  const ids: Record<string, string> = {};

  async function call(path: string) {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1${path}`, {
        headers: { authorization: `Bearer ${token}` },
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
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** A request that must answer 200 with a body that is exactly its contract. */
  async function get<S extends z.ZodType>(path: string, contract: S): Promise<z.output<S>> {
    const { status, body } = await call(path);
    expect(status, JSON.stringify(body)).toBe(200);
    const parsed = contract.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  const offer = async () =>
    (await pagesSetup(db, registry, await activeModules(db, registry))).offer;

  const shared = (patch: Partial<ItemShared> = {}): ItemShared => ({
    categoryId: ids.pumps!,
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

  /** An item with an English version, published unless `draft`. */
  async function item(
    key: string,
    name: string,
    fields: Partial<ItemShared> = {},
    options: { draft?: boolean; description?: unknown } = {},
  ) {
    const categoryId = fields.categoryId ?? ids.pumps!;
    const id = await createItem(ctx, { locale: 'en', name, slug: key, categoryId }, actor);
    await saveItem(
      ctx,
      id,
      'en',
      {
        name,
        slug: key,
        description: options.description ?? doc(paragraph(`${name} in words.`)),
        applications: [],
        seo: {},
        shared: shared(fields),
      },
      actor,
      options.draft ? {} : { status: 'publish' },
    );
    ids[key] = id;
    return id;
  }

  /** Saves a page's English version with these blocks; published unless `draft`. */
  async function page(
    slug: string,
    blocks: { type: string; data: Record<string, unknown> }[],
    options: { draft?: boolean; id?: string } = {},
  ) {
    const id = options.id ?? (await createPage(ctx, { locale: 'en', title: slug, slug }, actor));
    await saveTranslation(ctx, id, 'en', { title: slug, slug, seo: {}, blocks }, actor, {
      offer: await offer(),
      ...(options.draft ? {} : { status: 'publish' as const }),
    });
    return id;
  }

  const delivered = async (slug: string, locale = 'en') =>
    get(`/pages/${slug}?locale=${locale}`, pageSchema);

  const postInput = (slug: string, body: unknown, catalogItemIds: string[]) => ({
    title: slug,
    slug,
    excerpt: '',
    body,
    keyTakeaways: [],
    seo: {},
    shared: { cover: null, categoryIds: [], tagIds: [], authorIds: [], catalogItemIds },
  });

  async function post(slug: string, body: unknown, catalogItemIds: string[] = []) {
    const id = await createPost(ctx, { locale: 'en', title: slug, slug }, actor);
    await savePost(ctx, id, 'en', postInput(slug, body, catalogItemIds), actor, {
      status: 'publish',
    });
    return id;
  }

  const navInput = (label: string, link: Record<string, string | null> = {}) => ({
    parentId: null,
    label: { en: label, 'zh-CN': label },
    url: '',
    pageId: null,
    postCategoryId: null,
    postId: null,
    catalogTypeId: null,
    catalogCategoryId: null,
    catalogItemId: null,
    newTab: false,
    sortOrder: 0,
    ...link,
  });

  const categoryFields = (name: string, slug: string) => ({
    name,
    slug,
    description: '',
    seo: {},
    cover: null as string | null,
    sortOrder: 9,
    showFilters: true,
  });

  const events = async (event: string) =>
    (
      await db
        .select({ payload: schema.webhookDeliveries.payload })
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.event, event))
        .orderBy(desc(schema.webhookDeliveries.createdAt))
    ).map((row) => row.payload as { paths: string[]; contentId: string | null });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-catalog-embeds-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    pool = createPool(await freshTestDatabase(baseUrl!, 'catalog_embeds'), 4);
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
        frontendBaseUrl: SITE,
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
    ctx = { db, storage };
    if (!(await activeModules(db, registry)).has('catalog')) {
      await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
    }
    await setAvailableBlocks(db, registry, { blocks: BLOCK_KEYS }, actor);
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;

    await db.delete(schema.catalogTypes);
    const types = await db
      .insert(schema.catalogTypes)
      .values([
        { key: 'products', name: { en: 'Products', 'zh-CN': '产品' }, sortOrder: 10 },
        { key: 'services', name: { en: 'Services' }, sortOrder: 20 },
        { key: 'retired', name: { en: 'Retired' }, sortOrder: 30 },
      ])
      .returning({ id: schema.catalogTypes.id, key: schema.catalogTypes.key });
    for (const row of types) ids[row.key] = row.id;
    const category = (typeId: string, name: string, slug: string) =>
      createCategory(db, { typeId, locale: 'en', name, slug }, actor);
    ids.pumps = await category(ids.products!, 'Pumps', 'pumps');
    ids.valves = await category(ids.products!, 'Valves', 'valves');
    ids.spare = await category(ids.products!, 'Spare', 'spare');
    ids.repairs = await category(ids.services!, 'Repairs', 'repairs');
    ids.old = await category(ids.retired!, 'Old things', 'old-things');
    // A type that is switched off, with a category from before.
    await db
      .update(schema.catalogTypes)
      .set({ enabled: false })
      .where(eq(schema.catalogTypes.id, ids.retired!));
    // Pumps exist in Chinese too.
    await db.insert(schema.categoriesTranslations).values({
      entityId: ids.pumps!,
      locale: 'zh-CN',
      name: '泵',
      slug: 'beng',
      description: '',
      seo: emptySeo(),
    });
    const order = { pumps: 1, valves: 2, spare: 3 };
    for (const [key, sortOrder] of Object.entries(order)) {
      await db
        .update(schema.categories)
        .set({ sortOrder })
        .where(eq(schema.categories.id, ids[key]!));
    }

    const specs = await db
      .insert(schema.specDefinitions)
      .values([
        {
          key: 'flow',
          name: { en: 'Flow' },
          unit: 'l/min',
          type: 'number',
          filterable: true,
          onCard: true,
          sortOrder: 10,
        },
        {
          key: 'material',
          name: { en: 'Material' },
          type: 'enum',
          filterable: true,
          sortOrder: 20,
        },
        // An enum that is not filterable: not in the selector bar.
        { key: 'grade', name: { en: 'Grade' }, type: 'enum', sortOrder: 30 },
        // Filterable, but no published item has a value.
        { key: 'seal', name: { en: 'Seal' }, type: 'enum', filterable: true, sortOrder: 40 },
      ])
      .returning({ id: schema.specDefinitions.id, key: schema.specDefinitions.key });
    for (const row of specs) ids[row.key] = row.id;
    await db.insert(schema.specScopes).values(
      ['flow', 'material', 'grade', 'seal'].map((key) => ({
        specId: ids[key]!,
        catalogTypeId: ids.products!,
      })),
    );
    const options = await db
      .insert(schema.specOptions)
      .values([
        { specId: ids.material!, key: 'steel', label: { en: 'Steel' }, sortOrder: 10 },
        { specId: ids.material!, key: 'brass', label: { en: 'Brass' }, sortOrder: 20 },
        { specId: ids.material!, key: 'unused', label: { en: 'Unused' }, sortOrder: 30 },
        { specId: ids.grade!, key: 'a', label: { en: 'Grade A' }, sortOrder: 10 },
        { specId: ids.seal!, key: 'soft', label: { en: 'Soft' }, sortOrder: 10 },
      ])
      .returning({ id: schema.specOptions.id, key: schema.specOptions.key });
    for (const row of options) ids[row.key] = row.id;

    await item('alpha', 'Pump Alpha', {
      model: 'A-100',
      sortOrder: 1,
      specs: {
        [ids.flow!]: { num: 20 },
        [ids.material!]: { options: [ids.steel!] },
        [ids.grade!]: { options: [ids.a!] },
      },
    });
    await item('beta', 'Pump Beta', {
      model: 'B-200',
      sortOrder: 2,
      specs: { [ids.flow!]: { num: 50 }, [ids.material!]: { options: [ids.brass!] } },
    });
    await item('gamma', 'Pump Gamma', { sortOrder: 3 });
    await item('valve', 'Valve One', { categoryId: ids.valves! });
    // A draft: it has the soft seal, which therefore no published item has.
    await item(
      'draft',
      'Pump Draft',
      { sortOrder: 0, specs: { [ids.seal!]: { options: [ids.soft!] } } },
      { draft: true },
    );
    await item('repair', 'Repair visit', { categoryId: ids.repairs! });

    await saveWebhookSettings(db, { url: `${SITE}/hook`, allowPrivate: false }, actor);
    await rotateWebhookSecret(db, Buffer.alloc(32, 5), actor);
    secret = await rotatePreviewSecret(db, KEY, actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('blocks of a page', () => {
    it('gives a category entry the type and its categories of the language, in their order', async () => {
      await page('entry', [{ type: 'category-entry', data: { catalogType: 'products' } }]);
      const [block] = (await delivered('entry')).blocks;
      expect(block!.catalogType).toMatchObject({
        key: 'products',
        name: 'Products',
        path: '/en/products',
      });
      expect(block!.categories!.map((c) => [c.name, c.slug, c.path, c.itemCount, c.cover])).toEqual(
        [
          // The draft does not count.
          ['Pumps', 'pumps', '/en/products/pumps', 3, null],
          ['Valves', 'valves', '/en/products/valves', 1, null],
          ['Spare', 'spare', '/en/products/spare', 0, null],
        ],
      );
    });

    it('gives a category entry nothing for no type, a type that is off, and an empty type', async () => {
      await page('entries', [
        { type: 'category-entry', data: { catalogType: null } },
        { type: 'category-entry', data: { catalogType: 'retired' } },
      ]);
      const blocks = (await delivered('entries')).blocks;
      expect(blocks.map((b) => [b.catalogType, b.categories])).toEqual([
        [null, []],
        [null, []],
      ]);
    });

    it('gives a hand-picked catalog list its published items in the picked order', async () => {
      await page('picked', [
        {
          type: 'catalog-list',
          data: {
            mode: 'manual',
            itemIds: [ids.valve!, ids.draft!, ids.beta!, ids.alpha!],
            // Kept, but not used in this mode.
            categoryId: ids.spare!,
          },
        },
      ]);
      const [block] = (await delivered('picked')).blocks;
      expect(block!.items!.map((i) => i.name)).toEqual(['Valve One', 'Pump Beta', 'Pump Alpha']);
      expect(block!.items![2]).toMatchObject({
        model: 'A-100',
        path: '/en/products/pumps/alpha',
        category: { name: 'Pumps' },
      });
      // On a card: only the specs marked for cards.
      expect(block!.items![2]!.specs.map((s) => [s.key, s.number])).toEqual([['flow', 20]]);
    });

    it('gives a catalog list by category its first N items in the editor’s order', async () => {
      await page('by-category', [
        { type: 'catalog-list', data: { mode: 'category', categoryId: ids.pumps!, limit: 2 } },
        { type: 'catalog-list', data: { mode: 'category', categoryId: ids.pumps!, limit: 24 } },
        { type: 'catalog-list', data: { mode: 'category', categoryId: null } },
        // Hand-picked items are not used in this mode.
        {
          type: 'catalog-list',
          data: { mode: 'category', categoryId: ids.spare!, itemIds: [ids.alpha!] },
        },
      ]);
      const blocks = (await delivered('by-category')).blocks;
      expect(blocks.map((b) => b.items!.map((i) => i.name))).toEqual([
        ['Pump Alpha', 'Pump Beta'],
        ['Pump Alpha', 'Pump Beta', 'Pump Gamma'],
        [],
        [],
      ]);
    });

    it('offers in the selector bar the categories and the filterable enum specs in use', async () => {
      await page('hero', [
        { type: 'hero', data: { title: 'Find', selector: { catalogType: 'products' } } },
        { type: 'hero', data: { title: 'Plain' } },
        { type: 'hero', data: { title: 'Off', selector: { catalogType: 'retired' } } },
      ]);
      const [bar, plain, off] = (await delivered('hero')).blocks;
      expect(bar!.selector).toEqual({
        type: { id: ids.products, key: 'products', name: 'Products', path: '/en/products' },
        categories: [
          { id: ids.pumps, slug: 'pumps', name: 'Pumps', path: '/en/products/pumps' },
          { id: ids.valves, slug: 'valves', name: 'Valves', path: '/en/products/valves' },
          { id: ids.spare, slug: 'spare', name: 'Spare', path: '/en/products/spare' },
        ],
        // Not the number spec, not the enum that is not filterable, not the one only a draft
        // has; of the options only those in use, in dictionary order.
        specs: [
          {
            key: 'material',
            name: 'Material',
            options: [
              { key: 'steel', label: 'Steel' },
              { key: 'brass', label: 'Brass' },
            ],
          },
        ],
      });
      // No bar: the field is absent. A type that is off: null.
      expect('selector' in plain!).toBe(false);
      expect(off!.selector).toBeNull();
      // What the bar offers is what the list of the type filters by.
      const list = await call('/catalog/products/items?category=pumps&spec.material=brass');
      expect(list.body.items.map((i: { name: string }) => i.name)).toEqual(['Pump Beta']);
    });

    it('leaves out in a language what is not published there', async () => {
      const id = await page('both', [
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [ids.alpha!] } },
        { type: 'category-entry', data: { catalogType: 'products' } },
        { type: 'hero', data: { title: 'Find', selector: { catalogType: 'services' } } },
      ]);
      const blocks = (await getTranslation(db, id, 'en')).blocks;
      await createTranslation(ctx, id, { locale: 'zh-CN', title: '两种', slug: 'liang' }, actor);
      await saveTranslation(
        ctx,
        id,
        'zh-CN',
        {
          title: '两种',
          slug: 'liang',
          seo: {},
          blocks: blocks.map(({ type, data }) => ({ type, data })),
        },
        actor,
        { offer: await offer(), status: 'publish' },
      );
      const [list, entry, hero] = (await delivered('liang', 'zh-CN')).blocks;
      // No item is published in Chinese; of the categories only the pumps exist there; the
      // services have no category there, so the bar has nowhere to send its choice.
      expect(list!.items).toEqual([]);
      expect(entry!.catalogType).toMatchObject({ name: '产品', path: '/zh-cn/products' });
      expect(entry!.categories!.map((c) => [c.name, c.itemCount])).toEqual([['泵', 0]]);
      expect(hero!.selector).toBeNull();
    });

    it('refuses a block that names an item, a category or a type that does not exist', async () => {
      const refused = async (data: Record<string, unknown>, type = 'catalog-list') => {
        const error = await failure(() =>
          page(`bad-${Math.random()}`.replace('.', ''), [{ type, data }]),
        );
        expect(error).toBeInstanceOf(PageError);
        return (error as PageError).details.fields;
      };
      expect(await refused({ mode: 'manual', itemIds: [ids.alpha!, MISSING] })).toEqual([
        'blocks.0.data.itemIds.1',
      ]);
      expect(await refused({ mode: 'category', categoryId: MISSING })).toEqual([
        'blocks.0.data.categoryId',
      ]);
      expect(await refused({ catalogType: 'nothing' }, 'category-entry')).toEqual([
        'blocks.0.data.catalogType',
      ]);
      expect(await refused({ title: 'x', selector: { catalogType: 'nothing' } }, 'hero')).toEqual([
        'blocks.0.data.selector.catalogType',
      ]);
      // A category of the other mode is kept without a check, like the items above.
      await page('kept', [
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [], categoryId: MISSING } },
      ]);
    });

    it('reads a page with catalog blocks with a number of queries that its items do not change', async () => {
      const counted = async (slug: string) =>
        (
          await recordQueries(async () => {
            expect((await call(`/pages/${slug}?locale=en`)).status).toBe(200);
          })
        ).length;
      await page('one-item', [
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [ids.alpha!] } },
      ]);
      await page('many-items', [
        {
          type: 'catalog-list',
          data: { mode: 'manual', itemIds: [ids.alpha!, ids.beta!, ids.gamma!, ids.valve!] },
        },
      ]);
      await page('no-catalog', [{ type: 'hero', data: { title: 'Plain' } }]);
      await page('full', [
        { type: 'hero', data: { title: 'Find', selector: { catalogType: 'products' } } },
        { type: 'category-entry', data: { catalogType: 'products' } },
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [ids.alpha!, ids.beta!] } },
        { type: 'catalog-list', data: { mode: 'category', categoryId: ids.pumps! } },
        { type: 'rich-text', data: { body: doc(card(ids.alpha!), card(ids.valve!)) } },
        { type: 'text-media', data: { body: doc(card(ids.gamma!)) } },
      ]);
      const one = await counted('one-item');
      expect(await counted('many-items')).toBe(one);
      // A page without the catalog pays nothing for it.
      const plain = await counted('no-catalog');
      expect(plain).toBe(PLAIN_PAGE_QUERIES);
      // A list costs the same few queries whatever it shows.
      expect(one - plain).toBe(CARD_QUERIES);
      // Every kind of catalog block and cards in two bodies: the dictionaries are read once,
      // and the cards of all rich text with one read of the items and one of their specs.
      expect((await counted('full')) - plain).toBe(FULL_PAGE_QUERIES);
    });
  });

  it('starts the form of a contact block with a business type it offers, or none', async () => {
    const types = (enabled: boolean) => [{ key: 'parts', name: { en: 'Parts' }, enabled }];
    const data = { showForm: true, businessType: 'parts' };
    await saveBusinessTypes(db, types(true), actor);
    const id = await page('contact-form', [{ type: 'contact-cta', data }]);
    const given = async () => (await delivered('contact-form')).blocks[0]!.data.businessType;
    try {
      expect(await given()).toBe('parts');
      await saveBusinessTypes(db, types(false), actor);
      expect(await given()).toBeNull();
      await saveBusinessTypes(db, types(true), actor);
      const { builtIn, rateLimit } = (await instanceSettings(db)).inquiries;
      const off = { ...builtIn, businessType: { ...builtIn.businessType, enabled: false } };
      await saveFormSettings(db, { builtIn: off, rateLimit }, actor);
      expect(await given()).toBeNull();
      await saveFormSettings(db, { builtIn, rateLimit }, actor);
      expect(await given()).toBe('parts');
    } finally {
      await deletePage(db, id, actor);
      await saveBusinessTypes(db, [], actor);
    }
  });

  describe('catalog item cards in rich text', () => {
    it('writes the card of a published item into the HTML and gives its data once', async () => {
      await page('story', [
        {
          type: 'rich-text',
          data: {
            body: doc(
              paragraph('Before.'),
              card(ids.alpha!),
              card(ids.draft!),
              paragraph('After.'),
            ),
          },
        },
        { type: 'text-media', data: { body: doc(card(ids.beta!), card(ids.alpha!)) } },
      ]);
      const found = await delivered('story');
      expect(Object.keys(found.catalogItems).sort()).toEqual([ids.alpha!, ids.beta!].sort());
      expect(found.catalogItems[ids.alpha!]).toMatchObject({ name: 'Pump Alpha', model: 'A-100' });
      const html = found.blocks[0]!.html.body!;
      expect(html).toBe(
        '<p>Before.</p>' +
          `<aside class="catalog-item-card" data-catalog-item="${ids.alpha}">` +
          '<a href="/en/products/pumps/alpha">' +
          '<span class="catalog-item-card-name">Pump Alpha</span>' +
          '<span class="catalog-item-card-model">A-100</span></a>' +
          '<dl class="catalog-item-card-specs"><dt>Flow</dt><dd>20 l/min</dd></dl>' +
          '</aside>' +
          // The draft's card is left out, in the HTML and in the data.
          '<p>After.</p>',
      );
      expect(found.blocks[1]!.html.body).toContain(`data-catalog-item="${ids.beta}"`);
      // The stored document keeps every card.
      expect(JSON.stringify(found.blocks[0]!.data)).toContain(ids.draft!);
    });

    it('refuses a card inside another block, a card of no item and more cards than allowed', async () => {
      const body = async (content: unknown) => {
        const error = await failure(() =>
          page(`cards-${Math.random()}`.replace('.', ''), [
            { type: 'rich-text', data: { body: content } },
          ]),
        );
        expect(error).toBeInstanceOf(PageError);
        return (error as PageError).details.fields;
      };
      // A card that names no item is the body's fault as a whole.
      expect(await body(doc(card(MISSING)))).toEqual(['blocks.0.data.body']);
      // What the schema refuses is reported where it sits in the document.
      for (const content of [
        doc({ type: 'blockquote', content: [card(ids.alpha!)] }),
        doc({ type: 'bulletList', content: [{ type: 'listItem', content: [card(ids.alpha!)] }] }),
        doc({ type: 'catalogItem', attrs: { itemId: 'no-uuid' } }),
        doc(...Array.from({ length: 25 }, () => card(ids.alpha!))),
      ]) {
        const fields = (await body(content))!;
        expect(fields.length, JSON.stringify(content).slice(0, 80)).toBeGreaterThan(0);
        expect(fields.every((field) => field.startsWith('blocks.0.data.body'))).toBe(true);
      }
      // 24 cards are fine.
      await page('many-cards', [
        {
          type: 'rich-text',
          data: { body: doc(...Array.from({ length: 24 }, () => card(ids.alpha!))) },
        },
      ]);
    });

    it('shows cards in a post’s body and in an item’s description', async () => {
      await post('with-card', doc(paragraph('See:'), card(ids.beta!), card(ids.draft!)));
      const found = await get('/posts/with-card?locale=en', postSchema);
      expect(Object.keys(found.catalogItems)).toEqual([ids.beta]);
      expect(found.bodyHtml).toContain(`data-catalog-item="${ids.beta}"`);
      expect(found.bodyHtml).not.toContain(ids.draft!);

      await item('with-card', 'Kit', {}, { description: doc(card(ids.alpha!)) });
      const kit = await get('/catalog/products/items/with-card?locale=en', catalogItemSchema);
      expect(Object.keys(kit.catalogItems)).toEqual([ids.alpha]);
      expect(kit.descriptionHtml).toContain('Pump Alpha');

      const error = await failure(() =>
        savePost(ctx, ids.alpha!, 'en', postInput('x', doc(card(MISSING)), []), actor),
      );
      expect(error).toBeInstanceOf(PostError);
      const bad = await failure(async () => {
        const id = await createPost(ctx, { locale: 'en', title: 'bad', slug: 'bad-card' }, actor);
        await savePost(ctx, id, 'en', postInput('bad-card', doc(card(MISSING)), []), actor);
      });
      expect((bad as PostError).details.fields).toEqual(['body']);
    });
  });

  describe('related catalog items of a post', () => {
    it('gives the published ones in the editor’s order, for every language of the post', async () => {
      const id = await post('related', doc(paragraph('Text.')), [
        ids.beta!,
        ids.draft!,
        ids.alpha!,
      ]);
      expect((await getPost(db, id)).catalogItemIds).toEqual([ids.beta, ids.draft, ids.alpha]);
      const found = await get('/posts/related?locale=en', postSchema);
      expect(found.relatedItems.map((i) => i.name)).toEqual(['Pump Beta', 'Pump Alpha']);
      expect(found.relatedItems[0]!.specs.map((s) => s.key)).toEqual(['flow']);
      // A post without any has an empty list.
      expect((await get('/posts/with-card?locale=en', postSchema)).relatedItems).toEqual([]);
    });

    it('refuses an item that does not exist and more than twelve', async () => {
      const save = (catalogItemIds: string[]) =>
        failure(async () => {
          const slug = `rel-${Math.random()}`.replace('.', '');
          const id = await createPost(ctx, { locale: 'en', title: slug, slug }, actor);
          await savePost(ctx, id, 'en', postInput(slug, doc(), catalogItemIds), actor);
        });
      expect(((await save([MISSING])) as PostError).details.fields).toEqual(['catalogItemIds']);
      const thirteen = Array.from(
        { length: 13 },
        (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      );
      expect(((await save(thirteen)) as PostError).details.fields).toEqual(['catalogItemIds']);
    });

    it('takes shared fields without the list as no related items', async () => {
      const slug = 'old-client';
      const id = await post(slug, doc(), [ids.alpha!]);
      const input = postInput(slug, doc(), []);
      const older = { cover: null, categoryIds: [], tagIds: [], authorIds: [] };
      // Without the field the list becomes empty: the shared fields are sent as a whole.
      await savePost(ctx, id, 'en', { ...input, shared: older }, actor, {
        status: 'publish',
        confirmShared: 'all',
      });
      expect((await getPost(db, id)).catalogItemIds).toEqual([]);
    });
  });

  describe('previews', () => {
    const preview = (type: 'page' | 'post', id: string) =>
      get(
        `/preview/${createPreviewToken(secret, { type, id, locale: 'en' }).token}`,
        previewSchema,
      );

    it('show the catalog blocks and cards of a page’s working copy', async () => {
      const id = await page('preview-page', [{ type: 'hero', data: { title: 'Live' } }]);
      await page(
        'preview-page',
        [
          { type: 'catalog-list', data: { mode: 'manual', itemIds: [ids.beta!, ids.draft!] } },
          { type: 'rich-text', data: { body: doc(card(ids.alpha!)) } },
        ],
        { id, draft: true },
      );
      const shown = await preview('page', id);
      if (shown.type !== 'page') throw new Error('not a page');
      expect(shown.workingCopy).toBe(true);
      // Published items only, as on the live site: a preview shows the page, not other drafts.
      expect(shown.page.blocks[0]!.items!.map((i) => i.name)).toEqual(['Pump Beta']);
      expect(Object.keys(shown.page.catalogItems)).toEqual([ids.alpha]);
      expect(shown.page.blocks[1]!.html.body).toContain('Pump Alpha');
      // The live page has none of it.
      const live = await delivered('preview-page');
      expect(live.blocks.map((block) => block.type)).toEqual(['hero']);
      expect(live.catalogItems).toEqual({});
    });

    it('show the related items and cards of a post’s working copies', async () => {
      const id = await post('preview-post', doc(paragraph('Live.')), [ids.alpha!]);
      await savePost(
        ctx,
        id,
        'en',
        postInput('preview-post', doc(card(ids.valve!)), [ids.gamma!, ids.beta!]),
        actor,
      );
      const shown = await preview('post', id);
      if (shown.type !== 'post') throw new Error('not a post');
      expect(shown.post.relatedItems.map((i) => i.name)).toEqual(['Pump Gamma', 'Pump Beta']);
      expect(Object.keys(shown.post.catalogItems)).toEqual([ids.valve]);
      const live = await get('/posts/preview-post?locale=en', postSchema);
      expect(live.relatedItems.map((i) => i.name)).toEqual(['Pump Alpha']);
      expect(live.catalogItems).toEqual({});
    });
  });

  describe('what the catalog costs posts and menus', () => {
    const counted = async (path: string) => {
      const texts = await recordQueries(async () => {
        expect((await call(path)).status).toBe(200);
      });
      return texts.length;
    };

    it('reads a post with related items and cards with a fixed number of queries', async () => {
      await post('cost-none', doc(paragraph('Text.')));
      await post('cost-one', doc(card(ids.alpha!)), [ids.beta!]);
      await post('cost-many', doc(card(ids.alpha!), card(ids.valve!), card(ids.gamma!)), [
        ids.beta!,
        ids.alpha!,
        ids.gamma!,
        ids.valve!,
      ]);
      // The first request of a token also notes that it was used.
      await call('/posts/cost-none?locale=en');
      const none = await counted('/posts/cost-none?locale=en');
      const one = await counted('/posts/cost-one?locale=en');
      expect(await counted('/posts/cost-many?locale=en')).toBe(one);
      expect(one - none).toBe(POST_CATALOG_QUERIES);
    });

    it('reads the menus with a fixed number of queries, whatever they link to', async () => {
      await call('/site?locale=en');
      const plain = await counted('/site?locale=en');
      const created = [
        await createNavItem(db, 'footer', navInput('T', { catalogTypeId: ids.products! }), actor),
        await createNavItem(db, 'footer', navInput('C', { catalogCategoryId: ids.pumps! }), actor),
        await createNavItem(db, 'footer', navInput('I', { catalogItemId: ids.alpha! }), actor),
      ];
      const three = await counted('/site?locale=en');
      created.push(
        await createNavItem(
          db,
          'footer',
          navInput('C2', { catalogCategoryId: ids.valves! }),
          actor,
        ),
        await createNavItem(db, 'footer', navInput('I2', { catalogItemId: ids.beta! }), actor),
        await createNavItem(db, 'footer', navInput('I3', { catalogItemId: ids.gamma! }), actor),
      );
      expect(await counted('/site?locale=en')).toBe(three);
      expect(three - plain).toBe(MENU_CATALOG_QUERIES);
      for (const id of created) await deleteNavItem(db, id, actor);
    });
  });

  describe('menu items that point at the catalog', () => {
    it('carry the address of the language, and are left out where there is none', async () => {
      const created = [
        await createNavItem(
          db,
          'header',
          navInput('Products', { catalogTypeId: ids.products! }),
          actor,
        ),
        await createNavItem(
          db,
          'header',
          navInput('Pumps', { catalogCategoryId: ids.pumps! }),
          actor,
        ),
        await createNavItem(
          db,
          'header',
          navInput('Valves', { catalogCategoryId: ids.valves! }),
          actor,
        ),
        await createNavItem(db, 'header', navInput('Alpha', { catalogItemId: ids.alpha! }), actor),
        await createNavItem(db, 'header', navInput('Draft', { catalogItemId: ids.draft! }), actor),
        await createNavItem(db, 'header', navInput('Old', { catalogTypeId: ids.retired! }), actor),
      ];
      // Under an item that is left out: left out with it.
      created.push(
        await createNavItem(
          db,
          'header',
          { ...navInput('Under valves'), parentId: created[2]!, url: '/en/anything' },
          actor,
        ),
      );
      const menu = async (locale: string) =>
        (await get(`/site?locale=${locale}`, siteSchema)).navigation.header.map((entry) => [
          entry.label,
          entry.href,
          entry.target?.type,
          entry.children.map((child) => child.label),
        ]);
      expect(await menu('en')).toEqual([
        ['Products', '/en/products', 'catalogType', []],
        ['Pumps', '/en/products/pumps', 'catalogCategory', []],
        ['Valves', '/en/products/valves', 'catalogCategory', ['Under valves']],
        ['Alpha', '/en/products/pumps/alpha', 'catalogItem', []],
        // Not the draft, not the type that is off.
      ]);
      expect(await menu('zh-CN')).toEqual([
        ['Products', '/zh-cn/products', 'catalogType', []],
        ['Pumps', '/zh-cn/products/beng', 'catalogCategory', []],
      ]);
      for (const id of created.reverse()) await deleteNavItem(db, id, actor);
    });

    it('refuse a catalog record that does not exist, and two targets at once', async () => {
      for (const field of ['catalogTypeId', 'catalogCategoryId', 'catalogItemId']) {
        const error = await failure(() =>
          createNavItem(db, 'footer', navInput('Missing', { [field]: MISSING }), actor),
        );
        expect(error, field).toBeInstanceOf(InvalidInputError);
        expect((error as InvalidInputError).fields, field).toEqual([field]);
      }
      const both = await failure(() =>
        createNavItem(
          db,
          'footer',
          navInput('Both', { catalogTypeId: ids.products!, catalogItemId: ids.alpha! }),
          actor,
        ),
      );
      expect(both).toBeInstanceOf(InvalidInputError);
    });
  });

  describe('what is in use cannot be deleted', () => {
    const refusal = async (run: () => Promise<unknown>) => {
      const error = await failure(run);
      expect(error).toBeInstanceOf(CatalogError);
      const { code, details } = error as CatalogError;
      return { code, count: details.count, uses: details.uses };
    };

    it('names the places that use an item, and lets it go once they do not', async () => {
      const used = await item('used', 'Used Pump');
      const listPage = await page('uses-list', [
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [used] } },
      ]);
      const cardPage = await page(
        'uses-card',
        [{ type: 'rich-text', data: { body: doc(card(used)) } }],
        { draft: true },
      );
      const relating = await post('uses-related', doc(), [used]);
      const showing = await post('uses-body', doc(card(used)));
      const describing = await item('uses-desc', 'Describer', {}, { description: doc(card(used)) });
      const menu = await createNavItem(
        db,
        'footer',
        navInput('Used in menu', { catalogItemId: used }),
        actor,
      );
      // Another item that relates to it is no use: the relation goes with the item.
      const relatingItem = await item('uses-relation', 'Relater', { relatedIds: [used] });

      const uses = await catalogItemUses(db, used, 'en');
      expect(uses.map((use) => `${use.kind}:${use.where}:${use.title}`).sort()).toEqual([
        'item:en:Describer',
        'menu:footer:Used in menu',
        'page:en:uses-card',
        'page:en:uses-list',
        'post:en:uses-body',
        'post:en:uses-related',
      ]);
      const refused = await refusal(() => deleteItem(db, used, actor));
      expect(refused.code).toBe('referenced');
      expect(refused.count).toBe(6);
      expect(refused.uses).toHaveLength(6);

      // Taking it offline is not held back: it disappears from the frontend and comes back.
      await changeItemStatus(db, used, 'en', 'unpublish', actor);
      expect((await delivered('uses-list')).blocks[0]!.items).toEqual([]);
      expect((await get('/posts/uses-related?locale=en', postSchema)).relatedItems).toEqual([]);
      await changeItemStatus(db, used, 'en', 'publish', actor);
      expect((await delivered('uses-list')).blocks[0]!.items!.map((i) => i.name)).toEqual([
        'Used Pump',
      ]);

      // One use after the other goes; the deletion stays refused until the last one.
      await page('uses-list', [{ type: 'hero', data: { title: 'x' } }], { id: listPage });
      await page('uses-card', [], { id: cardPage, draft: true });
      await savePost(ctx, relating, 'en', postInput('uses-related', doc(), []), actor, {
        status: 'publish',
        confirmShared: 'all',
      });
      await savePost(ctx, showing, 'en', postInput('uses-body', doc(), []), actor, {
        status: 'publish',
      });
      await deleteItem(db, describing, actor);
      expect((await refusal(() => deleteItem(db, used, actor))).count).toBe(1);
      await deleteNavItem(db, menu, actor);
      await deleteItem(db, used, actor);
      // The relation of the other item went with it.
      expect((await getItem(db, relatingItem)).relatedIds).toEqual([]);
    });

    it('counts a use that is only in a working copy', async () => {
      const used = await item('copy-used', 'Copy Pump');
      const id = await page('copy-page', [{ type: 'hero', data: { title: 'Live' } }]);
      // The page is live, so this edit is its working copy.
      await page(
        'copy-page',
        [{ type: 'catalog-list', data: { mode: 'manual', itemIds: [used] } }],
        { id, draft: true },
      );
      expect((await getTranslation(db, id, 'en')).workingCopy).not.toBeNull();
      const relating = await post('copy-post', doc());
      await savePost(ctx, relating, 'en', postInput('copy-post', doc(), [used]), actor);
      expect((await catalogItemUses(db, used, 'en')).map((use) => use.kind).sort()).toEqual([
        'page',
        'post',
      ]);
      expect((await refusal(() => deleteItem(db, used, actor))).code).toBe('referenced');
    });

    it('holds a category that a catalog list or a menu uses, and a type that blocks or a menu name', async () => {
      const type = (
        await db
          .insert(schema.catalogTypes)
          .values({ key: 'tools', name: { en: 'Tools' }, sortOrder: 50 })
          .returning({ id: schema.catalogTypes.id })
      )[0]!.id;
      const category = await createCategory(
        db,
        { typeId: type, locale: 'en', name: 'Hand tools', slug: 'hand-tools' },
        actor,
      );
      const listing = await page('tools-list', [
        { type: 'catalog-list', data: { mode: 'category', categoryId: category } },
      ]);
      const categoryMenu = await createNavItem(
        db,
        'footer',
        navInput('Hand tools', { catalogCategoryId: category }),
        actor,
      );
      expect(
        (await catalogCategoryUses(db, category, 'en')).map((use) => `${use.kind}:${use.title}`),
      ).toEqual(['page:tools-list', 'menu:Hand tools']);
      expect(await refusal(() => deleteCategory(db, category, actor))).toMatchObject({
        code: 'referenced',
        count: 2,
      });
      await page('tools-list', [], { id: listing });
      await deleteNavItem(db, categoryMenu, actor);
      await deleteCategory(db, category, actor);

      const entry = await page('tools-entry', [
        { type: 'category-entry', data: { catalogType: 'tools' } },
        { type: 'hero', data: { title: 'Tools', selector: { catalogType: 'tools' } } },
      ]);
      const typeMenu = await createNavItem(
        db,
        'footer',
        navInput('Tools', { catalogTypeId: type }),
        actor,
      );
      expect(
        (await catalogTypeUses(db, { id: type, key: 'tools' }, 'en')).map(
          (use) => `${use.kind}:${use.title}`,
        ),
      ).toEqual(['page:tools-entry', 'menu:Tools']);
      expect(await refusal(() => deleteType(db, type, actor))).toMatchObject({
        code: 'referenced',
        count: 2,
      });
      await page('tools-entry', [], { id: entry });
      await deleteNavItem(db, typeMenu, actor);
      await deleteType(db, type, actor);
    });
  });

  describe('a catalog type that gets a new key', () => {
    it('takes the blocks that name it along: live, working copy and version snapshots', async () => {
      const type = (
        await db
          .insert(schema.catalogTypes)
          .values({ key: 'parts', name: { en: 'Parts' }, sortOrder: 60 })
          .returning({ id: schema.catalogTypes.id })
      )[0]!.id;
      await createCategory(db, { typeId: type, locale: 'en', name: 'Bolts', slug: 'bolts' }, actor);
      const blocks = [
        { type: 'category-entry', data: { catalogType: 'parts' } },
        { type: 'hero', data: { title: 'Parts', selector: { catalogType: 'parts' } } },
        { type: 'category-entry', data: { catalogType: 'products' } },
      ];
      const id = await page('parts-page', blocks);
      // A second publication makes a second snapshot; a further edit is the working copy.
      await page('parts-page', [...blocks, { type: 'hero', data: { title: 'More' } }], { id });
      await page('parts-page', blocks.slice(0, 2), { id, draft: true });

      const update = { name: { en: 'Parts' }, sortOrder: 60, enabled: true, key: 'spares' };
      const refused = await failure(() => updateType(db, type, update, actor));
      expect((refused as CatalogError).code).toBe('confirm_required');
      await updateType(db, type, update, actor, {
        confirmed: (refused as CatalogError).details.count!,
      });

      const keys = (list: { type: string; data: unknown }[]) =>
        list.map((block) => {
          const data = block.data as { catalogType?: string; selector?: { catalogType: string } };
          return data.catalogType ?? data.selector?.catalogType ?? null;
        });
      // The working copy the editor sees.
      expect(keys((await getTranslation(db, id, 'en')).blocks)).toEqual(['spares', 'spares']);
      // The live page.
      const live = await delivered('parts-page');
      expect(keys(live.blocks)).toEqual(['spares', 'spares', 'products', null]);
      expect(live.blocks[0]!.catalogType).toMatchObject({ key: 'spares', path: '/en/spares' });
      expect(live.blocks[1]!.selector!.type.key).toBe('spares');
      // The snapshots: a rollback to the first one saves, since its type still exists.
      const revisions = await pageRevisions(db, id, 'en');
      expect(revisions).toHaveLength(2);
      await rollbackTranslation(ctx, id, 'en', revisions.at(-1)!.id, actor, {
        offer: await offer(),
      });
      expect(keys((await getTranslation(db, id, 'en')).blocks)).toEqual([
        'spares',
        'spares',
        'products',
      ]);
      const [entry] = (await listAudit(db, { limit: 50 })).filter(
        (row) => row.action === 'catalog.type_key_change',
      );
      expect(entry!.details).toMatchObject({ blocks: 2 });
    });

    it('and a page that names it, published at the same moment, do not wait for each other', async () => {
      const [type] = await db
        .insert(schema.catalogTypes)
        .values({ key: 'race-a', name: { en: 'Race' }, sortOrder: 70 })
        .returning({ id: schema.catalogTypes.id });
      const blocks = [
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [ids.gamma!] } },
        { type: 'category-entry', data: { catalogType: 'race-a' } },
      ];
      const id = await page('race', blocks);
      await page('race', [...blocks, { type: 'hero', data: { title: 'More' } }], {
        id,
        draft: true,
      });
      const waiting = async (n: number) => {
        await expect
          .poll(async () => {
            const { rows } = await db.execute<{ n: number }>(
              sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            );
            return rows[0]!.n;
          })
          .toBe(n);
      };
      // Holding the item the page shows stops the publication between the two rows in question:
      // it has locked the working copy and has not asked for the type yet.
      let publishing: Promise<unknown>;
      let renaming: Promise<unknown>;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select id from catalog_items where id = ${ids.gamma!} for update`);
        publishing = publishPage(db, id, 'en', actor);
        publishing.catch(() => {});
        await waiting(1);
        renaming = updateType(
          db,
          type!.id,
          { key: 'race-b', name: { en: 'Race' }, sortOrder: 70, enabled: true },
          actor,
        );
        renaming.catch(() => {});
        await waiting(2);
      });
      await Promise.all([publishing!, renaming!]);
      const live = (await delivered('race')).blocks;
      expect(live).toHaveLength(3);
      expect((live[1]!.data as { catalogType: string }).catalogType).toBe('race-b');
      await page('race', [], { id });
      await deleteType(db, type!.id, actor);
    });
  });

  describe('webhook paths', () => {
    it('name the pages, posts and items that show a published item', async () => {
      const shown = await item('hooked', 'Hooked Pump', {}, { draft: true });
      await page('hook-list', [
        { type: 'catalog-list', data: { mode: 'category', categoryId: ids.valves! } },
      ]);
      await page('hook-card', [{ type: 'rich-text', data: { body: doc(card(shown)) } }]);
      await page('hook-other-card', [{ type: 'rich-text', data: { body: doc(card(ids.alpha!)) } }]);
      await page('hook-bar', [
        { type: 'hero', data: { title: 'x', selector: { catalogType: 'services' } } },
      ]);
      await page('hook-plain', [{ type: 'hero', data: { title: 'x' } }]);
      await page('hook-draft', [{ type: 'category-entry', data: { catalogType: 'products' } }], {
        draft: true,
      });
      await post('hook-related', doc(), [shown]);
      await post('hook-body', doc(card(shown)));
      await post('hook-unrelated', doc(), [ids.alpha!]);
      await item('hook-desc', 'Hook describer', {}, { description: doc(card(shown)) });

      await db.delete(schema.webhookDeliveries);
      await changeItemStatus(db, shown, 'en', 'publish', actor);
      const [published] = (await events('content.published')).filter(
        (event) => event.contentId === shown,
      );
      const paths = published!.paths;
      expect(paths).toEqual(
        expect.arrayContaining([
          '/en/products/pumps/hooked',
          '/en/products/pumps',
          '/en/products',
          // A catalog block of any kind: a list by category, a category entry (its counts)…
          '/en/hook-list',
          '/en/entry',
          // …a selector bar, a card of this item, posts that relate to it or show its card,
          // and an item whose description shows it.
          '/en/hook-bar',
          '/en/hook-card',
          '/en/products/pumps/hook-desc',
        ]),
      );
      const posts = paths.filter((path) => path.includes('hook-'));
      expect(posts.some((path) => path.endsWith('/hook-related'))).toBe(true);
      expect(posts.some((path) => path.endsWith('/hook-body'))).toBe(true);
      // Not: a card or a relation of another item, a page without the catalog, a draft page.
      expect(paths.some((path) => path.endsWith('/hook-other-card'))).toBe(false);
      expect(paths.some((path) => path.endsWith('/hook-unrelated'))).toBe(false);
      expect(paths).not.toContain('/en/hook-plain');
      expect(paths).not.toContain('/en/hook-draft');
    });

    it('add the pages and posts that show the catalog to `catalog.updated`', async () => {
      await db.delete(schema.webhookDeliveries);
      await createCategory(
        db,
        { typeId: ids.services!, locale: 'en', name: 'Checks', slug: 'checks' },
        actor,
      );
      const [updated] = await events('catalog.updated');
      expect(updated!.paths).toEqual(
        expect.arrayContaining(['/en/services', '/en/hook-list', '/en/hook-bar', '/en/hook-card']),
      );
      // Any card and any relation counts here: the dictionaries show on every card.
      expect(updated!.paths.some((path) => path.endsWith('/hook-other-card'))).toBe(true);
      expect(updated!.paths.some((path) => path.endsWith('/hook-unrelated'))).toBe(true);
      expect(updated!.paths).not.toContain('/en/hook-plain');
    });

    it('send `site.updated` when the address of an item that a menu links to changes', async () => {
      const linked = await item('menu-linked', 'Menu Pump');
      const menu = await createNavItem(
        db,
        'footer',
        navInput('Menu Pump', { catalogItemId: linked }),
        actor,
      );
      await db.delete(schema.webhookDeliveries);
      await changeItemStatus(db, linked, 'en', 'unpublish', actor);
      expect(await events('site.updated')).toHaveLength(1);
      // An item no menu links to changes no menu.
      await db.delete(schema.webhookDeliveries);
      await changeItemStatus(db, ids.gamma!, 'en', 'unpublish', actor);
      await changeItemStatus(db, ids.gamma!, 'en', 'publish', actor);
      expect(await events('site.updated')).toHaveLength(0);
      await deleteNavItem(db, menu, actor);
    });

    it('send `site.updated` when a category that a menu links to changes', async () => {
      const menu = await createNavItem(
        db,
        'footer',
        navInput('Spare parts', { catalogCategoryId: ids.spare! }),
        actor,
      );
      const rename = (id: string, slug: string) =>
        saveCategory(
          ctx,
          id,
          'en',
          {
            name: 'Renamed',
            slug,
            description: '',
            seo: {},
            cover: null,
            sortOrder: 9,
            showFilters: true,
          },
          actor,
        );
      await db.delete(schema.webhookDeliveries);
      await rename(ids.spare!, 'spare-parts');
      expect(await events('site.updated')).toHaveLength(1);
      expect(await events('catalog.updated')).toHaveLength(1);
      const site = await get('/site?locale=en', siteSchema);
      expect(site.navigation.footer.map((entry) => entry.href)).toEqual([
        '/en/products/spare-parts',
      ]);
      // The same category without a new address changes no menu either.
      await db.delete(schema.webhookDeliveries);
      await rename(ids.spare!, 'spare-parts');
      expect(await events('site.updated')).toHaveLength(0);
      // A category no menu links to changes no menu.
      await db.delete(schema.webhookDeliveries);
      await rename(ids.repairs!, 'repair-work');
      expect(await events('site.updated')).toHaveLength(0);
      expect(await events('catalog.updated')).toHaveLength(1);
      await deleteNavItem(db, menu, actor);
    });

    it('send `site.updated` when a menu leads to an item whose category gets a new slug', async () => {
      const categoryId = await createCategory(
        db,
        { typeId: ids.products!, locale: 'en', name: 'Kits', slug: 'kits' },
        actor,
      );
      const id = await item('kit', 'Kit', { categoryId });
      const menu = await createNavItem(db, 'footer', navInput('Kit', { catalogItemId: id }), actor);
      await db.delete(schema.webhookDeliveries);
      await saveCategory(ctx, categoryId, 'en', categoryFields('Kits', 'sets'), actor);
      expect(await events('site.updated')).toHaveLength(1);
      expect(
        (await get('/site?locale=en', siteSchema)).navigation.footer.map((entry) => entry.href),
      ).toEqual(['/en/products/sets/kit']);
      await deleteNavItem(db, menu, actor);
      await deleteItem(db, id, actor);
      await deleteCategory(db, categoryId, actor);
    });

    it('send `site.updated` when a type gets its first category in a language or loses the last', async () => {
      const typePath = async () =>
        (await get('/site?locale=zh-CN', siteSchema)).catalogTypes.find(
          (type) => type.key === 'services',
        )!.paths['zh-CN'] ?? null;
      const name = { name: '维修', slug: 'weixiu' };
      expect(await typePath()).toBeNull();
      await db.delete(schema.webhookDeliveries);
      await saveCategory(ctx, ids.repairs!, 'zh-CN', categoryFields(name.name, name.slug), actor);
      expect(await typePath()).toBe('/zh-cn/services');
      expect(await events('site.updated')).toHaveLength(1);
      // The second category in the language changes nothing of `/site`.
      const second = await createCategory(
        db,
        { typeId: ids.services!, locale: 'zh-CN', name: '培训', slug: 'peixun' },
        actor,
      );
      expect(await events('site.updated')).toHaveLength(1);
      await deleteCategory(db, second, actor);
      expect(await events('site.updated')).toHaveLength(1);
      await db.delete(schema.webhookDeliveries);
      await deleteCategoryTranslation(db, ids.repairs!, 'zh-CN', actor);
      expect(await typePath()).toBeNull();
      expect(await events('site.updated')).toHaveLength(1);
      // A whole category: the only one of its type.
      const third = await createCategory(
        db,
        { typeId: ids.services!, locale: 'zh-CN', name: '培训', slug: 'peixun-2' },
        actor,
      );
      await db.delete(schema.webhookDeliveries);
      await deleteCategory(db, third, actor);
      expect(await events('site.updated')).toHaveLength(1);
    });

    it('name the pages with catalog blocks when a category cover or a brand logo is replaced', async () => {
      const limits = { image: 20, document: 50, video: 200 };
      const png = (r: number) =>
        sharp({ create: { width: 32, height: 32, channels: 3, background: { r, g: 0, b: 0 } } })
          .png()
          .toBuffer();
      const upload = async (r: number) =>
        (await uploadMedia(ctx, { name: `${r}.png`, data: await png(r) }, null, limits, actor)).id;
      await page('covers', [{ type: 'category-entry', data: { catalogType: 'products' } }]);
      await page('logos', [
        { type: 'catalog-list', data: { mode: 'manual', itemIds: [ids.alpha!] } },
      ]);
      const cover = await upload(10);
      await saveCategory(
        ctx,
        ids.valves!,
        'en',
        { ...categoryFields('Valves', 'valves'), cover, sortOrder: 2 },
        actor,
      );
      await db.delete(schema.webhookDeliveries);
      await replaceMedia(ctx, cover, { name: 'new.png', data: await png(200) }, limits, actor);
      expect((await events('media.replaced'))[0]!.paths).toEqual(
        expect.arrayContaining(['/en/products', '/en/products/valves', '/en/covers']),
      );

      const logo = await upload(30);
      await createBrand(ctx, { key: 'acme', name: { en: 'Acme' }, logo, sortOrder: 0 }, actor);
      await setBrandsEnabled(db, true, actor);
      await db.delete(schema.webhookDeliveries);
      await replaceMedia(ctx, logo, { name: 'new.png', data: await png(220) }, limits, actor);
      expect((await events('media.replaced'))[0]!.paths).toEqual(
        expect.arrayContaining(['/en/products', '/en/products/pumps/alpha', '/en/logos']),
      );
    });
  });

  describe('blocks 7 and 8 of an instance from before they could be edited', () => {
    const available = async () => (await exportInstanceConfig(db)).blocks.available;
    const CATALOG_BLOCKS = ['category-entry', 'catalog-list'] as const;

    it('join the available blocks once, at the first start; a tick taken away stays away', async () => {
      // As the migration leaves an instance that had the catalog on: granted, never offered,
      // and without the two blocks.
      await setAvailableBlocks(
        db,
        registry,
        {
          blocks: BLOCK_KEYS.filter((key) => !CATALOG_BLOCKS.includes(key as never)),
          confirm: await catalogBlockUsage(),
        },
        actor,
      );
      await db
        .update(schema.instanceModules)
        .set({ blocksOfferedAt: null })
        .where(eq(schema.instanceModules.moduleId, 'catalog'));
      expect(await available()).not.toContain('catalog-list');

      await db.delete(schema.webhookDeliveries);
      expect(await offerArrivedBlocks(db, registry)).toEqual([
        { module: 'catalog', blocks: ['category-entry', 'catalog-list'] },
      ]);
      expect(await available()).toEqual(BLOCK_KEYS);
      expect(await events('site.updated')).toHaveLength(1);
      const [entry] = (await listAudit(db, { limit: 20 })).filter(
        (row) => row.action === 'site.module_blocks_offer',
      );
      expect(entry).toMatchObject({
        targetId: 'catalog',
        details: { blocksAdded: ['category-entry', 'catalog-list'] },
      });

      // Later starts do nothing, also after the admin unticks one of them.
      expect(await offerArrivedBlocks(db, registry)).toEqual([]);
      await setAvailableBlocks(
        db,
        registry,
        {
          blocks: BLOCK_KEYS.filter((key) => key !== 'catalog-list'),
          confirm: await catalogBlockUsage('catalog-list'),
        },
        actor,
      );
      expect(await offerArrivedBlocks(db, registry)).toEqual([]);
      expect(await available()).not.toContain('catalog-list');
      await setAvailableBlocks(db, registry, { blocks: BLOCK_KEYS }, actor);
    });

    it('leaves alone a module that is off and one that never had its editor grant', async () => {
      await db
        .update(schema.instanceModules)
        .set({ blocksOfferedAt: null, editorGrantedAt: null })
        .where(eq(schema.instanceModules.moduleId, 'regions'));
      await setAvailableBlocks(
        db,
        registry,
        { blocks: BLOCK_KEYS.filter((key) => key !== 'service-network') },
        actor,
      );
      // Regions: on, but its code "arrives" only now — that list stays the admin's.
      expect(await offerArrivedBlocks(db, registry)).toEqual([]);
      expect(await available()).not.toContain('service-network');
      await setAvailableBlocks(db, registry, { blocks: BLOCK_KEYS }, actor);
    });

    /** Page language versions that use the catalog blocks, as the confirmation counts them. */
    async function catalogBlockUsage(only?: string): Promise<number> {
      const error = await failure(() =>
        setAvailableBlocks(
          db,
          registry,
          {
            blocks: BLOCK_KEYS.filter((key) =>
              only ? key !== only : !CATALOG_BLOCKS.includes(key as never),
            ),
          },
          actor,
        ),
      );
      return (error as InvalidInputError & { details?: { count?: number } }).details?.count ?? 0;
    }
  });

  describe('while the catalog module is off', () => {
    it('gives the blocks, the cards and the related items nothing, and comes back with it', async () => {
      const menu = await createNavItem(
        db,
        'footer',
        navInput('Products', { catalogTypeId: ids.products! }),
        actor,
      );
      const footer = async () =>
        (await get('/site?locale=en', siteSchema)).navigation.footer.map((entry) => entry.label);
      expect(await footer()).toEqual(['Products']);
      const usage = await failure(() =>
        switchModule(db, registry, { id: 'catalog', enabled: false }, actor),
      );
      await switchModule(
        db,
        registry,
        {
          id: 'catalog',
          enabled: false,
          confirm: (usage as { details: { count: number } }).details.count,
        },
        actor,
      );
      // The catalog's blocks are not given out; the rest reads as before.
      expect((await delivered('entry')).blocks).toEqual([]);
      const story = await delivered('story');
      expect(story.catalogItems).toEqual({});
      expect(story.blocks[0]!.html.body).toBe('<p>Before.</p><p>After.</p>');
      expect((await delivered('hero')).blocks.map((b) => b.selector ?? null)).toEqual([
        null,
        null,
        null,
      ]);
      const related = await get('/posts/related?locale=en', postSchema);
      expect(related.relatedItems).toEqual([]);
      // The menu item is left out while its target has no address.
      expect(await footer()).toEqual([]);

      await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
      expect(await footer()).toEqual(['Products']);
      await deleteNavItem(db, menu, actor);
      expect(Object.keys((await delivered('story')).catalogItems)).toHaveLength(2);
      expect(
        (await get('/posts/related?locale=en', postSchema)).relatedItems.map((i) => i.name),
      ).toEqual(['Pump Beta', 'Pump Alpha']);
    });
  });
});

/** A page without any catalog block or card: the token, settings, modules, page, blocks, URLs. */
const PLAIN_PAGE_QUERIES = 10;
/** What one catalog list adds: its items, the three spec dictionaries, the items' spec values. */
const CARD_QUERIES = 5;
/**
 * What a selector bar, a category entry, two catalog lists and three cards add together: the
 * dictionaries (3) once; the bar's type, categories and options in use (3); the entry's type,
 * categories and item counts (3); items and spec values for each list (2 + 2) and for all the
 * cards (2).
 */
const FULL_PAGE_QUERIES = 15;
/**
 * What related items and cards add to a post, on top of the read of its related item IDs that
 * every post has: the cards' items, the three spec dictionaries and the items' spec values (5),
 * then the related items and their spec values (2).
 */
const POST_CATALOG_QUERIES = 7;
/**
 * What catalog links add to the menus of `/site`, however many there are: the types with the
 * languages of their categories, the categories' addresses, the items' addresses.
 */
const MENU_CATALOG_QUERIES = 3;
