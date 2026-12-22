// The catalog in the Delivery API (docs/spec/README.md chapter 17, "目录接口"; chapter 28:
// "目录接口按规格筛选、型号匹配"; docs/adr/0039): `/catalog/{type}/categories`, `/items` with the
// spec and brand filters, `/items/{slug}`, the preview of an item, and the catalog in `/site`,
// `/routes/resolve`, `/search`, the sitemap and llms.txt. Needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  catalogCategoryListSchema,
  catalogItemListSchema,
  catalogItemSchema,
  errorSchema,
  llmsSchema,
  previewSchema,
  resolutionSchema,
  searchResultsSchema,
  siteSchema,
  sitemapIndexSchema,
  sitemapSegmentSchema,
  termListSchema,
} from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase, recordQueries, recordStatements } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { and, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { emptySeo } from '../content/seo.ts';
import { activeModules, initializeInstance, instanceSettings } from '../instance.ts';
import { switchModule } from '../module-switches.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret, rotatePreviewSecret } from '../modules/api/frontend.ts';
import { createPreviewToken } from '../modules/api/preview.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import { setBrandsEnabled } from '../modules/catalog/brands.ts';
import { createCategory } from '../modules/catalog/categories.ts';
import {
  changeItemStatus,
  createItem,
  createItemTranslation,
  saveItem,
  type ItemShared,
} from '../modules/catalog/items.ts';
import { saveBusinessTypes, saveFormSettings } from '../modules/inquiries/definitions.ts';
import { uploadMedia, type MediaContext } from '../modules/media/library.ts';
import { searchQuery } from '../search/query.ts';
import { handleDeliveryRequest } from './http.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const SITE = 'https://www.example.com';
const KEY = Buffer.alloc(32, 7);

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe.skipIf(!baseUrl)('delivery catalog', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let token: string;
  let secret: string;
  /** Types, categories, specs, options, brands, media and items by key. */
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
    return { response, status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** A request that must answer 200 with a body that is exactly its contract. */
  async function get<S extends z.ZodType>(path: string, contract: S): Promise<z.output<S>> {
    const { status, body } = await call(path);
    expect(status, JSON.stringify(body)).toBe(200);
    const parsed = contract.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  async function errorOf(path: string) {
    const { status, body } = await call(path);
    const error = errorSchema.parse(body).error;
    return { status, code: error.code, parameter: error.details?.parameter };
  }

  const list = (query = '', type = 'products') =>
    get(`/catalog/${type}/items${query ? `?${query}` : ''}`, catalogItemListSchema);
  const names = async (query = '', type = 'products') =>
    (await list(query, type)).items.map((item) => item.name);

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

  /** An item published in English. */
  async function publish(
    key: string,
    name: string,
    fields: Partial<ItemShared>,
    content: { summary?: string; applications?: string[]; description?: string } = {},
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
        description: doc(content.description ?? `${name} in words.`),
        applications: content.applications ?? [],
        seo: content.summary ? { summary: content.summary } : {},
        shared: shared(fields),
      },
      actor,
      { status: 'publish' },
    );
    ids[key] = id;
    return id;
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-delivery-catalog-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    pool = createPool(await freshTestDatabase(baseUrl!, 'delivery_catalog'), 4);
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
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;
    secret = await rotatePreviewSecret(db, KEY, actor);

    const limits = { image: 20, document: 50, video: 200 };
    const image = (r: number) =>
      sharp({ create: { width: 640, height: 400, channels: 3, background: { r, g: 120, b: 90 } } })
        .png()
        .toBuffer();
    ids.image = (
      await uploadMedia(ctx, { name: 'a.png', data: await image(20) }, null, limits, actor)
    ).id;
    ids.second = (
      await uploadMedia(ctx, { name: 'b.png', data: await image(200) }, null, limits, actor)
    ).id;
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n',
    );
    ids.pdf = (await uploadMedia(ctx, { name: 'sheet.pdf', data: pdf }, null, limits, actor)).id;

    // The dictionaries have their own tests (dictionaries.test.ts); here the rows are enough.
    await db.delete(schema.catalogTypes);
    const types = await db
      .insert(schema.catalogTypes)
      .values([
        { key: 'products', name: { en: 'Products', 'zh-CN': '产品' }, sortOrder: 10 },
        { key: 'services', name: { en: 'Services' }, sortOrder: 20 },
        { key: 'retired', name: { en: 'Retired' }, sortOrder: 30 },
        { key: 'empty', name: { en: 'Empty' }, sortOrder: 40 },
      ])
      .returning({ id: schema.catalogTypes.id, key: schema.catalogTypes.key });
    for (const row of types) ids[row.key] = row.id;
    const category = (typeId: string, name: string, slug: string) =>
      createCategory(db, { typeId, locale: 'en', name, slug }, actor);
    ids.pumps = await category(ids.products!, 'Pumps', 'pumps');
    ids.valves = await category(ids.products!, 'Valves', 'valves');
    ids.repairs = await category(ids.services!, 'Repairs', 'repairs');
    ids.old = await category(ids.retired!, 'Old things', 'old-things');
    // Pumps exist in Chinese too; valves and repairs in English only.
    await db.insert(schema.categoriesTranslations).values({
      entityId: ids.pumps!,
      locale: 'zh-CN',
      name: '泵',
      slug: 'beng',
      description: '各种泵。',
      seo: emptySeo(),
    });
    await db
      .update(schema.categories)
      .set({ sortOrder: 1, cover: ids.second! })
      .where(eq(schema.categories.id, ids.pumps!));
    await db
      .update(schema.categories)
      .set({ sortOrder: 2 })
      .where(eq(schema.categories.id, ids.valves!));
    await db
      .update(schema.categoriesTranslations)
      .set({ description: 'Pumps of every size.' })
      .where(
        and(
          eq(schema.categoriesTranslations.entityId, ids.pumps!),
          eq(schema.categoriesTranslations.locale, 'en'),
        ),
      );

    const specs = await db
      .insert(schema.specDefinitions)
      .values([
        {
          key: 'flow',
          name: { en: 'Flow', 'zh-CN': '流量' },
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
        { key: 'note', name: { en: 'Note' }, type: 'text', sortOrder: 30 },
        // Filterable, but no item has a value: not among the filters.
        { key: 'weight', name: { en: 'Weight' }, type: 'number', filterable: true, sortOrder: 40 },
        // Has values, but is not filterable.
        { key: 'grade', name: { en: 'Grade' }, type: 'enum', sortOrder: 50 },
      ])
      .returning({ id: schema.specDefinitions.id, key: schema.specDefinitions.key });
    for (const row of specs) ids[row.key] = row.id;
    await db.insert(schema.specScopes).values([
      { specId: ids.flow!, catalogTypeId: ids.products! },
      { specId: ids.note!, catalogTypeId: ids.products! },
      { specId: ids.weight!, catalogTypeId: ids.products! },
      { specId: ids.material!, categoryId: ids.pumps! },
      { specId: ids.grade!, categoryId: ids.pumps! },
    ]);
    const options = await db
      .insert(schema.specOptions)
      .values([
        {
          specId: ids.material!,
          key: 'steel',
          label: { en: 'Steel', 'zh-CN': '钢' },
          sortOrder: 10,
        },
        { specId: ids.material!, key: 'brass', label: { en: 'Brass' }, sortOrder: 20 },
        { specId: ids.material!, key: 'unused', label: { en: 'Unused' }, sortOrder: 30 },
        { specId: ids.grade!, key: 'a', label: { en: 'Grade A' }, sortOrder: 10 },
      ])
      .returning({ id: schema.specOptions.id, key: schema.specOptions.key });
    for (const row of options) ids[row.key] = row.id;
    const brands = await db
      .insert(schema.brands)
      .values([
        { key: 'acme', name: { en: 'Acme' }, logo: ids.second!, sortOrder: 10 },
        { key: 'bolt', name: { en: 'Bolt' }, sortOrder: 20 },
        { key: 'nobody', name: { en: 'Nobody' }, sortOrder: 30 },
      ])
      .returning({ id: schema.brands.id, key: schema.brands.key });
    for (const row of brands) ids[row.key] = row.id;

    await publish('pump-beta', 'Pump Beta', {
      model: 'B 200/X',
      brandId: ids.bolt!,
      sortOrder: 2,
      specs: { [ids.flow!]: { num: 50 }, [ids.material!]: { options: [ids.brass!] } },
    });
    await publish(
      'pump-alpha',
      'Pump Alpha',
      {
        model: 'A-100',
        brandId: ids.acme!,
        sortOrder: 1,
        gallery: [ids.image!, ids.second!],
        downloads: [
          { mediaId: ids.pdf!, title: { en: 'Datasheet' } },
          { mediaId: ids.second!, title: { 'zh-CN': '图纸' } },
        ],
        relatedIds: [ids['pump-beta']!],
        specs: {
          [ids.flow!]: { num: 10 },
          [ids.material!]: { options: [ids.steel!] },
          [ids.note!]: { text: { en: 'Self-priming' } },
          [ids.grade!]: { options: [ids.a!] },
        },
      },
      {
        summary: 'A small pump for clean water.',
        applications: ['Irrigation', 'Fountains'],
        description: 'Alpha moves water quietly.',
      },
    );
    await publish('pump-gamma', 'Pump Gamma', {
      model: 'AX-1000',
      sortOrder: 3,
      specs: { [ids.flow!]: { num: 120 }, [ids.material!]: { options: [ids.steel!] } },
    });
    await publish('valve-delta', 'Valve Delta', {
      categoryId: ids.valves!,
      model: 'V-1',
      brandId: ids.acme!,
      specs: { [ids.flow!]: { num: 5 } },
    });
    await publish('repair', 'Pump repair', { categoryId: ids.repairs! });
    // An item of a type that was switched off later, and a draft.
    await publish('old-pump', 'Old pump', { categoryId: ids.old! });
    await db
      .update(schema.catalogTypes)
      .set({ enabled: false })
      .where(eq(schema.catalogTypes.id, ids.retired!));
    ids.draft = await createItem(
      ctx,
      { locale: 'en', name: 'Draft pump', slug: 'draft-pump', categoryId: ids.pumps! },
      actor,
    );
    // Alpha is live in Chinese too.
    await createItemTranslation(
      ctx,
      ids['pump-alpha']!,
      { locale: 'zh-CN', name: '阿尔法泵', slug: 'a-beng' },
      actor,
    );
    await changeItemStatus(db, ids['pump-alpha']!, 'zh-CN', 'publish', actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('GET /catalog/{type}/categories', () => {
    it('gives the type and its categories of a language in the editors’ order', async () => {
      const body = await get('/catalog/products/categories', catalogCategoryListSchema);
      expect(body.locale).toBe('en');
      expect(body.type).toMatchObject({
        id: ids.products,
        key: 'products',
        name: 'Products',
        path: '/en/products',
        seo: { title: 'Products', canonical: `${SITE}/en/products` },
      });
      expect(body.type.seo!.hreflang.map((a) => a.hreflang).sort()).toEqual([
        'en',
        'x-default',
        'zh-CN',
      ]);
      expect(body.categories).toMatchObject([
        {
          id: ids.pumps,
          slug: 'pumps',
          name: 'Pumps',
          description: 'Pumps of every size.',
          showFilters: true,
          // Alpha, Beta and Gamma; the draft does not count.
          itemCount: 3,
          path: '/en/products/pumps',
          cover: { id: ids.second },
          seo: { title: 'Pumps', canonical: `${SITE}/en/products/pumps` },
        },
        { id: ids.valves, slug: 'valves', itemCount: 1, path: '/en/products/valves', cover: null },
      ]);
      expect(body.categories[0]!.seo.jsonLd).toMatchObject({
        '@type': 'CollectionPage',
        name: 'Pumps',
        description: 'Pumps of every size.',
        url: `${SITE}/en/products/pumps`,
        isPartOf: { '@type': 'WebSite' },
      });
    });

    it('gives only what has a version in the language, with names of the dictionary', async () => {
      const body = await get(
        '/catalog/products/categories?locale=zh-CN',
        catalogCategoryListSchema,
      );
      expect(body.type).toMatchObject({ name: '产品', path: '/zh-cn/products' });
      expect(body.categories).toMatchObject([
        { id: ids.pumps, slug: 'beng', name: '泵', itemCount: 1, path: '/zh-cn/products/beng' },
      ]);
      // A type without a category in the language has no page there, and no SEO data.
      const services = await get(
        '/catalog/services/categories?locale=zh-CN',
        catalogCategoryListSchema,
      );
      expect(services).toMatchObject({
        type: { key: 'services', name: 'Services', path: null, seo: null },
        categories: [],
      });
    });

    it('gives one category by its slug', async () => {
      const one = await get('/catalog/products/categories?slug=valves', catalogCategoryListSchema);
      expect(one.categories.map((c) => c.slug)).toEqual(['valves']);
      expect(one.type.path).toBe('/en/products');
      const none = await get('/catalog/products/categories?slug=nope', catalogCategoryListSchema);
      expect(none.categories).toEqual([]);
      expect(none.type.path).toBe('/en/products');
    });

    it('answers 404 for a type that is unknown or switched off', async () => {
      for (const type of ['retired', 'nope', 'Products', 'a%20b']) {
        for (const rest of ['categories', 'items', 'items/old-pump']) {
          expect(await errorOf(`/catalog/${type}/${rest}`), `${type}/${rest}`).toMatchObject({
            status: 404,
            code: 'not_found',
          });
        }
      }
      expect(await errorOf('/catalog/products/categories?locale=fr')).toMatchObject({
        status: 400,
        code: 'invalid_locale',
      });
    });
  });

  describe('GET /catalog/{type}/items', () => {
    it('lists the published items of a type as cards, in the editors’ order', async () => {
      const body = await list();
      expect(body).toMatchObject({
        page: 1,
        pageSize: 20,
        total: 4,
        type: { key: 'products', name: 'Products', path: '/en/products' },
        category: null,
      });
      // Sort order first (Delta has 0), then the name.
      expect(body.items.map((item) => item.name)).toEqual([
        'Valve Delta',
        'Pump Alpha',
        'Pump Beta',
        'Pump Gamma',
      ]);
      expect(body.items[1]).toMatchObject({
        id: ids['pump-alpha'],
        locale: 'en',
        slug: 'pump-alpha',
        path: '/en/products/pumps/pump-alpha',
        model: 'A-100',
        summary: 'A small pump for clean water.',
        image: { id: ids.image },
        category: { id: ids.pumps, slug: 'pumps', name: 'Pumps', path: '/en/products/pumps' },
        brand: { key: 'acme', name: 'Acme', logo: { id: ids.second } },
        // Cards carry the specs marked for cards only.
        specs: [
          { key: 'flow', name: 'Flow', unit: 'l/min', type: 'number', number: 10, options: [] },
        ],
      });
      expect(body.items[3]).toMatchObject({ brand: null, image: null, summary: '' });
      expect(body.items[1]!.publishedAt).toBeTruthy();
    });

    it('lists the items of a category, and nothing of one that is not there', async () => {
      const pumps = await list('category=pumps');
      expect(pumps.items.map((item) => item.name)).toEqual([
        'Pump Alpha',
        'Pump Beta',
        'Pump Gamma',
      ]);
      expect(pumps.category).toEqual({
        id: ids.pumps,
        slug: 'pumps',
        name: 'Pumps',
        path: '/en/products/pumps',
      });
      expect(await list('category=nope')).toMatchObject({
        items: [],
        total: 0,
        category: null,
        filters: { brands: [], specs: [] },
      });
      // A category of another type is not one of this type.
      expect((await list('category=repairs')).total).toBe(0);
      expect(await names('', 'services')).toEqual(['Pump repair']);
    });

    it('lists a language: only items published in it whose category is in it', async () => {
      const body = await list('locale=zh-CN');
      expect(body.items).toMatchObject([
        {
          name: '阿尔法泵',
          slug: 'a-beng',
          path: '/zh-cn/products/beng/a-beng',
          category: { name: '泵', path: '/zh-cn/products/beng' },
          // Dictionary names fall back to the primary language; the unit has no language.
          brand: { name: 'Acme' },
          specs: [{ key: 'flow', name: '流量', number: 10 }],
        },
      ]);
      expect(body.type).toMatchObject({ name: '产品', path: '/zh-cn/products' });
      expect(body.filters.specs.map((s) => [s.key, s.name])).toEqual([
        ['flow', '流量'],
        ['material', 'Material'],
      ]);
      expect(body.filters.specs[1]!.options).toEqual([{ key: 'steel', label: '钢' }]);
    });

    it('filters by brand', async () => {
      expect(await names('brand=acme')).toEqual(['Valve Delta', 'Pump Alpha']);
      expect(await names('brand=bolt')).toEqual(['Pump Beta']);
      expect(await names('brand=acme,bolt')).toEqual(['Valve Delta', 'Pump Alpha', 'Pump Beta']);
      expect(await names('brand=acme&brand=bolt')).toEqual([
        'Valve Delta',
        'Pump Alpha',
        'Pump Beta',
      ]);
      expect(await names('brand=nobody')).toEqual([]);
      expect(await names('brand=acme&category=pumps')).toEqual(['Pump Alpha']);
      // An empty field of a filter form is no filter.
      expect((await list('brand=')).total).toBe(4);
      expect(await errorOf('/catalog/products/items?brand=Not%20a%20key')).toEqual({
        status: 400,
        code: 'invalid_query',
        parameter: 'brand',
      });
    });

    it('filters by the options of an enum spec', async () => {
      expect(await names('spec.material=steel')).toEqual(['Pump Alpha', 'Pump Gamma']);
      expect(await names('spec.material=brass')).toEqual(['Pump Beta']);
      // Any of the options of one spec.
      expect(await names('spec.material=steel,brass')).toEqual([
        'Pump Alpha',
        'Pump Beta',
        'Pump Gamma',
      ]);
      expect(await names('spec.material=brass&spec.material=steel')).toEqual([
        'Pump Alpha',
        'Pump Beta',
        'Pump Gamma',
      ]);
      expect(await names('spec.material=unused')).toEqual([]);
      expect((await list('spec.material=')).total).toBe(4);
    });

    it('filters by the range of a number spec', async () => {
      expect(await names('spec.flow.min=10')).toEqual(['Pump Alpha', 'Pump Beta', 'Pump Gamma']);
      expect(await names('spec.flow.max=10')).toEqual(['Valve Delta', 'Pump Alpha']);
      expect(await names('spec.flow.min=10&spec.flow.max=50')).toEqual(['Pump Alpha', 'Pump Beta']);
      expect(await names('spec.flow.min=10.5&spec.flow.max=49.9')).toEqual([]);
      expect((await list('spec.flow.min=&spec.flow.max=')).total).toBe(4);
    });

    it('combines the filters: every one of them must match', async () => {
      expect(await names('spec.material=steel&spec.flow.min=50')).toEqual(['Pump Gamma']);
      expect(await names('spec.material=steel&brand=acme&spec.flow.max=50')).toEqual([
        'Pump Alpha',
      ]);
      expect(await names('spec.material=brass&brand=acme')).toEqual([]);
      const body = await list('spec.material=steel&spec.flow.min=50&category=pumps');
      expect(body.total).toBe(1);
      // What the list can be filtered by does not shrink with the filters chosen.
      expect(body.filters.specs.find((s) => s.key === 'material')!.options).toHaveLength(2);
    });

    it('refuses filters that name no filterable spec, and values that are not numbers', async () => {
      for (const parameter of [
        'spec.nope',
        // Not filterable, a text, and the wrong form for the type of the spec.
        'spec.grade',
        'spec.note',
        'spec.flow',
        'spec.material.min',
        'spec.',
        'spec.flow.avg',
      ]) {
        expect(await errorOf(`/catalog/products/items?${parameter}=1`), parameter).toEqual({
          status: 400,
          code: 'invalid_query',
          parameter,
        });
      }
      for (const value of ['ten', '1e3', '1,5', '--1', 'NaN']) {
        expect(await errorOf(`/catalog/products/items?spec.flow.min=${value}`), value).toEqual({
          status: 400,
          code: 'invalid_query',
          parameter: 'spec.flow.min',
        });
      }
      expect(await errorOf('/catalog/products/items?spec.material=Not%20a%20key')).toMatchObject({
        status: 400,
        parameter: 'spec.material',
      });
    });

    it('says what the list can be filtered by: brands and specs in use, without counts', async () => {
      const { filters } = await list();
      expect(filters.brands).toMatchObject([
        { key: 'acme', name: 'Acme' },
        { key: 'bolt', name: 'Bolt' },
      ]);
      expect(filters.specs).toEqual([
        {
          key: 'flow',
          name: 'Flow',
          unit: 'l/min',
          type: 'number',
          options: [],
          min: 5,
          max: 120,
        },
        {
          key: 'material',
          name: 'Material',
          unit: '',
          type: 'enum',
          // In the order of the dictionary; the option no item has is left out.
          options: [
            { key: 'steel', label: 'Steel' },
            { key: 'brass', label: 'Brass' },
          ],
          min: null,
          max: null,
        },
      ]);
      // Of a category: what its items have.
      const valves = (await list('category=valves')).filters;
      expect(valves.brands.map((b) => b.key)).toEqual(['acme']);
      expect(valves.specs).toMatchObject([{ key: 'flow', min: 5, max: 5 }]);
      const pumps = (await list('category=pumps')).filters;
      expect(pumps.specs).toMatchObject([{ key: 'flow', min: 10, max: 120 }, { key: 'material' }]);
    });

    it('leaves out the values of a spec that no longer applies to the item', async () => {
      const scope = and(
        eq(schema.specScopes.specId, ids.material!),
        eq(schema.specScopes.categoryId, ids.pumps!),
      );
      await db.delete(schema.specScopes).where(scope);
      try {
        // The values stay stored but are hidden (docs/adr/0038): not on the item, not a filter
        // option, and no item is found by them.
        expect((await list()).filters.specs.map((s) => s.key)).toEqual(['flow']);
        expect(await names('spec.material=steel')).toEqual([]);
        const item = await get('/catalog/products/items/pump-alpha', catalogItemSchema);
        expect(item.specs.map((s) => s.key)).toEqual(['flow', 'note', 'grade']);
      } finally {
        await db
          .insert(schema.specScopes)
          .values({ specId: ids.material!, categoryId: ids.pumps! });
      }
      expect(await names('spec.material=steel')).toEqual(['Pump Alpha', 'Pump Gamma']);
    });

    it('says which business type an inquiry about an item starts with', async () => {
      const { catalogItems: i, catalogTypes: t } = schema;
      const type = { key: 'parts', name: { en: 'Parts' }, enabled: true };
      const given = async () =>
        (await get('/catalog/products/items/pump-alpha', catalogItemSchema)).defaultBusinessType;
      const item = (defaultBusinessType: string | null) =>
        db.update(i).set({ defaultBusinessType }).where(eq(i.id, ids['pump-alpha']!));
      const byType = (defaultBusinessType: string | null) =>
        db.update(t).set({ defaultBusinessType }).where(eq(t.id, ids.products!));
      expect(await given()).toBeNull();
      await saveBusinessTypes(db, [type, { ...type, key: 'service' }], actor);
      try {
        await byType('parts');
        expect(await given()).toBe('parts');
        await item('service');
        expect(await given()).toBe('service');
        await saveBusinessTypes(db, [type, { ...type, key: 'service', enabled: false }], actor);
        expect(await given()).toBe('parts');
        await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
        expect(await given()).toBeNull();
        await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
        // The form does not ask for the business type at all.
        const { builtIn, rateLimit } = (await instanceSettings(db)).inquiries;
        const off = { ...builtIn, businessType: { ...builtIn.businessType, enabled: false } };
        await saveFormSettings(db, { builtIn: off, rateLimit }, actor);
        expect(await given()).toBeNull();
        await saveFormSettings(db, { builtIn, rateLimit }, actor);
        expect(await given()).toBe('parts');
      } finally {
        await item(null);
        await byType(null);
        await saveBusinessTypes(db, [], actor);
      }
    });

    it('has no brands while the brand dictionary is off', async () => {
      await setBrandsEnabled(db, false, actor);
      try {
        const body = await list();
        expect(body.filters.brands).toEqual([]);
        expect(body.items.map((item) => item.brand)).toEqual([null, null, null, null]);
        expect(await errorOf('/catalog/products/items?brand=acme')).toEqual({
          status: 400,
          code: 'invalid_query',
          parameter: 'brand',
        });
        expect(
          (await get('/catalog/products/items/pump-alpha', catalogItemSchema)).brand,
        ).toBeNull();
      } finally {
        await setBrandsEnabled(db, true, actor);
      }
      expect((await list()).filters.brands).toHaveLength(2);
    });

    it('sorts by the editors’ order, by publication or by name, and pages', async () => {
      expect(await names('sort=name')).toEqual([
        'Pump Alpha',
        'Pump Beta',
        'Pump Gamma',
        'Valve Delta',
      ]);
      expect(await names('sort=order')).toEqual(await names());
      // Published in the order Beta, Alpha, Gamma, Delta.
      expect(await names('sort=newest')).toEqual([
        'Valve Delta',
        'Pump Gamma',
        'Pump Alpha',
        'Pump Beta',
      ]);
      expect(await errorOf('/catalog/products/items?sort=price')).toEqual({
        status: 400,
        code: 'invalid_query',
        parameter: 'sort',
      });
      const second = await list('sort=name&pageSize=3&page=2');
      expect(second).toMatchObject({ page: 2, pageSize: 3, total: 4 });
      expect(second.items.map((item) => item.name)).toEqual(['Valve Delta']);
      expect((await list('page=9')).items).toEqual([]);
      expect(await errorOf('/catalog/products/items?pageSize=101')).toMatchObject({ status: 400 });
    });
  });

  describe('q of the list (model matching)', () => {
    it('finds a model without regard to case, spaces and punctuation', async () => {
      expect(await names('q=A-100')).toContain('Pump Alpha');
      expect((await names('q=a100'))[0]).toBe('Pump Alpha');
      expect((await names('q=a%20100'))[0]).toBe('Pump Alpha');
      expect((await names('q=B200X'))[0]).toBe('Pump Beta');
      expect((await names('q=b-200%2Fx'))[0]).toBe('Pump Beta');
      // Full-width characters are folded like everywhere in the search.
      expect((await names(`q=${encodeURIComponent('ＡＸ１０００')}`))[0]).toBe('Pump Gamma');
    });

    it('finds a model that contains the query, the closest match first', async () => {
      // `ax1000` contains `x100`; `a100` does not.
      expect(await names('q=X100')).toEqual(['Pump Gamma']);
      expect((await names('q=200'))[0]).toBe('Pump Beta');
      // Both contain or resemble `a10`; the one it is closest to comes first.
      const found = await names('q=a10');
      expect(found[0]).toBe('Pump Alpha');
    });

    it('allows small typing errors (similarity from 0.3) and finds nothing far off', async () => {
      // `a101` is not contained in `a100`, but similar (0.43).
      expect(await names('q=A-101')).toContain('Pump Alpha');
      expect(await names('q=b20x')).toEqual(['Pump Beta']);
      expect(await names('q=zz-999')).toEqual([]);
      // Only punctuation: no model key, and no word to look for.
      expect(await names(`q=${encodeURIComponent('--')}`)).toEqual([]);
    });

    it('finds by the words of the name too, and combines with the filters', async () => {
      expect(await names('q=gamma')).toEqual(['Pump Gamma']);
      expect(await names('q=Pump&sort=name')).toEqual(['Pump Alpha', 'Pump Beta', 'Pump Gamma']);
      expect(await names('q=pump&spec.material=brass')).toEqual(['Pump Beta']);
      expect(await names('q=a100&category=valves')).toEqual([]);
      // Drafts are not found.
      expect(await names('q=draft')).toEqual([]);
      expect(await errorOf(`/catalog/products/items?q=${'x'.repeat(201)}`)).toMatchObject({
        status: 400,
        code: 'query_too_long',
      });
    });

    it('keeps the model without case, spaces and punctuation, with a trigram index', async () => {
      const result = await db.execute<{ indexdef: string }>(
        `select indexdef from pg_indexes where indexname = 'catalog_items_model_key_idx'`,
      );
      expect(result.rows[0]?.indexdef).toMatch(/USING gin \(model_key gin_trgm_ops\)/);
      const key = await db.execute<{ key: string }>(
        `select model_key as key from catalog_items where model = 'B 200/X'`,
      );
      expect(key.rows[0]?.key).toBe('b200x');
    });

    describe('in a large catalog', () => {
      const COUNT = 6000;

      beforeAll(async () => {
        // A type of its own, so the other tests see nothing of it.
        const [bulk] = await db
          .insert(schema.catalogTypes)
          .values({ key: 'bulk', name: { en: 'Bulk' }, sortOrder: 90 })
          .returning({ id: schema.catalogTypes.id });
        ids.bulk = bulk!.id;
        const categoryId = await createCategory(
          db,
          { typeId: ids.bulk, locale: 'en', name: 'All', slug: 'all' },
          actor,
        );
        await db.execute(sql`
          insert into catalog_items (catalog_type_id, category_id, model, sort_order)
          select ${ids.bulk}::uuid, ${categoryId}::uuid,
                 case when n % 7 = 0 then '' else chr(65 + n % 26) || chr(65 + n / 26 % 26) || '-' || n || '/' || n % 13 end, n
          from generate_series(1, ${COUNT}::int) n`);
        await db.execute(sql`
          insert into catalog_items_translations
            (entity_id, locale, name, slug, description, seo, status, published_at)
          select id, 'en', 'Part ' || (array['red', 'green', 'blue'])[1 + sort_order % 3] || ' ' || sort_order,
                 'part-' || sort_order, '{"type":"doc","content":[]}'::jsonb, ${JSON.stringify(emptySeo())}::jsonb,
                 'published', now()
          from catalog_items where catalog_type_id = ${ids.bulk}::uuid`);
        // As autovacuum does: statistics, and the new index entries out of the pending list, which
        // the planner would count as pages to read in full.
        await db.execute(sql`vacuum analyze catalog_items`);
        await db.execute(sql`vacuum analyze catalog_items_translations`);
      });

      afterAll(async () => {
        await db
          .delete(schema.catalogItems)
          .where(eq(schema.catalogItems.catalogTypeId, ids.bulk!));
        await db.delete(schema.categories).where(eq(schema.categories.catalogTypeId, ids.bulk!));
        await db.delete(schema.catalogTypes).where(eq(schema.catalogTypes.id, ids.bulk!));
      });

      it('finds exactly the items whose model or name matches', async () => {
        for (const q of [
          'a-26',
          'AB',
          '100',
          'zz',
          'ny-1391/0',
          'c-12/1x',
          'red',
          'part 1234',
          '%',
          '_',
          '7',
          'b b',
        ]) {
          const found = new Set<string>();
          for (let page = 1; ; page++) {
            const body = await list(`q=${encodeURIComponent(q)}&pageSize=100&page=${page}`, 'bulk');
            for (const item of body.items) found.add(item.slug);
            if (page * 100 >= body.total) {
              expect(found.size, q).toBe(body.total);
              break;
            }
          }
          // The same conditions as one `or` over every item, as the list had them before.
          const words = await searchQuery(db, 'en', q.split(' '));
          const { rows } = await db.execute<{ slug: string }>(sql`
            select t.slug from catalog_items_translations t join catalog_items i on i.id = t.entity_id
            where i.catalog_type_id = ${ids.bulk!}::uuid and t.locale = 'en' and (
              (bluepax_model_key(${q}) <> '' and strpos(i.model_key, bluepax_model_key(${q})) > 0)
              or similarity(i.model_key, bluepax_model_key(${q})) >= 0.3
              or (${words.query} <> '' and t.search_vector @@ ${words.query || 'none'}::tsquery))`);
          expect([...found].sort(), q).toEqual(rows.map((row) => row.slug).sort());
        }
        expect((await list('q=red', 'bulk')).total).toBeGreaterThan(1000);
        expect((await list('q=ny-1391', 'bulk')).items.length).toBeGreaterThan(0);
      });

      it('reads them through the indexes of the model key and of the name', async () => {
        const statements = await recordStatements(() => call('/catalog/bulk/items?q=ny-1391'));
        const matching = statements.filter((s) => s.text.includes('bluepax_model_key('));
        // The number of matches, and the page of them.
        expect(matching).toHaveLength(2);
        for (const { text, values } of matching) {
          const { rows } = await pool.query<{ 'QUERY PLAN': string }>(`explain ${text}`, values);
          const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
          expect(plan).toContain('catalog_items_model_key_idx');
          expect(plan).toContain('catalog_items_translations_search_idx');
          expect(plan).not.toMatch(/Seq Scan on (catalog_items|catalog_items_translations)\b/);
        }
      });
    });
  });

  describe('values that cannot match', () => {
    it('answer 400 in the query and 404 in the path to U+0000, at every endpoint', async () => {
      for (const path of [
        '/catalog/products/items?q=a%00b',
        '/catalog/products/items?category=%00',
        '/catalog/products/items?spec.material=%00',
        '/catalog/products/categories?slug=a%00',
        '/search?q=%00',
        '/search?q=pump%00',
        '/posts?category=%00',
        '/posts?tag=%00',
        '/posts?author=%00',
        '/tags?slug=%00',
        '/post-categories?slug=%00',
        '/site?locale=e%00n',
      ]) {
        expect(await errorOf(path), path).toEqual({
          status: 400,
          code: 'invalid_query',
          parameter: /[?]([^=]+)/.exec(path)![1],
        });
      }
      for (const path of [
        '/catalog/products/items/%00',
        '/catalog/%00/items',
        '/catalog/%00/categories',
        '/pages/about%00',
        '/posts/%00',
        '/authors/%00',
        '/preview/%00',
      ]) {
        expect(await errorOf(path), path).toMatchObject({ status: 404 });
      }
      // A frontend path no content has.
      expect(await get('/routes/resolve?path=/en/a%00', resolutionSchema)).toEqual({ status: 404 });
      expect(await get('/routes/resolve?path=/en/a%2500', resolutionSchema)).toEqual({
        status: 404,
      });
    });

    it('find nothing with a slug that is too long, instead of everything', async () => {
      const long = 'x'.repeat(201);
      expect(await list(`category=${long}`)).toMatchObject({ items: [], total: 0, category: null });
      expect(
        (await get(`/catalog/products/categories?slug=${long}`, catalogCategoryListSchema))
          .categories,
      ).toEqual([]);
      for (const path of ['/post-categories', '/tags']) {
        expect((await get(`${path}?slug=${long}`, termListSchema)).items).toEqual([]);
      }
      expect(await errorOf(`/catalog/products/items/${long}`)).toMatchObject({ status: 404 });
      // An empty value is still no filter.
      expect((await list('category=')).total).toBe(4);
    });
  });

  describe('GET /catalog/{type}/items/{slug}', () => {
    it('gives everything of an item in one answer', async () => {
      const item = await get('/catalog/products/items/pump-alpha', catalogItemSchema);
      expect(item).toMatchObject({
        id: ids['pump-alpha'],
        locale: 'en',
        slug: 'pump-alpha',
        path: '/en/products/pumps/pump-alpha',
        name: 'Pump Alpha',
        model: 'A-100',
        summary: 'A small pump for clean water.',
        type: { key: 'products', name: 'Products', path: '/en/products' },
        category: { slug: 'pumps', path: '/en/products/pumps' },
        brand: { key: 'acme' },
        applications: ['Irrigation', 'Fountains'],
        descriptionHtml: '<p>Alpha moves water quietly.</p>',
        image: { id: ids.image },
      });
      // Every spec that applies, in the order of the dictionary, whether on cards or not.
      expect(item.specs).toEqual([
        {
          key: 'flow',
          name: 'Flow',
          unit: 'l/min',
          type: 'number',
          onCard: true,
          number: 10,
          text: null,
          options: [],
        },
        {
          key: 'material',
          name: 'Material',
          unit: '',
          type: 'enum',
          onCard: false,
          number: null,
          text: null,
          options: [{ key: 'steel', label: 'Steel' }],
        },
        {
          key: 'note',
          name: 'Note',
          unit: '',
          type: 'text',
          onCard: false,
          number: null,
          text: 'Self-priming',
          options: [],
        },
        {
          key: 'grade',
          name: 'Grade',
          unit: '',
          type: 'enum',
          onCard: false,
          number: null,
          text: null,
          options: [{ key: 'a', label: 'Grade A' }],
        },
      ]);
      expect(item.gallery.map((m) => m.id)).toEqual([ids.image, ids.second]);
      // A download without a title in the language has the title of the primary language,
      // or none.
      expect(item.downloads.map((d) => [d.title, d.file.id])).toEqual([
        ['Datasheet', ids.pdf],
        ['', ids.second],
      ]);
      expect(item.related).toMatchObject([
        { id: ids['pump-beta'], name: 'Pump Beta', path: '/en/products/pumps/pump-beta' },
      ]);
    });

    it('carries the SEO data: canonical, hreflang and the product as JSON-LD', async () => {
      const { seo } = await get('/catalog/products/items/pump-alpha', catalogItemSchema);
      expect(seo).toMatchObject({
        title: 'Pump Alpha',
        description: 'A small pump for clean water.',
        canonical: `${SITE}/en/products/pumps/pump-alpha`,
        robots: 'index, follow',
      });
      expect(seo.hreflang).toEqual(
        expect.arrayContaining([
          { hreflang: 'en', href: `${SITE}/en/products/pumps/pump-alpha` },
          { hreflang: 'zh-CN', href: `${SITE}/zh-cn/products/beng/a-beng` },
          { hreflang: 'x-default', href: `${SITE}/en/products/pumps/pump-alpha` },
        ]),
      );
      const page = seo.jsonLd as Record<string, unknown>;
      expect(page).toMatchObject({ '@type': 'ItemPage', name: 'Pump Alpha' });
      expect(page.mainEntity).toMatchObject({
        '@type': 'Product',
        name: 'Pump Alpha',
        sku: 'A-100',
        mpn: 'A-100',
        brand: { '@type': 'Brand', name: 'Acme' },
        category: 'Pumps',
        additionalProperty: expect.arrayContaining([
          { '@type': 'PropertyValue', name: 'Flow', value: 10, unitText: 'l/min' },
          { '@type': 'PropertyValue', name: 'Material', value: 'Steel' },
        ]),
      });
      // No price, no offer (chapter 17: the catalog shows no prices).
      expect(JSON.stringify(page)).not.toMatch(/offers|price/i);
      expect(page.breadcrumb).toMatchObject({
        '@type': 'BreadcrumbList',
        itemListElement: [
          { position: 1, item: `${SITE}/en` },
          { position: 2, name: 'Products', item: `${SITE}/en/products` },
          { position: 3, name: 'Pumps', item: `${SITE}/en/products/pumps` },
          { position: 4, name: 'Pump Alpha' },
        ],
      });
    });

    it('gives a language its own content, with what the dictionaries have of it', async () => {
      const item = await get('/catalog/products/items/a-beng?locale=zh-CN', catalogItemSchema);
      expect(item).toMatchObject({
        name: '阿尔法泵',
        path: '/zh-cn/products/beng/a-beng',
        type: { name: '产品', path: '/zh-cn/products' },
        category: { name: '泵' },
        // Beta is not published in Chinese.
        related: [],
      });
      // The text spec has no Chinese value and is left out; names fall back.
      expect(item.specs.map((s) => [s.key, s.name])).toEqual([
        ['flow', '流量'],
        ['material', 'Material'],
        ['grade', 'Grade'],
      ]);
      expect(item.specs[1]!.options).toEqual([{ key: 'steel', label: '钢' }]);
      expect(item.downloads.map((d) => d.title)).toEqual(['Datasheet', '图纸']);
    });

    it('answers 404 for what is not published at that address', async () => {
      for (const path of [
        '/catalog/products/items/draft-pump',
        '/catalog/products/items/nope',
        // An item of another type, and one of a language it is not published in.
        '/catalog/services/items/pump-alpha',
        '/catalog/products/items/pump-beta?locale=zh-CN',
        '/catalog/products/items/pump-alpha?locale=zh-CN',
      ]) {
        expect(await errorOf(path), path).toMatchObject({ status: 404, code: 'not_found' });
      }
    });

    it('revalidates: an ETag, and 304 when nothing changed', async () => {
      for (const path of [
        '/catalog/products/categories',
        '/catalog/products/items?spec.flow.min=10',
        '/catalog/products/items/pump-alpha',
      ]) {
        const first = await call(path);
        const etag = first.response.headers.get('etag')!;
        expect(etag, path).toMatch(/^"[\w-]+"$/);
        expect(first.response.headers.get('cache-control')).toBe('private, no-cache');
        expect(first.response.headers.get('last-modified')).toBeTruthy();
        const again = await handleDeliveryRequest(
          new Request(`${CMS}/api/delivery/v1${path}`, {
            headers: { authorization: `Bearer ${token}`, 'if-none-match': etag },
          }),
          {
            db,
            storage,
            registry,
            origin: CMS,
            clientIp: '203.0.113.9',
            previewSecret: async () => null,
          },
        );
        expect(again.status, path).toBe(304);
      }
    });
  });

  describe('queries of a request', () => {
    const counted = async (path: string) => {
      const queries = await recordQueries(async () => {
        expect((await call(path)).status).toBe(200);
      });
      return queries.length;
    };

    it('reads the list with a fixed number of queries, whatever the number of items', async () => {
      // Sorted by name, a page of one is Alpha (with an image and a brand) like the page of all.
      const one = await counted('/catalog/products/items?sort=name&pageSize=1');
      const all = await counted('/catalog/products/items?sort=name&pageSize=100');
      expect(all).toBe(one);
      expect(all).toBe(LIST_QUERIES);
      // The filters are part of the same queries; a category is looked up once, and so are
      // the words of `q`.
      expect(
        await counted('/catalog/products/items?spec.material=steel&spec.flow.min=1&brand=acme'),
      ).toBe(LIST_QUERIES);
      expect(await counted('/catalog/products/items?category=pumps')).toBe(LIST_QUERIES);
      expect(await counted('/catalog/products/items?q=a100')).toBe(LIST_QUERIES + 1);
    });

    it('reads the categories and an item with a fixed number of queries', async () => {
      expect(await counted('/catalog/products/categories')).toBe(CATEGORIES_QUERIES);
      expect(await counted('/catalog/products/items/pump-alpha')).toBe(ITEM_QUERIES);
    });
  });

  describe('previews', () => {
    const preview = async (id: string, locale = 'en') =>
      get(
        `/preview/${createPreviewToken(secret, { type: 'catalogItem', id, locale }).token}`,
        previewSchema,
      );

    it('shows a draft, with noindex', async () => {
      const shown = await preview(ids.draft!);
      expect(shown).toMatchObject({
        type: 'catalogItem',
        status: 'draft',
        workingCopy: false,
        item: {
          name: 'Draft pump',
          path: '/en/products/pumps/draft-pump',
          seo: { robots: 'noindex, nofollow' },
        },
      });
    });

    it('shows the working copies of a live item; the published one stays as it is', async () => {
      const id = await publish('pump-omega', 'Pump Omega', { model: 'O-1', sortOrder: 9 });
      await saveItem(
        ctx,
        id,
        'en',
        {
          name: 'Pump Omega II',
          slug: 'pump-omega-2',
          description: doc('Changed words.'),
          applications: ['Mining'],
          seo: {},
          shared: shared({
            categoryId: ids.valves!,
            model: 'O-2',
            sortOrder: 9,
            gallery: [ids.second!],
            specs: { [ids.flow!]: { num: 77 } },
          }),
        },
        actor,
      );
      const shown = await preview(id);
      expect(shown).toMatchObject({
        type: 'catalogItem',
        status: 'published',
        workingCopy: true,
        item: {
          name: 'Pump Omega II',
          slug: 'pump-omega-2',
          model: 'O-2',
          // At the address it will have: below the category the working copy puts it in.
          path: '/en/products/valves/pump-omega-2',
          category: { slug: 'valves' },
          applications: ['Mining'],
          descriptionHtml: '<p>Changed words.</p>',
          image: { id: ids.second },
          specs: [{ key: 'flow', number: 77 }],
        },
      });
      const live = await get('/catalog/products/items/pump-omega', catalogItemSchema);
      expect(live).toMatchObject({
        name: 'Pump Omega',
        model: 'O-1',
        path: '/en/products/pumps/pump-omega',
        specs: [],
      });
      expect(await errorOf('/catalog/products/items/pump-omega-2')).toMatchObject({ status: 404 });
      // Out of the way of the other tests.
      await changeItemStatus(db, id, 'en', 'unpublish', actor);
    });

    it('answers 404 for a language the item or its category has no version in', async () => {
      const token = (id: string, locale: string) =>
        createPreviewToken(secret, { type: 'catalogItem', id, locale }).token;
      expect(await errorOf(`/preview/${token(ids['pump-beta']!, 'zh-CN')}`)).toMatchObject({
        status: 404,
      });
      expect(await errorOf(`/preview/${token(ids.pumps!, 'en')}`)).toMatchObject({ status: 404 });
    });
  });

  describe('the catalog in the other endpoints', () => {
    it('lists the enabled types in /site, with the address of their page', async () => {
      const site = await get('/site', siteSchema);
      expect(site.catalogTypes).toEqual([
        {
          id: ids.products,
          key: 'products',
          name: 'Products',
          paths: { en: '/en/products', 'zh-CN': '/zh-cn/products' },
        },
        { id: ids.services, key: 'services', name: 'Services', paths: { en: '/en/services' } },
        // No category yet: no page.
        { id: ids.empty, key: 'empty', name: 'Empty', paths: {} },
      ]);
      expect(site.frontend.routes).toMatchObject({
        catalogType: '/{locale}/{type}',
        catalogCategory: '/{locale}/{type}/{category}',
        catalogItem: '/{locale}/{type}/{category}/{slug}',
      });
      expect((await get('/site?locale=zh-CN', siteSchema)).catalogTypes[0]!.name).toBe('产品');
    });

    it('resolves the addresses of types, categories and items', async () => {
      const resolve = (path: string) =>
        get(`/routes/resolve?path=${encodeURIComponent(path)}`, resolutionSchema);
      expect(await resolve('/en/products')).toMatchObject({
        status: 200,
        type: 'catalogType',
        id: ids.products,
        slug: 'products',
        catalogType: 'products',
        alternates: { en: '/en/products', 'zh-CN': '/zh-cn/products' },
      });
      expect(await resolve('/zh-cn/products/beng')).toMatchObject({
        status: 200,
        type: 'catalogCategory',
        id: ids.pumps,
        locale: 'zh-CN',
        slug: 'beng',
        catalogType: 'products',
        category: 'beng',
        alternates: { en: '/en/products/pumps', 'zh-CN': '/zh-cn/products/beng' },
      });
      expect(await resolve('/en/products/pumps/pump-alpha')).toMatchObject({
        status: 200,
        type: 'catalogItem',
        id: ids['pump-alpha'],
        slug: 'pump-alpha',
        catalogType: 'products',
        category: 'pumps',
      });
      for (const path of [
        '/en/retired',
        '/en/retired/old-things',
        '/en/retired/old-things/old-pump',
        '/en/empty',
        '/zh-cn/services',
        '/en/products/pumps/draft-pump',
        // An item below a category that is not its own.
        '/en/products/valves/pump-alpha',
        '/en/services/pumps/pump-alpha',
      ]) {
        expect(await resolve(path), path).toMatchObject({ status: 404 });
      }
    });

    it('finds categories and items in the site search, not by their model', async () => {
      const search = (query: string) => get(`/search?${query}`, searchResultsSchema);
      const found = await search('q=alpha');
      expect(found.items).toMatchObject([
        {
          type: 'catalogItem',
          id: ids['pump-alpha'],
          title: 'Pump Alpha',
          path: '/en/products/pumps/pump-alpha',
          excerpt: 'A small pump for clean water.',
          model: 'A-100',
          cover: { id: ids.image },
        },
      ]);
      expect(found.items[0]!.publishedAt).toBeTruthy();
      const categories = await search('q=pumps&type=catalogCategory');
      expect(categories.items).toMatchObject([
        {
          type: 'catalogCategory',
          id: ids.pumps,
          title: 'Pumps',
          path: '/en/products/pumps',
          excerpt: 'Pumps of every size.',
          model: null,
          cover: null,
        },
      ]);
      // The body of the description and the applications are searched.
      expect((await search('q=quietly')).items.map((i) => i.title)).toEqual(['Pump Alpha']);
      expect((await search('q=irrigation')).items.map((i) => i.title)).toEqual(['Pump Alpha']);
      // Not the model, no drafts, nothing of a type that is off.
      expect((await search('q=AX-1000')).total).toBe(0);
      expect((await search('q=draft')).total).toBe(0);
      expect((await search('q=old')).total).toBe(0);
      expect((await search(`q=${encodeURIComponent('阿尔法')}&locale=zh-CN`)).items).toMatchObject([
        { type: 'catalogItem', path: '/zh-cn/products/beng/a-beng' },
      ]);
    });

    it('lists types, categories and items in the sitemap', async () => {
      const index = await get('/seo/sitemap', sitemapIndexSchema);
      const counts = Object.fromEntries(index.segments.map((s) => [s.type, s.count]));
      expect(counts).toMatchObject({ catalogType: 3, catalogCategory: 4, catalogItem: 6 });
      const types = await get('/seo/sitemap/catalogType', sitemapSegmentSchema);
      expect(types.entries.map((e) => e.loc)).toEqual([
        `${SITE}/en/products`,
        `${SITE}/en/services`,
        `${SITE}/zh-cn/products`,
      ]);
      expect(types.entries[0]!.alternates).toEqual([
        { hreflang: 'en', href: `${SITE}/en/products` },
        { hreflang: 'zh-CN', href: `${SITE}/zh-cn/products` },
        { hreflang: 'x-default', href: `${SITE}/en/products` },
      ]);
      const categories = await get('/seo/sitemap/catalogCategory', sitemapSegmentSchema);
      expect(categories.entries.map((e) => e.loc)).toEqual([
        `${SITE}/en/products/pumps`,
        `${SITE}/en/products/valves`,
        `${SITE}/en/services/repairs`,
        `${SITE}/zh-cn/products/beng`,
      ]);
      const items = await get('/seo/sitemap/catalogItem', sitemapSegmentSchema);
      expect(items.entries.map((e) => e.loc)).toEqual([
        `${SITE}/en/products/pumps/pump-alpha`,
        `${SITE}/en/products/pumps/pump-beta`,
        `${SITE}/en/products/pumps/pump-gamma`,
        `${SITE}/en/products/valves/valve-delta`,
        `${SITE}/en/services/repairs/repair`,
        `${SITE}/zh-cn/products/beng/a-beng`,
      ]);
      expect(items.entries[0]!.lastModified).toBeTruthy();
    });

    it('leaves noindex items out of the sitemap, llms.txt and the search', async () => {
      const t = schema.catalogItemsTranslations;
      const gamma = and(eq(t.entityId, ids['pump-gamma']!), eq(t.locale, 'en'));
      await db
        .update(t)
        .set({ seo: { ...emptySeo(), robots: { index: false, follow: true } } })
        .where(gamma);
      try {
        const items = await get('/seo/sitemap/catalogItem', sitemapSegmentSchema);
        expect(items.entries.map((e) => e.loc)).not.toContain(
          `${SITE}/en/products/pumps/pump-gamma`,
        );
        expect((await get('/seo/llms', llmsSchema)).text).not.toContain('pump-gamma');
        expect((await get('/search?q=gamma', searchResultsSchema)).total).toBe(0);
        // The list and the item itself are still there.
        expect(await names('q=gamma')).toEqual(['Pump Gamma']);
      } finally {
        await db.update(t).set({ seo: emptySeo() }).where(gamma);
      }
    });

    it('lists types, categories and the latest items in llms.txt', async () => {
      const llms = await get('/seo/llms', llmsSchema);
      const en = llms.sections.find((s) => s.locale === 'en')!;
      // Every type in its order, followed by its categories in theirs.
      expect(en.catalog.map((link) => link.url)).toEqual([
        `${SITE}/en/products`,
        `${SITE}/en/products/pumps`,
        `${SITE}/en/products/valves`,
        `${SITE}/en/services`,
        `${SITE}/en/services/repairs`,
      ]);
      expect(en.catalog[1]).toEqual({
        title: 'Pumps',
        url: `${SITE}/en/products/pumps`,
        description: 'Pumps of every size.',
      });
      expect(en.catalogItems).toHaveLength(5);
      expect(en.catalogItems).toContainEqual({
        title: 'Pump Alpha',
        url: `${SITE}/en/products/pumps/pump-alpha`,
        description: 'A small pump for clean water.',
      });
      expect(llms.text).toContain(
        '### Catalog\n\n- [Products](https://www.example.com/en/products)',
      );
      expect(llms.text).toContain(
        '### Catalog items\n\n- [Pump repair](https://www.example.com/en/services/repairs/repair)',
      );
      const zh = llms.sections.find((s) => s.locale === 'zh-CN')!;
      expect(zh.catalog.map((link) => link.title)).toEqual(['产品', '泵']);
      expect(zh.catalogItems.map((link) => link.title)).toEqual(['阿尔法泵']);
    });
  });

  describe('while the module is off', () => {
    beforeAll(async () => {
      await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
    });

    afterAll(async () => {
      await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
    });

    it('answers 404 for its endpoints and its previews', async () => {
      for (const path of [
        '/catalog/products/categories',
        '/catalog/products/items',
        '/catalog/products/items/pump-alpha',
        `/preview/${createPreviewToken(secret, { type: 'catalogItem', id: ids['pump-alpha']!, locale: 'en' }).token}`,
      ]) {
        expect(await errorOf(path), path).toMatchObject({ status: 404, code: 'not_found' });
      }
    });

    it('gives out nothing of the catalog anywhere else', async () => {
      const site = await get('/site', siteSchema);
      expect(site.catalogTypes).toEqual([]);
      expect(site.modules).not.toContain('catalog');
      for (const path of ['/en/products', '/en/products/pumps', '/en/products/pumps/pump-alpha']) {
        expect(
          await get(`/routes/resolve?path=${encodeURIComponent(path)}`, resolutionSchema),
          path,
        ).toMatchObject({ status: 404 });
      }
      expect((await get('/search?q=alpha', searchResultsSchema)).total).toBe(0);
      expect((await get('/search?q=alpha&type=catalogItem', searchResultsSchema)).total).toBe(0);
      const index = await get('/seo/sitemap', sitemapIndexSchema);
      expect(index.segments.filter((s) => s.type.startsWith('catalog'))).toEqual([]);
      expect((await get('/seo/sitemap/catalogItem', sitemapSegmentSchema)).entries).toEqual([]);
      const llms = await get('/seo/llms', llmsSchema);
      expect(llms.sections.flatMap((s) => [...s.catalog, ...s.catalogItems])).toEqual([]);
      expect(llms.text).not.toContain('Catalog');
    });
  });
});

// The queries a request of each endpoint sends, the four of every Delivery request included
// (token, settings, active modules twice); see docs/adr/0039. The list: type, three of the spec
// dictionary, the type's page, count, rows, spec values, the brand switch, the brands of the
// scope, the spec values in use, media and their variants. A change that needs more must say why.
const LIST_QUERIES = 18;
const CATEGORIES_QUERIES = 14;
const ITEM_QUERIES = 23;
