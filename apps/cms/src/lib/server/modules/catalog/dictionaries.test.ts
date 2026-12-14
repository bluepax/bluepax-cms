import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import {
  CATALOG_BRANDS_MAX,
  CATALOG_SPEC_OPTIONS_MAX,
  CATALOG_SPECS_MAX,
  CATALOG_TYPES_MAX,
  configFromPreset,
} from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { eq, like } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { emptySeo } from '../../content/seo.ts';
import { initializeInstance } from '../../instance.ts';
import { describeUsages } from '../../media-usages.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { uploadMedia, usagesOf, type MediaContext } from '../media/library.ts';
import { saveLanguages } from '../site/settings.ts';
import {
  brandsEnabled,
  brandUses,
  createBrand,
  deleteBrand,
  getBrand,
  listBrands,
  setBrandsEnabled,
  updateBrand,
} from './brands.ts';
import { CatalogError } from './errors.ts';
import {
  addOption,
  createSpec,
  deleteOption,
  deleteSpec,
  getSpec,
  listSpecs,
  scopeChoices,
  updateOption,
  updateSpec,
  type SpecInput,
} from './specs.ts';
import { createType, deleteType, getType, listTypes, updateType } from './types.ts';

// Chapter 4, catalog types, "规格定义" and the brand dictionary (docs/adr/0037): what admins can
// store, what is refused, and what keeps a definition from being deleted. Integration test:
// needs a PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const LIMITS = { image: 20, document: 50, video: 200 };

