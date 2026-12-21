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
import { CATALOG_CATEGORIES_MAX, configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { eq, inArray } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { initializeInstance } from '../../instance.ts';
import { describeUsages } from '../../media-usages.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { uploadMedia, usagesOf, type MediaContext } from '../media/library.ts';
import {
  categoryInput,
  categoryOptions,
  categoryTypes,
  createCategory,
  deleteCategory,
  deleteCategoryTranslation,
  getCategory,
  listCategories,
  saveCategory,
  type CategoryInput,
} from './categories.ts';
import { CatalogError, type CatalogErrorCode, type CatalogErrorDetails } from './errors.ts';

// Chapter 4, "品类" (docs/adr/0037): what editors can store, what is refused, and what keeps a
// category from being deleted. Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

describe.skipIf(!baseUrl)('catalog categories', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let ctx: MediaContext;
  let root: string;
  let actor: { id: string; ip: string };
  let imageId: string;
  let otherImageId: string;
  let pdfId: string;
  const types: Record<'products' | 'services' | 'retired', string> = {
    products: '',
    services: '',
    retired: '',
  };

  const input = (patch: Partial<CategoryInput> = {}): CategoryInput => ({
    name: 'Pumps',
    slug: 'pumps',
    description: '',
    seo: {},
    cover: null,
    sortOrder: 0,
    showFilters: true,
    ...patch,
  });
  const create = (name: string, slug: string, typeId = types.products, locale = 'en') =>
    createCategory(db, { typeId, locale, name, slug }, actor);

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

  async function lastAudit() {
    const [entry] = await listAudit(db, { limit: 1 });
    return entry!;
  }

  /** The latest audit entry of an action: a change of addresses is audited after it. */
  async function lastAuditOf(action: string) {
    return (await listAudit(db, { limit: 10 })).find((entry) => entry.action === action)!;
  }

  /** What the redirect table answers for an old address (docs/adr/0039). */
  async function redirectOf(path: string) {
    const r = schema.redirects;
    const [row] = await db
      .select({ to: r.toPath, status: r.status })
      .from(r)
      .where(eq(r.fromPath, path));
    return row ?? null;
  }

  const usages = async (mediaId: string) =>
    (await usagesOf(db, mediaId))
      .filter((u) => u.module === 'catalog')
      .map((u) => `${u.targetType} ${u.targetId} ${u.field} ${u.locale}`);

  async function addItem(categoryId: string, typeId = types.products) {
    const [row] = await db
      .insert(schema.catalogItems)
      .values({ catalogTypeId: typeId, categoryId })
      .returning({ id: schema.catalogItems.id });
    return row!.id;
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'categories'), 4);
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-categories-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    const image = (r: number) =>
      sharp({ create: { width: 640, height: 400, channels: 3, background: { r, g: 120, b: 90 } } })
        .png()
        .toBuffer();
    const limits = { image: 20, document: 50, video: 200 };
    imageId = (
      await uploadMedia(ctx, { name: 'a.png', data: await image(20) }, null, limits, actor)
    ).id;
    otherImageId = (
      await uploadMedia(ctx, { name: 'b.png', data: await image(200) }, null, limits, actor)
    ).id;
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n',
    );
    pdfId = (await uploadMedia(ctx, { name: 'a.pdf', data: pdf }, null, limits, actor)).id;

    // The catalog types are another part's; the rows are all this test needs. A preset may
    // have seeded some.
    await db.delete(schema.catalogTypes);
    const rows = await db
      .insert(schema.catalogTypes)
      .values([
        { key: 'services', name: { en: 'Services' }, sortOrder: 20 },
        { key: 'products', name: { en: 'Products', 'zh-CN': '产品' }, sortOrder: 10 },
        { key: 'retired', name: { en: 'Retired' }, sortOrder: 30, enabled: false },
      ])
      .returning({ id: schema.catalogTypes.id, key: schema.catalogTypes.key });
    for (const row of rows) types[row.key as keyof typeof types] = row.id;
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('lists the catalog types in their order, switched off ones too', async () => {
    expect((await categoryTypes(db)).map((type) => [type.key, type.enabled])).toEqual([
      ['products', true],
      ['services', true],
      ['retired', false],
    ]);
  });

  describe('creating', () => {
    it('creates a category with its first language, last in its catalog type', async () => {
      const first = await create('Pumps', 'pumps');
      const second = await create('Valves', 'valves');
      const category = await getCategory(db, first);
      expect(category).toMatchObject({
        type: { id: types.products, key: 'products', enabled: true },
        cover: null,
        sortOrder: 0,
        showFilters: true,
        items: 0,
      });
      expect(category.translations).toMatchObject([
        { locale: 'en', name: 'Pumps', slug: 'pumps', description: '' },
      ]);
      expect((await getCategory(db, second)).sortOrder).toBe(10);
      // The order starts again in another type.
      const service = await create('Repairs', 'repairs', types.services);
      expect((await getCategory(db, service)).sortOrder).toBe(0);
      expect(await lastAudit()).toMatchObject({
        action: 'catalog.category_create',
        targetType: 'catalog_category',
        targetId: service,
        details: { typeId: types.services, locale: 'en', slug: 'repairs' },
      });
    });

    it('needs a name, a valid slug and a content language', async () => {
      expect(await refused(create('  ', 'empty'))).toEqual({
        code: 'invalid',
        details: { fields: ['name'] },
      });
      expect(await refused(create('x'.repeat(201), 'long'))).toMatchObject({
        details: { fields: ['name'] },
      });
      for (const slug of ['', 'Upper', 'two words', '-edge', '中文']) {
        expect(await refused(create('Bad slug', slug)), slug).toEqual({
          code: 'invalid',
          details: { fields: ['slug'] },
        });
      }
      expect(await refused(create('French', 'french', types.products, 'fr'))).toEqual({
        code: 'invalid',
        details: { fields: ['locale'] },
      });
    });

    it('needs a catalog type that exists and is switched on', async () => {
      for (const typeId of ['', 'nope', crypto.randomUUID(), types.retired]) {
        expect(await refused(create('Typed', 'typed', typeId)), typeId).toEqual({
          code: 'invalid',
          details: { fields: ['typeId'] },
        });
      }
    });

    it('keeps slugs unique per language across every catalog type', async () => {
      expect(await refused(create('Other pumps', 'pumps', types.services))).toEqual({
        code: 'slug_taken',
        details: { fields: ['slug'], title: 'Pumps' },
      });
      // Another language may use the same slug; reserved slugs do not apply to categories.
      const id = await create('泵', 'pumps', types.services, 'zh-CN');
      const reserved = await create('Search', 'search');
      expect((await getCategory(db, reserved)).translations[0]!.slug).toBe('search');
      await deleteCategory(db, id, actor);
      await deleteCategory(db, reserved, actor);
    });

    it('reports a concurrent creation with the same slug as taken', async () => {
      const results = await Promise.allSettled([
        create('Race A', 'race'),
        create('Race B', 'race', types.services),
      ]);
      const failed = results.filter((r) => r.status === 'rejected');
      expect(failed).toHaveLength(1);
      expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'slug_taken' });
      const [winner] = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      await deleteCategory(db, winner!, actor);
    });

    it('stops at the limit of categories', async () => {
      const before = await listCategories(db);
      const missing = CATALOG_CATEGORIES_MAX - before.length;
      const filler = await db
        .insert(schema.categories)
        .values(Array.from({ length: missing }, () => ({ catalogTypeId: types.services })))
        .returning({ id: schema.categories.id });
      expect(await refused(create('One too many', 'one-too-many'))).toEqual({
        code: 'too_many',
        details: {},
      });
      await db.delete(schema.categories).where(
        inArray(
          schema.categories.id,
          filler.map((row) => row.id),
        ),
      );
      const id = await create('Fits again', 'fits-again');
      await deleteCategory(db, id, actor);
    });

    it('keeps the limit when the last places are asked for at the same moment', async () => {
      const before = await listCategories(db);
      const filler = await db
        .insert(schema.categories)
        .values(
          Array.from({ length: CATALOG_CATEGORIES_MAX - before.length - 1 }, () => ({
            catalogTypeId: types.services,
          })),
        )
        .returning({ id: schema.categories.id });
      // One place left, three creations at once: one gets it.
      const results = await Promise.allSettled([
        create('Last A', 'last-a'),
        create('Last B', 'last-b'),
        create('Last C', 'last-c', types.services),
      ]);
      const made = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      expect(made).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'too_many' });
      }
      expect(await listCategories(db)).toHaveLength(CATALOG_CATEGORIES_MAX);
      await deleteCategory(db, made[0]!, actor);
      await db.delete(schema.categories).where(
        inArray(
          schema.categories.id,
          filler.map((row) => row.id),
        ),
      );
    });
  });

  describe('saving', () => {
    let id: string;

    beforeAll(async () => {
      id = await create('Motors', 'motors');
    });

    it('saves a language and the shared fields, and logs what changed', async () => {
      const result = await saveCategory(
        ctx,
        id,
        'en',
        input({
          name: ' Electric motors ',
          slug: 'electric-motors',
          description: 'Motors of every size.',
          seo: { metaTitle: 'Motors' },
          sortOrder: 5,
          showFilters: false,
        }),
        actor,
      );
      expect(result).toEqual({ created: false });
      const category = await getCategory(db, id);
      expect(category).toMatchObject({ sortOrder: 5, showFilters: false, cover: null });
      expect(category.translations).toMatchObject([
        {
          locale: 'en',
          name: 'Electric motors',
          slug: 'electric-motors',
          description: 'Motors of every size.',
          seo: { metaTitle: 'Motors', robots: { index: true, follow: true } },
        },
      ]);
      // The old address answers with a 301 to the new one.
      expect(await redirectOf('/en/products/motors')).toEqual({
        to: '/en/products/electric-motors',
        status: 301,
      });
      const entry = await lastAuditOf('catalog.category_update');
      expect(entry).toMatchObject({
        action: 'catalog.category_update',
        targetId: id,
        details: { locale: 'en', slug: { from: 'motors', to: 'electric-motors' } },
      });
      expect((entry.details as { fields: string[] }).fields.sort()).toEqual([
        'description',
        'name',
        'seo',
        'showFilters',
        'slug',
        'sortOrder',
      ]);
    });

    it('logs nothing when nothing changed', async () => {
      const before = await lastAudit();
      const current = (await getCategory(db, id)).translations[0]!;
      await saveCategory(
        ctx,
        id,
        'en',
        input({
          name: current.name,
          slug: current.slug,
          description: current.description,
          seo: current.seo,
          sortOrder: 5,
          showFilters: false,
        }),
        actor,
      );
      expect((await lastAudit()).id).toBe(before.id);
    });

    it('adds a language version when saving a language it does not have', async () => {
      const result = await saveCategory(
        ctx,
        id,
        'zh-CN',
        input({ name: '电机', slug: 'electric-motors', sortOrder: 5, showFilters: false }),
        actor,
      );
      expect(result).toEqual({ created: true });
      expect((await getCategory(db, id)).translations.map((v) => v.locale)).toEqual([
        'en',
        'zh-CN',
      ]);
      expect(await lastAudit()).toMatchObject({
        action: 'catalog.category_translation_create',
        details: { locale: 'zh-CN', slug: 'electric-motors' },
      });
    });

    it('refuses invalid fields, naming each', async () => {
      const { code, details } = await refused(
        saveCategory(
          ctx,
          id,
          'en',
          input({
            name: '',
            description: 'x'.repeat(2001),
            seo: { canonical: 'not a url' },
            sortOrder: 1.5,
            cover: 'not-an-id',
          }),
          actor,
        ),
      );
      expect(code).toBe('invalid');
      expect(details.fields?.sort()).toEqual([
        'cover',
        'description',
        'name',
        'seo.canonical',
        'sortOrder',
      ]);
      expect(
        await refused(saveCategory(ctx, id, 'en', input({ slug: 'Not A Slug' }), actor)),
      ).toEqual({ code: 'invalid', details: { fields: ['slug'] } });
      expect(await refused(saveCategory(ctx, id, 'fr', input(), actor))).toEqual({
        code: 'invalid',
        details: { fields: ['locale'] },
      });
      expect(
        await refused(saveCategory(ctx, crypto.randomUUID(), 'en', input(), actor)),
      ).toMatchObject({ code: 'not_found' });
      expect(await refused(saveCategory(ctx, 'nope', 'en', input(), actor))).toMatchObject({
        code: 'not_found',
      });
    });

    it('refuses a slug another category has in that language', async () => {
      expect(
        await refused(saveCategory(ctx, id, 'en', input({ name: 'Motors', slug: 'pumps' }), actor)),
      ).toEqual({ code: 'slug_taken', details: { fields: ['slug'], title: 'Pumps' } });
      // A new language version is checked too; its own slug in another language is fine.
      const other = await create('Gearboxes', 'gearboxes');
      expect(
        await refused(
          saveCategory(
            ctx,
            other,
            'zh-CN',
            input({ name: '减速机', slug: 'electric-motors' }),
            actor,
          ),
        ),
      ).toMatchObject({ code: 'slug_taken', details: { title: '电机' } });
      await deleteCategory(db, other, actor);
    });

    it('refuses a save when someone else saved since the editor opened it', async () => {
      const opened = (await getCategory(db, id)).updatedAt.toISOString();
      const save = (name: string) =>
        saveCategory(
          ctx,
          id,
          'en',
          input({ name, slug: 'electric-motors', sortOrder: 5, showFilters: false }),
          actor,
          { version: opened },
        );
      await save('Motors, first save');
      expect(await refused(save('Motors, second save'))).toEqual({
        code: 'edit_conflict',
        details: {},
      });
      expect((await getCategory(db, id)).translations[0]!.name).toBe('Motors, first save');
      // Saving another language counts as well: the shared fields are in every form.
      const again = (await getCategory(db, id)).updatedAt.toISOString();
      await saveCategory(
        ctx,
        id,
        'zh-CN',
        input({ name: '电机', slug: 'electric-motors', sortOrder: 7 }),
        actor,
        { version: again },
      );
      expect(await refused(save('Motors, third save'))).toMatchObject({ code: 'edit_conflict' });
      expect((await getCategory(db, id)).sortOrder).toBe(7);
    });

    it('reads the editor form', () => {
      const form = new FormData();
      for (const [name, value] of Object.entries({
        name: ' Motors ',
        slug: 'motors',
        description: 'About motors',
        cover: imageId,
        sortOrder: '30',
        showFilters: 'on',
        'seo.metaTitle': 'Motors',
        'seo.robots.index': 'on',
      })) {
        form.set(name, value);
      }
      expect(categoryInput(form)).toMatchObject({
        name: 'Motors',
        slug: 'motors',
        description: 'About motors',
        cover: imageId,
        sortOrder: 30,
        showFilters: true,
        seo: { metaTitle: 'Motors', robots: { index: true, follow: false }, ogImage: null },
      });
      expect(categoryInput(new FormData())).toMatchObject({
        cover: null,
        sortOrder: 0,
        showFilters: false,
      });
    });
  });

  describe('media', () => {
    let id: string;

    beforeAll(async () => {
      id = await create('Bearings', 'bearings');
    });

    it('registers the cover for every language and the OG image for its own', async () => {
      await saveCategory(
        ctx,
        id,
        'en',
        input({
          name: 'Bearings',
          slug: 'bearings',
          cover: imageId,
          seo: { ogImage: otherImageId },
        }),
        actor,
      );
      await saveCategory(
        ctx,
        id,
        'zh-CN',
        input({ name: '轴承', slug: 'bearings', cover: imageId, seo: { ogImage: imageId } }),
        actor,
      );
      expect((await usages(imageId)).sort()).toEqual([
        `catalog_category ${id} cover `,
        `catalog_category ${id} seo.ogImage zh-CN`,
      ]);
      expect(await usages(otherImageId)).toEqual([`catalog_category ${id} seo.ogImage en`]);
      const described = await describeUsages(db, await usagesOf(db, otherImageId));
      expect(described).toMatchObject([
        {
          label: 'media_usage_catalog_category_og',
          href: `/catalog/categories/${id}?locale=en`,
          name: 'Bearings',
        },
      ]);
    });

    it('refuses media that does not exist or is not an image', async () => {
      expect(
        await refused(
          saveCategory(
            ctx,
            id,
            'en',
            input({ name: 'Bearings', slug: 'bearings', cover: pdfId }),
            actor,
          ),
        ),
      ).toEqual({ code: 'media', details: { fields: ['cover'], reason: 'not_image' } });
      expect(
        await refused(
          saveCategory(
            ctx,
            id,
            'en',
            input({ name: 'Bearings', slug: 'bearings', seo: { ogImage: crypto.randomUUID() } }),
            actor,
          ),
        ),
      ).toMatchObject({ code: 'media', details: { fields: ['seo.ogImage'] } });
      // Nothing was saved.
      expect((await getCategory(db, id)).cover).toBe(imageId);
    });

    it('drops the usages a save no longer has', async () => {
      await saveCategory(
        ctx,
        id,
        'en',
        input({ name: 'Bearings', slug: 'bearings', cover: otherImageId }),
        actor,
      );
      expect(await usages(otherImageId)).toEqual([`catalog_category ${id} cover `]);
      expect(await usages(imageId)).toEqual([`catalog_category ${id} seo.ogImage zh-CN`]);
    });

    it('clears a language version’s usages with it, and all of them with the category', async () => {
      await deleteCategoryTranslation(db, id, 'zh-CN', actor);
      expect(await usages(imageId)).toEqual([]);
      expect(await usages(otherImageId)).toEqual([`catalog_category ${id} cover `]);
      await deleteCategory(db, id, actor);
      expect(await usages(otherImageId)).toEqual([]);
    });
  });

  describe('deleting', () => {
    it('deletes a language version, but not the last one', async () => {
      const id = await create('Seals', 'seals');
      await saveCategory(ctx, id, 'zh-CN', input({ name: '密封件', slug: 'seals' }), actor);
      expect(await refused(deleteCategoryTranslation(db, id, 'fr', actor))).toMatchObject({
        code: 'not_found',
      });
      const before = (await getCategory(db, id)).updatedAt;
      await deleteCategoryTranslation(db, id, 'en', actor);
      const category = await getCategory(db, id);
      expect(category.translations.map((v) => v.locale)).toEqual(['zh-CN']);
      expect(category.updatedAt.getTime()).toBeGreaterThan(before.getTime());
      // The address of the deleted language is gone (410); the other one stays.
      expect(await redirectOf('/en/products/seals')).toEqual({ to: null, status: 410 });
      expect(await redirectOf('/zh-cn/products/seals')).toBeNull();
      expect(await lastAuditOf('catalog.category_translation_delete')).toMatchObject({
        action: 'catalog.category_translation_delete',
        targetId: id,
        details: { locale: 'en', slug: 'seals', name: 'Seals' },
      });
      expect(await refused(deleteCategoryTranslation(db, id, 'zh-CN', actor))).toEqual({
        code: 'last_translation',
        details: {},
      });
      // The freed slug can be used again.
      const reuse = await create('Seals again', 'seals');
      await deleteCategory(db, reuse, actor);
      await deleteCategory(db, id, actor);
    });

    it('deletes a category with its language versions and spec scopes', async () => {
      const id = await create('Filters', 'filters');
      await saveCategory(ctx, id, 'zh-CN', input({ name: '过滤器', slug: 'filters' }), actor);
      const [spec] = await db
        .insert(schema.specDefinitions)
        .values({ key: 'mesh', name: { en: 'Mesh' }, type: 'text' })
        .returning({ id: schema.specDefinitions.id });
      await db.insert(schema.specScopes).values({ specId: spec!.id, categoryId: id });
      await deleteCategory(db, id, actor);
      expect(await refused(getCategory(db, id))).toMatchObject({ code: 'not_found' });
      expect(
        await db
          .select()
          .from(schema.categoriesTranslations)
          .where(eq(schema.categoriesTranslations.entityId, id)),
      ).toEqual([]);
      expect(
        await db.select().from(schema.specScopes).where(eq(schema.specScopes.specId, spec!.id)),
      ).toEqual([]);
      expect(await redirectOf('/en/products/filters')).toEqual({ to: null, status: 410 });
      expect(await redirectOf('/zh-cn/products/filters')).toEqual({ to: null, status: 410 });
      expect(await lastAuditOf('catalog.category_delete')).toMatchObject({
        action: 'catalog.category_delete',
        targetId: id,
        details: {
          typeId: types.products,
          versions: expect.arrayContaining([
            { locale: 'en', slug: 'filters', name: 'Filters' },
            { locale: 'zh-CN', slug: 'filters', name: '过滤器' },
          ]),
        },
      });
      expect(await refused(deleteCategory(db, id, actor))).toMatchObject({ code: 'not_found' });
      expect(await refused(deleteCategory(db, 'nope', actor))).toMatchObject({
        code: 'not_found',
      });
    });

    it('keeps a category that has items, live or in a working copy', async () => {
      const id = await create('Hoses', 'hoses');
      const elsewhere = await create('Fittings', 'fittings');
      const first = await addItem(id);
      const second = await addItem(id);
      expect(await refused(deleteCategory(db, id, actor))).toEqual({
        code: 'has_items',
        details: { count: 2 },
      });
      expect((await getCategory(db, id)).items).toBe(2);
      expect((await listCategories(db)).find((row) => row.id === id)?.items).toBe(2);

      // An item elsewhere whose unpublished shared fields move it here counts as well; an item
      // of the category with a working copy counts once.
      const moving = await addItem(elsewhere);
      await db.insert(schema.drafts).values([
        { entityType: 'catalog_item', entityId: moving, locale: '', content: { categoryId: id } },
        { entityType: 'catalog_item', entityId: first, locale: '', content: { categoryId: id } },
        // Not shared fields, and not a catalog item.
        { entityType: 'catalog_item', entityId: moving, locale: 'en', content: { categoryId: id } },
        { entityType: 'post', entityId: second, locale: '', content: { categoryId: id } },
      ]);
      expect(await refused(deleteCategory(db, id, actor))).toMatchObject({
        code: 'has_items',
        details: { count: 3 },
      });
      await db.delete(schema.catalogItems).where(inArray(schema.catalogItems.id, [first, second]));
      expect(await refused(deleteCategory(db, id, actor))).toMatchObject({
        code: 'has_items',
        details: { count: 2 },
      });
      await db.delete(schema.drafts).where(inArray(schema.drafts.entityId, [moving, first]));
      await deleteCategory(db, id, actor);
      await db.delete(schema.catalogItems).where(eq(schema.catalogItems.id, moving));
      await db.delete(schema.drafts).where(eq(schema.drafts.entityId, second));
      await deleteCategory(db, elsewhere, actor);
    });
  });

  describe('lists', () => {
    it('lists categories by catalog type, each in its order', async () => {
      await db.delete(schema.categories);
      const valves = await create('Valves', 'valves');
      const pumps = await create('Pumps', 'pumps');
      const repairs = await create('Repairs', 'repairs', types.services);
      await saveCategory(
        ctx,
        pumps,
        'zh-CN',
        input({ name: '泵', slug: 'beng', sortOrder: -5, showFilters: false }),
        actor,
      );
      await addItem(pumps);
      // A type that was switched off keeps its categories.
      await db
        .update(schema.catalogTypes)
        .set({ enabled: false })
        .where(eq(schema.catalogTypes.id, types.services));

      const all = await listCategories(db);
      expect(all.map((row) => [row.typeKey, row.names.en, row.sortOrder])).toEqual([
        ['products', 'Pumps', -5],
        ['products', 'Valves', 0],
        ['services', 'Repairs', 0],
      ]);
      expect(all[0]).toMatchObject({
        id: pumps,
        catalogTypeId: types.products,
        showFilters: false,
        names: { en: 'Pumps', 'zh-CN': '泵' },
        slugs: { en: 'pumps', 'zh-CN': 'beng' },
        items: 1,
      });
      expect((await listCategories(db, { typeId: types.services })).map((row) => row.id)).toEqual([
        repairs,
      ]);
      expect(await listCategories(db, { typeId: types.retired })).toEqual([]);
      expect(await listCategories(db, { typeId: 'nope' })).toEqual([]);

      expect(await categoryOptions(db)).toEqual([
        {
          id: pumps,
          catalogTypeId: types.products,
          typeKey: 'products',
          typeEnabled: true,
          names: { en: 'Pumps', 'zh-CN': '泵' },
          slugs: { en: 'pumps', 'zh-CN': 'beng' },
          sortOrder: -5,
        },
        {
          id: valves,
          catalogTypeId: types.products,
          typeKey: 'products',
          typeEnabled: true,
          names: { en: 'Valves' },
          slugs: { en: 'valves' },
          sortOrder: 0,
        },
        {
          id: repairs,
          catalogTypeId: types.services,
          typeKey: 'services',
          typeEnabled: false,
          names: { en: 'Repairs' },
          slugs: { en: 'repairs' },
          sortOrder: 0,
        },
      ]);
      // An existing category of a switched-off type can still be edited.
      await saveCategory(ctx, repairs, 'en', input({ name: 'Repair', slug: 'repairs' }), actor);
      expect((await getCategory(db, repairs)).type.enabled).toBe(false);
    });
  });
});