describe.skipIf(!baseUrl)('catalog definitions', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let media: MediaContext;
  let root: string;
  let actor: { id: string; ip: string };
  const ids: Record<string, string> = {};

  async function refused(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CatalogError);
    const { code, details } = error as CatalogError;
    return { code, ...details };
  }

  const audits = async (action: string) =>
    (await listAudit(db, { limit: 200 })).filter((entry) => entry.action === action);

  const spec = (input: Partial<SpecInput>): SpecInput => ({
    key: 'spec',
    type: 'text',
    name: { en: 'Spec' },
    unit: '',
    multiple: false,
    filterable: false,
    onCard: false,
    sortOrder: 0,
    scopeTypes: [],
    scopeCategories: [],
    ...input,
  });

  /** A category with its name, written directly: categories belong to another part. */
  async function category(typeId: string, name: string): Promise<string> {
    const [row] = await db
      .insert(schema.categories)
      .values({ catalogTypeId: typeId })
      .returning({ id: schema.categories.id });
    await db
      .insert(schema.categoriesTranslations)
      .values({ entityId: row!.id, locale: 'en', slug: name.toLowerCase(), name, seo: emptySeo() });
    return row!.id;
  }

  async function item(typeId: string, categoryId: string, brandId: string | null = null) {
    const [row] = await db
      .insert(schema.catalogItems)
      .values({ catalogTypeId: typeId, categoryId, brandId })
      .returning({ id: schema.catalogItems.id });
    return row!.id;
  }

  /** The working copy of an item's shared fields, as the item editor stores it. */
  async function sharedCopy(itemId: string, content: Record<string, unknown>): Promise<string> {
    const [row] = await db
      .insert(schema.drafts)
      .values({ entityType: 'catalog_item', entityId: itemId, locale: '', content })
      .returning({ id: schema.drafts.id });
    return row!.id;
  }

  const dropCopy = (id: string) => db.delete(schema.drafts).where(eq(schema.drafts.id, id));

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-catalog-definitions-'));
    pool = createPool(await freshTestDatabase(baseUrl!, 'definitions'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    media = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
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
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('catalog types', () => {
    const type = { key: 'products', name: { en: 'Products' }, sortOrder: 0, enabled: true };

    it('refuses bad keys, a missing primary name and unknown ids', async () => {
      for (const key of ['', 'Products', '1st', 'pro ducts', 'a'.repeat(41), 'under_score']) {
        expect(await refused(createType(db, { ...type, key }, actor))).toEqual({
          code: 'invalid',
          fields: ['key'],
        });
      }
      expect(await refused(createType(db, { ...type, name: { 'zh-CN': '产品' } }, actor))).toEqual({
        code: 'invalid',
        fields: ['name.en'],
      });
      expect(
        await refused(createType(db, { ...type, name: { en: 'x'.repeat(201) } }, actor)),
      ).toEqual({ code: 'invalid', fields: ['name.en'] });
      expect(await refused(createType(db, { ...type, sortOrder: 1.5 }, actor))).toEqual({
        code: 'invalid',
        fields: ['sortOrder'],
      });
      expect(await refused(updateType(db, 'nope', type, actor))).toEqual({ code: 'not_found' });
      expect(await refused(deleteType(db, crypto.randomUUID(), actor))).toEqual({
        code: 'not_found',
      });
      expect(await getType(db, 'nope')).toBeNull();
      expect(await listTypes(db)).toEqual([]);
    });

    it('creates types with a unique key and lists them in order with their counts', async () => {
      ids.products = await createType(
        db,
        { ...type, name: { en: ' Products ', 'zh-CN': '产品', fr: '' }, sortOrder: 2 },
        actor,
      );
      ids.services = await createType(
        db,
        { key: 'services', name: { en: 'Services' }, sortOrder: 1, enabled: false },
        actor,
      );
      expect(await refused(createType(db, type, actor))).toEqual({
        code: 'key_taken',
        fields: ['key'],
      });
      ids.hardware = await category(ids.products, 'Hardware');
      ids.software = await category(ids.products, 'Software');
      ids.bolt = await item(ids.products, ids.hardware);
      expect(await listTypes(db)).toMatchObject([
        { id: ids.services, key: 'services', enabled: false, categories: 0, items: 0 },
        {
          id: ids.products,
          key: 'products',
          name: { en: 'Products', 'zh-CN': '产品' },
          enabled: true,
          defaultBusinessType: null,
          categories: 2,
          items: 1,
        },
      ]);
      expect(await audits('catalog.type_create')).toHaveLength(2);
    });

    it('updates names, order and the switch, and keeps the key and removed languages', async () => {
      await saveLanguages(
        db,
        { content: [{ code: 'en' }, { code: 'de' }], primary: 'en', admin: 'en' },
        actor,
      );
      await updateType(
        db,
        ids.products!,
        { name: { en: 'Goods', de: 'Waren' }, sortOrder: 0, enabled: false },
        actor,
      );
      expect(await getType(db, ids.products!)).toMatchObject({
        key: 'products',
        name: { en: 'Goods', de: 'Waren', 'zh-CN': '产品' },
        sortOrder: 0,
        enabled: false,
      });
      await saveLanguages(
        db,
        { content: [{ code: 'en' }, { code: 'zh-CN' }], primary: 'en', admin: 'en' },
        actor,
      );
      // The form of an update has no key; one that is sent anyway changes nothing.
      await updateType(
        db,
        ids.products!,
        { key: 'other', name: { en: 'Products' }, sortOrder: 2, enabled: true } as never,
        actor,
      );
      expect(await getType(db, ids.products!)).toMatchObject({
        key: 'products',
        name: { en: 'Products', de: 'Waren' },
        enabled: true,
      });
      expect(
        await refused(
          updateType(db, ids.products!, { name: {}, sortOrder: 0, enabled: true }, actor),
        ),
      ).toEqual({ code: 'invalid', fields: ['name.en'] });
      expect(await audits('catalog.type_update')).toHaveLength(2);
    });

    it('keeps a type that has categories and deletes an empty one', async () => {
      expect(await refused(deleteType(db, ids.products!, actor))).toEqual({
        code: 'has_categories',
        count: 2,
      });
      await deleteType(db, ids.services!, actor);
      expect(await getType(db, ids.services!)).toBeNull();
      expect(await audits('catalog.type_delete')).toMatchObject([
        { targetId: ids.services, details: { key: 'services' } },
      ]);
    });

    it('stops at the limit', async () => {
      const [existing] = await listTypes(db).then((rows) => [rows.length]);
      await db.insert(schema.catalogTypes).values(
        Array.from({ length: CATALOG_TYPES_MAX - existing! }, (_, i) => ({
          key: `filler-${i}`,
          name: { en: `Filler ${i}` },
        })),
      );
      expect(await refused(createType(db, { ...type, key: 'one-more' }, actor))).toEqual({
        code: 'too_many',
      });
      await db.delete(schema.catalogTypes).where(like(schema.catalogTypes.key, 'filler-%'));
    });
  });

  describe('brands', () => {
    const brand = { key: 'acme', name: { en: 'Acme' }, logo: null, sortOrder: 0 };

    it('is switched on until someone switches it off', async () => {
      expect(await brandsEnabled(db)).toBe(true);
      await setBrandsEnabled(db, true, actor);
      expect(await audits('catalog.brands_switch')).toHaveLength(0);
      await setBrandsEnabled(db, false, actor);
      expect(await brandsEnabled(db)).toBe(false);
      await setBrandsEnabled(db, true, actor);
      expect(await brandsEnabled(db)).toBe(true);
      expect((await audits('catalog.brands_switch')).map((entry) => entry.details)).toEqual([
        { enabled: true },
        { enabled: false },
      ]);
    });

    it('refuses bad keys, a missing primary name and a logo that is no image', async () => {
      expect(await refused(createBrand(media, { ...brand, key: 'Acme' }, actor))).toEqual({
        code: 'invalid',
        fields: ['key'],
      });
      expect(await refused(createBrand(media, { ...brand, name: {} }, actor))).toEqual({
        code: 'invalid',
        fields: ['name.en'],
      });
      expect(await refused(createBrand(media, { ...brand, logo: 'nope' }, actor))).toEqual({
        code: 'invalid',
        fields: ['logo'],
      });
      expect(
        await refused(createBrand(media, { ...brand, logo: crypto.randomUUID() }, actor)),
      ).toEqual({ code: 'media', fields: ['logo'], reason: 'not_found' });
      const document = await uploadMedia(
        media,
        {
          name: 'terms.pdf',
          data: Buffer.from(
            '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n',
          ),
        },
        null,
        LIMITS,
        actor,
      );
      expect(await refused(createBrand(media, { ...brand, logo: document.id }, actor))).toEqual({
        code: 'media',
        fields: ['logo'],
        reason: 'not_image',
      });
      expect(await listBrands(db)).toEqual([]);
    });

    it('stores brands with their logo and registers where the logo is used', async () => {
      ids.logo = (
        await uploadMedia(
          media,
          {
            name: 'acme.png',
            data: await sharp({
              create: { width: 64, height: 64, channels: 3, background: '#224466' },
            })
              .png()
              .toBuffer(),
          },
          null,
          LIMITS,
          actor,
        )
      ).id;
      ids.acme = await createBrand(media, { ...brand, logo: ids.logo, sortOrder: 5 }, actor);
      ids.bolts = await createBrand(
        media,
        { key: 'bolts', name: { en: 'Bolts Inc', 'zh-CN': '螺栓' }, logo: null, sortOrder: 1 },
        actor,
      );
      expect(await refused(createBrand(media, brand, actor))).toEqual({
        code: 'key_taken',
        fields: ['key'],
      });
      const usages = await usagesOf(db, ids.logo);
      expect(usages).toMatchObject([
        { module: 'catalog', targetType: 'brand', targetId: ids.acme, field: 'logo' },
      ]);
      expect(await describeUsages(db, usages)).toMatchObject([
        { label: 'media_usage_brand_logo', href: `/catalog/brands/${ids.acme}`, name: 'Acme' },
      ]);
      expect((await listBrands(db)).map((row) => row.key)).toEqual(['bolts', 'acme']);

      await updateBrand(
        media,
        ids.acme,
        { name: { en: 'Acme Ltd' }, logo: null, sortOrder: 0 },
        actor,
      );
      expect(await getBrand(db, ids.acme)).toMatchObject({
        key: 'acme',
        name: { en: 'Acme Ltd' },
        logo: null,
        sortOrder: 0,
      });
      expect(await usagesOf(db, ids.logo)).toEqual([]);
      await updateBrand(
        media,
        ids.acme,
        { name: { en: 'Acme Ltd' }, logo: ids.logo, sortOrder: 0 },
        actor,
      );
      expect(await usagesOf(db, ids.logo)).toHaveLength(1);
      expect(await audits('catalog.brand_create')).toHaveLength(2);
      expect(await audits('catalog.brand_update')).toHaveLength(2);
    });

    it('keeps a brand that live items or working copies use', async () => {
      ids.nut = await item(ids.products!, ids.hardware!, ids.acme);
      // The same item also names the brand in its working copy: it counts once.
      const own = await sharedCopy(ids.nut, { brandId: ids.acme, specs: {} });
      const other = await sharedCopy(ids.bolt!, { brandId: ids.acme, specs: {} });
      expect(await brandUses(db, ids.acme!)).toBe(2);
      expect((await listBrands(db)).find((row) => row.id === ids.acme)?.items).toBe(1);
      expect(await refused(deleteBrand(db, ids.acme!, actor))).toEqual({
        code: 'in_use',
        count: 2,
      });
      await db.delete(schema.catalogItems).where(eq(schema.catalogItems.id, ids.nut));
      await dropCopy(own);
      expect(await refused(deleteBrand(db, ids.acme!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      // A working copy of a language, or of another kind of content, is no use of the brand.
      await dropCopy(other);
      await db.insert(schema.drafts).values([
        { entityType: 'catalog_item', entityId: ids.bolt!, locale: 'en', content: {} },
        { entityType: 'page', entityId: ids.bolt!, locale: '', content: { brandId: ids.acme } },
      ]);
      await deleteBrand(db, ids.acme!, actor);
      await db.delete(schema.drafts).where(eq(schema.drafts.entityId, ids.bolt!));
      expect(await getBrand(db, ids.acme!)).toBeNull();
      expect(await usagesOf(db, ids.logo!)).toEqual([]);
      expect(await refused(deleteBrand(db, ids.acme!, actor))).toEqual({ code: 'not_found' });
      expect(await audits('catalog.brand_delete')).toMatchObject([
        { targetId: ids.acme, details: { key: 'acme' } },
      ]);
    });

    it('stops at the limit', async () => {
      const existing = (await listBrands(db)).length;
      await db.insert(schema.brands).values(
        Array.from({ length: CATALOG_BRANDS_MAX - existing }, (_, i) => ({
          key: `filler-${i}`,
          name: { en: `Filler ${i}` },
        })),
      );
      expect(await refused(createBrand(media, { ...brand, key: 'one-more' }, actor))).toEqual({
        code: 'too_many',
      });
      await db.delete(schema.brands).where(like(schema.brands.key, 'filler-%'));
    });
  });

  describe('specs', () => {
    it('refuses bad keys, types, units and scopes', async () => {
      const fields = async (input: Partial<SpecInput>) =>
        (await refused(createSpec(db, spec(input), actor))).fields;
      expect(await fields({ key: 'Length' })).toEqual(['key']);
      expect(await fields({ type: 'date' as never })).toEqual(['type']);
      expect(await fields({ unit: 'x'.repeat(21) })).toEqual(['unit']);
      expect(await fields({ name: { 'zh-CN': '长度' } })).toEqual(['name.en']);
      expect(await fields({ scopeTypes: ['nope'] })).toEqual(['scopeTypes.0']);
      expect(await fields({ scopeTypes: [crypto.randomUUID()] })).toEqual(['scope']);
      expect(await fields({ scopeCategories: [crypto.randomUUID()] })).toEqual(['scope']);
      expect(await listSpecs(db)).toEqual([]);
    });

    it('creates specs of the three types with what they apply to', async () => {
      ids.portfolio = await createType(
        db,
        { key: 'portfolio', name: { en: 'Portfolio' }, sortOrder: 9, enabled: true },
        actor,
      );
      ids.cases = await category(ids.portfolio, 'Cases');
      ids.length = await createSpec(
        db,
        spec({
          key: 'length',
          type: 'number',
          name: { en: 'Length', 'zh-CN': '长度' },
          unit: ' mm ',
          // Only an enum spec can hold several options.
          multiple: true,
          filterable: true,
          sortOrder: 1,
          scopeTypes: [ids.products!],
          // Covered by its type already: no row of its own.
          scopeCategories: [ids.hardware!, ids.cases],
        }),
        actor,
      );
      ids.material = await createSpec(
        db,
        spec({
          key: 'material',
          type: 'enum',
          name: { en: 'Material' },
          multiple: true,
          onCard: true,
          sortOrder: 2,
          scopeCategories: [ids.hardware!, ids.hardware!],
        }),
        actor,
      );
      ids.note = await createSpec(db, spec({ key: 'note', sortOrder: 3 }), actor);
      expect(await refused(createSpec(db, spec({ key: 'note' }), actor))).toEqual({
        code: 'key_taken',
        fields: ['key'],
      });
      expect(await listSpecs(db)).toMatchObject([
        {
          key: 'length',
          type: 'number',
          unit: 'mm',
          multiple: false,
          filterable: true,
          onCard: false,
          options: 0,
          scope: { types: [ids.products], categories: [ids.cases] },
        },
        {
          key: 'material',
          type: 'enum',
          multiple: true,
          onCard: true,
          scope: { types: [], categories: [ids.hardware] },
        },
        { key: 'note', type: 'text', scope: { types: [], categories: [] } },
      ]);
      expect(await scopeChoices(db)).toMatchObject([
        {
          id: ids.products,
          key: 'products',
          categories: [
            { id: ids.hardware, name: 'Hardware' },
            { id: ids.software, name: 'Software' },
          ],
        },
        { id: ids.portfolio, categories: [{ id: ids.cases, name: 'Cases' }] },
      ]);
      expect(await audits('catalog.spec_create')).toHaveLength(3);
    });

    it('updates a spec and replaces its scope; key and type stay', async () => {
      await updateSpec(
        db,
        ids.length!,
        {
          ...spec({}),
          key: 'width',
          type: 'text',
          name: { en: 'Overall length' },
          unit: 'cm',
          filterable: false,
          onCard: true,
          sortOrder: 1,
          scopeTypes: [],
          scopeCategories: [ids.software!],
        } as never,
        actor,
      );
      expect(await getSpec(db, ids.length!)).toMatchObject({
        key: 'length',
        type: 'number',
        name: { en: 'Overall length' },
        unit: 'cm',
        filterable: false,
        onCard: true,
        scope: { types: [], categories: [ids.software] },
        options: [],
      });
      expect(
        await refused(updateSpec(db, ids.length!, { ...spec({}), scopeTypes: ['x'] }, actor)),
      ).toMatchObject({ code: 'invalid', fields: ['scopeTypes.0'] });
      expect(await refused(updateSpec(db, crypto.randomUUID(), spec({}), actor))).toEqual({
        code: 'not_found',
      });
      // A type that goes takes the scope rows that name it along.
      await updateSpec(db, ids.note!, { ...spec({}), scopeTypes: [ids.portfolio!] }, actor);
      await db.delete(schema.categories).where(eq(schema.categories.id, ids.cases!));
      await deleteType(db, ids.portfolio!, actor);
      expect((await getSpec(db, ids.note!))?.scope).toEqual({ types: [], categories: [] });
    });

    it('adds, updates and deletes the options of an enum spec', async () => {
      const option = { key: 'steel', label: { en: 'Steel' }, sortOrder: 2 };
      expect(await refused(addOption(db, ids.length!, option, actor))).toEqual({
        code: 'invalid',
        fields: ['form'],
      });
      expect(await refused(addOption(db, crypto.randomUUID(), option, actor))).toEqual({
        code: 'not_found',
      });
      expect(
        await refused(addOption(db, ids.material!, { ...option, key: 'Steel' }, actor)),
      ).toEqual({ code: 'invalid', fields: ['key'] });
      expect(await refused(addOption(db, ids.material!, { ...option, label: {} }, actor))).toEqual({
        code: 'invalid',
        fields: ['label.en'],
      });
      ids.steel = await addOption(db, ids.material!, option, actor);
      ids.brass = await addOption(
        db,
        ids.material!,
        { key: 'brass', label: { en: 'Brass', 'zh-CN': '黄铜' }, sortOrder: 1 },
        actor,
      );
      expect(await refused(addOption(db, ids.material!, option, actor))).toEqual({
        code: 'key_taken',
        fields: ['key'],
      });
      // Keys are unique within a spec only.
      ids.finish = await createSpec(db, spec({ key: 'finish', type: 'enum' }), actor);
      ids.finishSteel = await addOption(db, ids.finish, option, actor);

      await updateOption(
        db,
        ids.steel,
        { key: 'iron', label: { en: 'Stainless steel' }, sortOrder: 0 } as never,
        actor,
      );
      expect((await getSpec(db, ids.material!))?.options).toMatchObject([
        { id: ids.steel, key: 'steel', label: { en: 'Stainless steel' }, sortOrder: 0 },
        { id: ids.brass, key: 'brass', label: { en: 'Brass', 'zh-CN': '黄铜' } },
      ]);
      expect((await listSpecs(db)).find((row) => row.id === ids.material)?.options).toBe(2);
      expect(
        await refused(updateOption(db, ids.steel, { label: {}, sortOrder: 0 }, actor)),
      ).toEqual({ code: 'invalid', fields: ['label.en'] });
      expect(await refused(deleteOption(db, crypto.randomUUID(), actor))).toEqual({
        code: 'not_found',
      });
      await deleteOption(db, ids.finishSteel, actor);
      expect((await getSpec(db, ids.finish))?.options).toEqual([]);
    });

    it('keeps specs and options that live items or working copies use', async () => {
      const values = (rows: { specId: string; optionId?: string; numValue?: string }[]) =>
        db
          .insert(schema.catalogItemSpecs)
          .values(rows.map((row) => ({ itemId: ids.bolt!, ...row })));
      await values([
        { specId: ids.length!, numValue: '12.5' },
        { specId: ids.material!, optionId: ids.steel! },
        { specId: ids.material!, optionId: ids.brass! },
      ]);
      // Only values an item shows count (docs/adr/0038): a spec has to apply to the item.
      const noteSpec = { ...spec({}), name: { en: 'Spec' }, sortOrder: 3 };
      await updateSpec(db, ids.note!, { ...noteSpec, scopeCategories: [ids.hardware!] }, actor);
      await db
        .insert(schema.specScopes)
        .values({ specId: ids.length!, catalogTypeId: ids.products! });
      ids.washer = await item(ids.products!, ids.hardware!);
      const copy = await sharedCopy(ids.washer, {
        categoryId: ids.hardware,
        brandId: null,
        specs: {
          [ids.note!]: { text: { en: 'Hand made' } },
          [ids.material!]: { options: [ids.brass] },
        },
      });

      expect(await refused(deleteSpec(db, ids.length!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      expect(await refused(deleteSpec(db, ids.note!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      // One live item and another item's working copy.
      expect(await refused(deleteSpec(db, ids.material!, actor))).toEqual({
        code: 'in_use',
        count: 2,
      });
      expect(await refused(deleteOption(db, ids.brass!, actor))).toEqual({
        code: 'in_use',
        count: 2,
      });
      expect(await refused(deleteOption(db, ids.steel!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      // The live item holds two options: "several options" cannot be switched off.
      const single = {
        ...spec({}),
        name: { en: 'Material' },
        multiple: false,
        scopeCategories: [ids.hardware!],
      };
      expect(await refused(updateSpec(db, ids.material!, single, actor))).toEqual({
        code: 'in_use',
        fields: ['multiple'],
        count: 1,
      });

      // The item moves to a category the material does not apply to: its values stay stored,
      // hidden, and no longer hold anything back. The length applies there too and still counts.
      const valuesOf = async (specId: string) =>
        (
          await db
            .select({ optionId: schema.catalogItemSpecs.optionId })
            .from(schema.catalogItemSpecs)
            .where(eq(schema.catalogItemSpecs.specId, specId))
        ).map((row) => row.optionId);
      await db
        .update(schema.catalogItems)
        .set({ categoryId: ids.software! })
        .where(eq(schema.catalogItems.id, ids.bolt!));
      expect(await valuesOf(ids.material!)).toHaveLength(2);
      expect(await refused(deleteSpec(db, ids.length!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      expect(await refused(deleteSpec(db, ids.material!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      expect(await refused(deleteOption(db, ids.brass!, actor))).toEqual({
        code: 'in_use',
        count: 1,
      });
      // Deleting an option takes the hidden values of it along, and only those.
      await deleteOption(db, ids.steel!, actor);
      expect(await valuesOf(ids.material!)).toEqual([ids.brass]);
      // A working copy of a category the spec does not apply to hides its values as well.
      await db
        .update(schema.drafts)
        .set({
          content: {
            categoryId: ids.software,
            brandId: null,
            specs: { [ids.material!]: { options: [ids.brass] } },
          },
        })
        .where(eq(schema.drafts.id, copy));
      await deleteSpec(db, ids.note!, actor);
      // Two options in a hidden value do not keep "several options" on; the value goes.
      const copper = await addOption(
        db,
        ids.material!,
        { key: 'copper', label: { en: 'Copper' }, sortOrder: 2 },
        actor,
      );
      await db
        .insert(schema.catalogItemSpecs)
        .values({ itemId: ids.bolt!, specId: ids.material!, optionId: copper });
      await updateSpec(db, ids.material!, single, actor);
      expect((await getSpec(db, ids.material!))?.multiple).toBe(false);
      expect(await valuesOf(ids.material!)).toEqual([]);

      await db.delete(schema.catalogItemSpecs).where(eq(schema.catalogItemSpecs.itemId, ids.bolt!));
      await deleteSpec(db, ids.length!, actor);
      await dropCopy(copy);
      await deleteOption(db, ids.brass!, actor);
      // Deleting a spec takes its options and scope rows along.
      await addOption(
        db,
        ids.material!,
        { key: 'zinc', label: { en: 'Zinc' }, sortOrder: 0 },
        actor,
      );
      await deleteSpec(db, ids.material!, actor);
      expect(await getSpec(db, ids.material!)).toBeNull();
      expect(await db.select().from(schema.specScopes)).toEqual([]);
      expect((await listSpecs(db)).map((row) => row.key)).toEqual(['finish']);
      expect(await audits('catalog.spec_delete')).toHaveLength(3);
    });

    it('stops at the limits', async () => {
      await db.insert(schema.specOptions).values(
        Array.from({ length: CATALOG_SPEC_OPTIONS_MAX }, (_, i) => ({
          specId: ids.finish!,
          key: `filler-${i}`,
          label: { en: `Filler ${i}` },
        })),
      );
      expect(
        await refused(
          addOption(db, ids.finish!, { key: 'more', label: { en: 'More' }, sortOrder: 0 }, actor),
        ),
      ).toEqual({ code: 'too_many' });
      await db.insert(schema.specDefinitions).values(
        Array.from({ length: CATALOG_SPECS_MAX - 1 }, (_, i) => ({
          key: `filler-${i}`,
          name: { en: `Filler ${i}` },
          type: 'text' as const,
        })),
      );
      expect(await refused(createSpec(db, spec({ key: 'one-more' }), actor))).toEqual({
        code: 'too_many',
      });
    });
  });
});
