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
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { and, asc, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import type { PublishQueue } from '../../content/schedules.ts';
import { emptySeo } from '../../content/seo.ts';
import { revisionCounts } from '../../content/working-copies.ts';
import { initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { runScheduledPublication } from '../../scheduled-publishing.ts';
import { uploadMedia, usagesOf, type MediaContext } from '../media/library.ts';
import { createRole, createUser } from '../users/accounts.ts';
import { setBrandsEnabled } from './brands.ts';
import { createCategory, deleteCategoryTranslation } from './categories.ts';
import { CatalogError, type CatalogErrorCode, type CatalogErrorDetails } from './errors.ts';
import {
  changeItemStatus,
  copyItem,
  createItem,
  createItemTranslation,
  deleteItem,
  deleteItemTranslation,
  discardItemCopy,
  getItem,
  getItemRevision,
  getItemTranslation,
  itemRevisions,
  listItems,
  MAX_APPLICATIONS,
  MAX_DOWNLOADS,
  MAX_GALLERY,
  MAX_RELATED,
  pickItems,
  publishItem,
  rollbackItem,
  saveItem,
  specApplies,
  specFields,
  unscheduleItem,
  type ItemInput,
  type ItemShared,
} from './items.ts';

// Chapter 8, "目录项", and chapter 6, "工作副本与版本" (docs/adr/0037, 0020, 0021): what an editor
// can store on a catalog item, where an edit goes while a language is live, what a publication
// writes, and what copying, rolling back and deleting do. Integration test: needs a PostgreSQL
// server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

function recordingQueue() {
  const sent: { id: string; scheduleId: string }[] = [];
  const cancelled: string[] = [];
  const queue: PublishQueue = {
    async send(_name, data, options) {
      sent.push({ id: options.id, scheduleId: data.scheduleId });
      return options.id;
    },
    async cancel(_name, ids) {
      cancelled.push(...(Array.isArray(ids) ? ids : [ids]));
    },
  };
  return { queue, sent, cancelled, last: () => sent.at(-1)! };
}

function inMinutes(minutes: number): Date {
  const at = new Date(Date.now() + minutes * 60_000);
  at.setUTCSeconds(0, 0);
  return at;
}

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe.skipIf(!baseUrl)('catalog items', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let ctx: MediaContext;
  let root: string;
  let actor: { id: string; ip: string };
  let imageId: string;
  let otherImageId: string;
  let pdfId: string;
  /** Catalog types, categories, specs, options and brands by key. */
  const ids: Record<string, string> = {};
  let counter = 0;

  const content = (patch: Partial<ItemInput> = {}): ItemInput => ({
    name: 'Pump A',
    slug: 'pump-a',
    description: doc('Moves water.'),
    applications: [],
    seo: {},
    ...patch,
  });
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

  /** A new draft item with a slug of its own. */
  async function draft(name = 'Item', categoryId = ids.pumps!) {
    counter += 1;
    const slug = `item-${counter}`;
    const id = await createItem(ctx, { locale: 'en', name, slug, categoryId }, actor);
    return { id, slug, name };
  }

  /** An item published in English (and Chinese with `both`). */
  async function published(patch: Partial<ItemShared> = {}, both = false) {
    const item = await draft('Live');
    await saveItem(
      ctx,
      item.id,
      'en',
      content({ name: 'Live', slug: item.slug, shared: shared(patch) }),
      actor,
      { status: 'publish' },
    );
    if (both) {
      await createItemTranslation(
        ctx,
        item.id,
        { locale: 'zh-CN', name: '在线', slug: item.slug },
        actor,
      );
      await changeItemStatus(db, item.id, 'zh-CN', 'publish', actor);
    }
    return item;
  }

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

  async function audits(action: string, targetId: string) {
    return (await listAudit(db, { limit: 200 })).filter(
      (a) => a.action === action && a.targetId === targetId,
    );
  }

  async function live(itemId: string, locale = 'en') {
    const t = schema.catalogItemsTranslations;
    const [row] = await db
      .select()
      .from(t)
      .where(and(eq(t.entityId, itemId), eq(t.locale, locale)));
    return row!;
  }

  async function liveItem(itemId: string) {
    const [row] = await db
      .select()
      .from(schema.catalogItems)
      .where(eq(schema.catalogItems.id, itemId));
    return row!;
  }

  /** The live spec values of an item, as `spec locale value`. */
  async function liveSpecs(itemId: string) {
    const v = schema.catalogItemSpecs;
    const rows = await db
      .select({
        key: schema.specDefinitions.key,
        locale: v.locale,
        num: v.numValue,
        text: v.textValue,
        optionId: v.optionId,
      })
      .from(v)
      .innerJoin(schema.specDefinitions, eq(schema.specDefinitions.id, v.specId))
      .where(eq(v.itemId, itemId))
      .orderBy(asc(schema.specDefinitions.key), asc(v.locale), asc(v.textValue));
    return rows.map((r) =>
      [r.key, r.locale, r.num ?? r.text, r.optionId ? 'option' : ''].join(' ').trim(),
    );
  }

  const usages = async (mediaId: string) =>
    (await usagesOf(db, mediaId))
      .filter((u) => u.module === 'catalog')
      .map((u) => `${u.targetId === '' ? '' : u.field} ${u.locale} ${u.purpose}`);

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'items'), 4);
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-items-'));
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

    // The dictionaries are other parts'; the rows are all this test needs.
    const types = await db
      .insert(schema.catalogTypes)
      .values([
        { key: 'products', name: { en: 'Products' }, sortOrder: 10 },
        { key: 'services', name: { en: 'Services' }, sortOrder: 20 },
        { key: 'retired', name: { en: 'Retired' }, sortOrder: 30, enabled: false },
      ])
      .returning({ id: schema.catalogTypes.id, key: schema.catalogTypes.key });
    for (const row of types) ids[row.key] = row.id;
    const category = (typeId: string, name: string, slug: string) =>
      createCategory(db, { typeId, locale: 'en', name, slug }, actor);
    ids.pumps = await category(ids.products!, 'Pumps', 'pumps');
    ids.valves = await category(ids.products!, 'Valves', 'valves');
    ids.repairs = await category(ids.services!, 'Repairs', 'repairs');
    // Pumps and repairs exist in Chinese too; valves in English only.
    await db.insert(schema.categoriesTranslations).values([
      { entityId: ids.pumps!, locale: 'zh-CN', name: '泵', slug: 'pumps', seo: emptySeo() },
      { entityId: ids.repairs!, locale: 'zh-CN', name: '维修', slug: 'repairs', seo: emptySeo() },
    ]);
    // A category of a type that was switched off after the category was made.
    const [old] = await db
      .insert(schema.categories)
      .values({ catalogTypeId: ids.retired! })
      .returning({ id: schema.categories.id });
    ids.old = old!.id;

    const specs = await db
      .insert(schema.specDefinitions)
      .values([
        { key: 'flow', name: { en: 'Flow' }, unit: 'l/min', type: 'number', sortOrder: 10 },
        { key: 'note', name: { en: 'Note' }, type: 'text', sortOrder: 20 },
        { key: 'material', name: { en: 'Material' }, type: 'enum', sortOrder: 30 },
        { key: 'ports', name: { en: 'Ports' }, type: 'enum', multiple: true, sortOrder: 40 },
        { key: 'response', name: { en: 'Response time' }, type: 'number', sortOrder: 50 },
      ])
      .returning({ id: schema.specDefinitions.id, key: schema.specDefinitions.key });
    for (const row of specs) ids[row.key] = row.id;
    await db.insert(schema.specScopes).values([
      // Flow: every product. Note: every product and service. Material and ports: pumps only.
      { specId: ids.flow!, catalogTypeId: ids.products! },
      { specId: ids.note!, catalogTypeId: ids.products! },
      { specId: ids.note!, catalogTypeId: ids.services! },
      { specId: ids.material!, categoryId: ids.pumps! },
      { specId: ids.ports!, categoryId: ids.pumps! },
      { specId: ids.response!, catalogTypeId: ids.services! },
    ]);
    const options = await db
      .insert(schema.specOptions)
      .values([
        { specId: ids.material!, key: 'steel', label: { en: 'Steel' }, sortOrder: 10 },
        { specId: ids.material!, key: 'brass', label: { en: 'Brass' }, sortOrder: 20 },
        { specId: ids.ports!, key: 'inlet', label: { en: 'Inlet' }, sortOrder: 10 },
        { specId: ids.ports!, key: 'outlet', label: { en: 'Outlet' }, sortOrder: 20 },
      ])
      .returning({ id: schema.specOptions.id, key: schema.specOptions.key });
    for (const row of options) ids[row.key] = row.id;
    const brands = await db
      .insert(schema.brands)
      .values([{ key: 'acme', name: { en: 'Acme' } }])
      .returning({ id: schema.brands.id, key: schema.brands.key });
    for (const row of brands) ids[row.key] = row.id;
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('creating', () => {
    it('creates a draft in a category, with the catalog type of the category', async () => {
      const id = await createItem(
        ctx,
        { locale: 'en', name: ' First ', slug: 'first', categoryId: ids.repairs! },
        actor,
      );
      const item = await getItem(db, id);
      expect(item).toMatchObject({
        categoryId: ids.repairs,
        catalogTypeId: ids.services,
        sharedCopy: null,
        specs: {},
      });
      expect(item.translations).toMatchObject([
        { locale: 'en', status: 'draft', name: 'First', slug: 'first', copy: null },
      ]);
      expect((await audits('catalog.item_create', id))[0]?.details).toMatchObject({
        locale: 'en',
        slug: 'first',
        categoryId: ids.repairs,
      });
    });

    it('refuses what does not fit: name, slug, language, category, a taken slug', async () => {
      const make = (patch: Partial<Parameters<typeof createItem>[1]>) =>
        refused(
          createItem(
            ctx,
            { locale: 'en', name: 'X', slug: 'x-new', categoryId: ids.pumps!, ...patch },
            actor,
          ),
        );
      expect((await make({ name: ' ', slug: 'Bad Slug' })).details.fields).toEqual([
        'name',
        'slug',
      ]);
      expect((await make({ locale: 'fr' })).details.fields).toEqual(['locale']);
      expect((await make({ categoryId: 'nope' })).details.fields).toEqual(['categoryId']);
      expect((await make({ categoryId: actor.id })).details.fields).toEqual(['categoryId']);
      // A catalog type that is switched off takes no new items.
      expect((await make({ categoryId: ids.old! })).details.fields).toEqual(['categoryId']);
      expect(await make({ slug: 'first' })).toMatchObject({
        code: 'slug_taken',
        details: { title: 'First' },
      });
      // Reserved slugs do not apply: an item's address sits below its catalog type.
      await expect(
        createItem(
          ctx,
          { locale: 'en', name: 'Posts', slug: 'posts', categoryId: ids.pumps! },
          actor,
        ),
      ).resolves.toBeTypeOf('string');
    });

    it('adds a language as a draft, copying the description and applications on request', async () => {
      const item = await draft();
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ slug: item.slug, applications: ['Irrigation', ' ', 'Cooling'] }),
        actor,
      );
      await createItemTranslation(
        ctx,
        item.id,
        { locale: 'zh-CN', name: '泵', slug: item.slug, copyFrom: 'en' },
        actor,
      );
      const zh = await getItemTranslation(db, item.id, 'zh-CN');
      expect(zh).toMatchObject({
        name: '泵',
        status: 'draft',
        applications: ['Irrigation', 'Cooling'],
        description: doc('Moves water.'),
      });
      expect(
        await refused(
          createItemTranslation(
            ctx,
            item.id,
            { locale: 'zh-CN', name: '泵', slug: 'again' },
            actor,
          ),
        ),
      ).toMatchObject({ code: 'translation_exists' });
    });
  });

  describe('saving a draft', () => {
    it('writes the language and the shared fields straight to the item', async () => {
      const item = await draft();
      const other = await draft('Other');
      const result = await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Pump A',
          slug: item.slug,
          applications: ['Irrigation'],
          seo: { summary: 'The quiet pump.' },
          shared: shared({
            model: ' PA-100 ',
            brandId: ids.acme!,
            gallery: [imageId, otherImageId],
            downloads: [{ mediaId: pdfId, title: { en: 'Data sheet', 'zh-CN': '' } }],
            relatedIds: [other.id, item.id],
            sortOrder: 5,
            specs: {
              [ids.flow!]: { num: 12.5 },
              [ids.note!]: { text: { en: ' Quiet ', 'zh-CN': '安静' } },
              [ids.material!]: { options: [ids.steel!] },
              [ids.ports!]: { options: [ids.outlet!, ids.inlet!] },
            },
          }),
        }),
        actor,
      );
      expect(result).toMatchObject({ status: 'draft', workingCopy: false });
      const row = await live(item.id);
      expect(row).toMatchObject({
        name: 'Pump A',
        applications: ['Irrigation'],
        descriptionText: 'Moves water.',
        status: 'draft',
        publishedAt: null,
      });
      expect(row.seo.summary).toBe('The quiet pump.');
      const stored = await getItem(db, item.id);
      expect(stored).toMatchObject({
        model: 'PA-100',
        brandId: ids.acme,
        gallery: [imageId, otherImageId],
        downloads: [{ mediaId: pdfId, title: { en: 'Data sheet' } }],
        // Not itself.
        relatedIds: [other.id],
        sortOrder: 5,
        sharedCopy: null,
      });
      expect(stored.specs).toEqual({
        [ids.flow!]: { num: 12.5 },
        [ids.note!]: { text: { en: 'Quiet', 'zh-CN': '安静' } },
        [ids.material!]: { options: [ids.steel] },
        [ids.ports!]: { options: [ids.inlet, ids.outlet].sort() },
      });
      // One row per value; an option row carries the option's key for filters.
      expect(await liveSpecs(item.id)).toEqual([
        'flow  12.5',
        'material  steel option',
        'note en Quiet',
        'note zh-CN 安静',
        'ports  inlet option',
        'ports  outlet option',
      ]);
      // The first gallery image is the main image: the OG image is derived from it.
      expect(await usages(imageId)).toContain('gallery  og');
      expect(await usages(otherImageId)).toContain('gallery  default');
      expect(await usages(pdfId)).toContain('downloads  default');
      expect((await audits('catalog.item_update', item.id))[0]?.details).toMatchObject({
        locale: 'en',
        workingCopy: false,
      });
    });

    it('refuses values that do not fit their spec, naming each', async () => {
      const item = await draft();
      const save = (specs: ItemShared['specs'], patch: Partial<ItemShared> = {}) =>
        refused(
          saveItem(
            ctx,
            item.id,
            'en',
            content({ slug: item.slug, shared: shared({ specs, ...patch }) }),
            actor,
          ),
        );
      expect(
        (
          await save({
            // A text for a number, a number with more digits than are kept, two options of a
            // single choice, an option of another spec.
            [ids.flow!]: { text: { en: 'fast' } },
            [ids.material!]: { options: [ids.steel!, ids.brass!] },
            [ids.ports!]: { options: [ids.steel!] },
          })
        ).details.fields?.sort(),
      ).toEqual([`specs.${ids.flow}`, `specs.${ids.material}`, `specs.${ids.ports}`].sort());
      expect((await save({ [ids.flow!]: { num: 1.2345678901234567 } })).code).toBe('invalid');
      expect(
        (await save({ [ids.note!]: { text: { en: 'x'.repeat(501) } } })).details.fields,
      ).toEqual([`specs.${ids.note}`]);
      expect((await save({}, { brandId: actor.id })).details.fields).toEqual(['brandId']);
      expect((await save({}, { relatedIds: [actor.id] })).details.fields).toEqual(['relatedIds']);
      expect((await save({}, { categoryId: ids.old! })).details.fields).toEqual(['categoryId']);
      expect(
        (await save({}, { gallery: Array.from({ length: MAX_GALLERY + 1 }, () => imageId) }))
          .details.fields,
      ).toEqual(['gallery']);
      // A document is no gallery image.
      expect(await save({}, { gallery: [pdfId] })).toMatchObject({
        code: 'media',
        details: { fields: ['gallery'] },
      });
      // The other limits of chapter 8: downloads, related items, applications per language.
      const download = { mediaId: pdfId, title: {} };
      expect(
        (await save({}, { downloads: Array.from({ length: MAX_DOWNLOADS + 1 }, () => download) }))
          .details.fields,
      ).toEqual(['downloads']);
      expect(
        (
          await save(
            {},
            { relatedIds: Array.from({ length: MAX_RELATED + 1 }, () => crypto.randomUUID()) },
          )
        ).details.fields,
      ).toEqual(['relatedIds']);
      const applications = Array.from({ length: MAX_APPLICATIONS + 1 }, (_, n) => `Use ${n}`);
      expect(
        (
          await refused(
            saveItem(ctx, item.id, 'en', content({ slug: item.slug, applications }), actor),
          )
        ).details.fields,
      ).toEqual(['applications']);
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ slug: item.slug, applications: applications.slice(1) }),
        actor,
      );
    });

    it('takes the texts of a text spec for the content languages only', async () => {
      const item = await draft();
      const save = (text: Record<string, string>) =>
        saveItem(
          ctx,
          item.id,
          'en',
          content({ slug: item.slug, shared: shared({ specs: { [ids.note!]: { text } } }) }),
          actor,
        );
      // Not a language at all, and a language the site does not have.
      for (const key of ['not a language!!', 'fr']) {
        expect((await refused(save({ en: 'Quiet', [key]: 'x' }))).details.fields).toEqual([
          `specs.${ids.note}`,
        ]);
      }
      expect(await liveSpecs(item.id)).toEqual([]);
      await save({ en: 'Quiet', 'zh-CN': '安静' });
      expect(await liveSpecs(item.id)).toEqual(['note en Quiet', 'note zh-CN 安静']);
    });

    it('registers the images of the description and the share image as used', async () => {
      const item = await draft();
      const description = {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'See the drawing.' }] },
          { type: 'image', attrs: { mediaId: otherImageId } },
        ],
      };
      const own = async (mediaId: string) =>
        (await usagesOf(db, mediaId))
          .filter((u) => u.targetId === item.id)
          .map((u) => `${u.field} ${u.locale} ${u.purpose}`);
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ slug: item.slug, description, seo: { ogImage: imageId } }),
        actor,
      );
      expect(await own(otherImageId)).toEqual(['description en default']);
      expect(await own(imageId)).toEqual(['seo.ogImage en og']);
      // A document is no share image, and neither is a picture in the text.
      expect(
        await refused(
          saveItem(
            ctx,
            item.id,
            'en',
            content({ slug: item.slug, seo: { ogImage: pdfId } }),
            actor,
          ),
        ),
      ).toMatchObject({ code: 'media', details: { fields: ['seo.ogImage'] } });
      // Taken out again: the media items are free.
      await saveItem(ctx, item.id, 'en', content({ slug: item.slug }), actor);
      expect(await own(otherImageId)).toEqual([]);
      expect(await own(imageId)).toEqual([]);
    });

    it('does not wait for another item that is being saved with it as a related item', async () => {
      // Two items that list each other, saved at the same moment, must not wait for each other
      // (one would end as a deadlock): a save holds its own item for editing only, which leaves
      // room for the key-share lock the other save takes on it as its related item.
      const a = await draft();
      const b = await draft();
      await db.transaction(async (tx) => {
        // What a save of `a` holds on `b` while it lists `b`.
        await tx
          .select({ id: schema.catalogItems.id })
          .from(schema.catalogItems)
          .where(eq(schema.catalogItems.id, b.id))
          .for('key share');
        const save = saveItem(
          ctx,
          b.id,
          'en',
          content({ slug: b.slug, shared: shared({ relatedIds: [a.id] }) }),
          actor,
        ).then(() => 'saved');
        const waiting = new Promise<string>((resolve) => {
          setTimeout(() => resolve('waiting'), 3000);
        });
        expect(await Promise.race([save, waiting])).toBe('saved');
      });
      expect((await getItem(db, b.id)).relatedIds).toEqual([a.id]);
    });

    it('ignores values for specs that do not apply, and keeps stale ones out of sight', async () => {
      const item = await draft();
      const save = (patch: Partial<ItemShared>) =>
        saveItem(ctx, item.id, 'en', content({ slug: item.slug, shared: shared(patch) }), actor);
      await save({
        specs: {
          [ids.flow!]: { num: 3 },
          [ids.material!]: { options: [ids.brass!] },
          // Services only.
          [ids.response!]: { num: 4 },
        },
      });
      expect(Object.keys((await getItem(db, item.id)).specs).sort()).toEqual(
        [ids.flow!, ids.material!].sort(),
      );
      // Moved to valves: material applies to pumps only. The form no longer shows it, so it
      // is not submitted; its value stays.
      await save({ categoryId: ids.valves!, specs: { [ids.flow!]: { num: 3 } } });
      const moved = await getItem(db, item.id);
      expect(moved.specs).toEqual({
        [ids.flow!]: { num: 3 },
        [ids.material!]: { options: [ids.brass] },
      });
      const fields = await specFields(db);
      const valves = { id: ids.valves!, catalogTypeId: ids.products! };
      expect(fields.filter((f) => specApplies(f, valves)).map((f) => f.key)).toEqual([
        'flow',
        'note',
      ]);
      // Back to pumps: the value is still there.
      await save({ categoryId: ids.pumps!, specs: moved.specs });
      expect((await getItem(db, item.id)).specs[ids.material!]).toEqual({ options: [ids.brass] });
    });

    it('keeps the brand when the brand dictionary is switched off', async () => {
      const item = await draft();
      const save = (brandId: string | null) =>
        saveItem(
          ctx,
          item.id,
          'en',
          content({ slug: item.slug, shared: shared({ brandId, model: String(brandId) }) }),
          actor,
        );
      await save(ids.acme!);
      await setBrandsEnabled(db, false, actor);
      try {
        // The form has no brand field now and submits none.
        await save(null);
        expect((await getItem(db, item.id)).brandId).toBe(ids.acme);
      } finally {
        await setBrandsEnabled(db, true, actor);
      }
      await save(null);
      expect((await getItem(db, item.id)).brandId).toBeNull();
    });

    it('refuses a save of something changed since it was opened', async () => {
      const item = await draft();
      const opened = await getItemTranslation(db, item.id, 'en');
      const openedShared = await getItem(db, item.id);
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ slug: item.slug, name: 'Changed', shared: shared({ model: 'M-2' }) }),
        actor,
      );
      expect(
        await refused(
          saveItem(ctx, item.id, 'en', content({ slug: item.slug }), actor, {
            version: opened.updatedAt.toISOString(),
          }),
        ),
      ).toMatchObject({ code: 'edit_conflict' });
      const now = await getItemTranslation(db, item.id, 'en');
      expect(
        await refused(
          saveItem(
            ctx,
            item.id,
            'en',
            content({ slug: item.slug, name: 'Changed', shared: shared({ model: 'M-3' }) }),
            actor,
            {
              version: now.updatedAt.toISOString(),
              sharedVersion: openedShared.updatedAt.toISOString(),
            },
          ),
        ),
      ).toMatchObject({ code: 'edit_conflict' });
    });
  });

  describe('working copies and publishing', () => {
    it('publishes a draft, sets the dates once and stores a snapshot', async () => {
      const item = await draft();
      const result = await saveItem(
        ctx,
        item.id,
        'en',
        content({ slug: item.slug, shared: shared({ model: 'M-1' }) }),
        actor,
        { status: 'publish' },
      );
      expect(result.status).toBe('published');
      const row = await live(item.id);
      expect(row.status).toBe('published');
      expect(row.publishedAt).toBeInstanceOf(Date);
      expect(row.modifiedAt).toBeInstanceOf(Date);
      const revisions = await itemRevisions(db, item.id, 'en');
      expect(revisions).toMatchObject([{ title: 'Pump A', slug: item.slug }]);
      expect((await audits('catalog.item_publish', item.id))[0]?.details).toMatchObject({
        locale: 'en',
        from: 'draft',
        to: 'published',
        revisionId: revisions[0]!.id,
      });
      // Nothing is left to publish.
      expect(await refused(publishItem(db, item.id, 'en', actor))).toMatchObject({
        code: 'no_changes',
      });
    });

    it('keeps the live version while a published language is edited, until it is published', async () => {
      const item = await published({ model: 'M-1', specs: { [ids.flow!]: { num: 1 } } });
      const firstPublished = (await live(item.id)).publishedAt;
      const result = await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Renamed',
          slug: `${item.slug}-new`,
          shared: shared({ model: 'M-2', gallery: [imageId], specs: { [ids.flow!]: { num: 2 } } }),
        }),
        actor,
      );
      expect(result).toMatchObject({ status: 'published', workingCopy: true, slugChanged: true });
      // Live: unchanged.
      expect(await live(item.id)).toMatchObject({ name: 'Live', slug: item.slug });
      expect(await liveItem(item.id)).toMatchObject({ model: 'M-1', gallery: [] });
      expect(await liveSpecs(item.id)).toEqual(['flow  1']);
      // The editor shows the working copies.
      expect(await getItemTranslation(db, item.id, 'en')).toMatchObject({
        name: 'Renamed',
        workingCopy: { status: 'draft' },
      });
      expect(await getItem(db, item.id)).toMatchObject({
        model: 'M-2',
        sharedCopy: { status: 'draft' },
        translations: [{ copy: 'draft' }],
      });
      // Media of the working copy cannot be deleted either.
      expect(await usages(imageId)).toContain('gallery  og');
      // Another item cannot take the slug the working copy claims.
      const other = await draft();
      expect(
        await refused(saveItem(ctx, other.id, 'en', content({ slug: `${item.slug}-new` }), actor)),
      ).toMatchObject({ code: 'slug_taken', details: { title: 'Renamed' } });

      // Review, then publication.
      expect(await changeItemStatus(db, item.id, 'en', 'submit', actor)).toBe('published');
      expect((await getItem(db, item.id)).translations[0]?.copy).toBe('in_review');
      expect(
        (await listItems(db, { locale: 'en', status: 'in_review' })).items.map((i) => i.id),
      ).toContain(item.id);
      await publishItem(db, item.id, 'en', actor);
      expect(await live(item.id)).toMatchObject({
        name: 'Renamed',
        slug: `${item.slug}-new`,
        publishedAt: firstPublished,
      });
      expect(await liveItem(item.id)).toMatchObject({ model: 'M-2', gallery: [imageId] });
      expect(await liveSpecs(item.id)).toEqual(['flow  2']);
      expect(await getItem(db, item.id)).toMatchObject({ sharedCopy: null });
      expect((await revisionCounts(db, 'catalog_item', item.id)).get('en')).toBe(2);
      // The address changed while live: logged now, redirected from item 4 on.
      expect((await audits('catalog.slug_change', item.id))[0]?.details).toMatchObject({
        from: item.slug,
        to: `${item.slug}-new`,
      });
    });

    it('asks before shared changes reach another published language', async () => {
      const item = await published({}, true);
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ name: 'Live', slug: item.slug, shared: shared({ model: 'M-9' }) }),
        actor,
      );
      expect(await refused(publishItem(db, item.id, 'en', actor))).toMatchObject({
        code: 'shared_confirm',
        details: { locales: ['zh-CN'] },
      });
      expect((await liveItem(item.id)).model).toBe('');
      const before = (await live(item.id, 'zh-CN')).modifiedAt!;
      await publishItem(db, item.id, 'en', actor, { confirmShared: ['zh-CN'] });
      expect((await liveItem(item.id)).model).toBe('M-9');
      // The other language's live content changed with the shared fields.
      expect((await live(item.id, 'zh-CN')).modifiedAt!.getTime()).toBeGreaterThan(
        before.getTime(),
      );
    });

    it('discards the unpublished changes and frees what they held', async () => {
      const item = await published();
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ name: 'Other', slug: item.slug, shared: shared({ gallery: [otherImageId] }) }),
        actor,
      );
      const held = (await usagesOf(db, otherImageId)).filter((u) => u.targetId === item.id);
      expect(held).toHaveLength(1);
      await discardItemCopy(db, item.id, 'en', actor);
      expect(await getItemTranslation(db, item.id, 'en')).toMatchObject({
        name: 'Live',
        workingCopy: null,
      });
      expect((await getItem(db, item.id)).sharedCopy).toBeNull();
      expect((await usagesOf(db, otherImageId)).filter((u) => u.targetId === item.id)).toEqual([]);
      expect(await refused(discardItemCopy(db, item.id, 'en', actor))).toMatchObject({
        code: 'no_changes',
      });
    });

    it('takes a language offline and brings it back', async () => {
      const item = await published();
      expect(await changeItemStatus(db, item.id, 'en', 'unpublish', actor)).toBe('unpublished');
      expect((await live(item.id)).unpublishedAt).toBeInstanceOf(Date);
      expect((await audits('catalog.item_unpublish', item.id)).length).toBe(1);
      expect(await refused(changeItemStatus(db, item.id, 'en', 'unpublish', actor))).toMatchObject({
        code: 'invalid_status',
      });
      expect(await changeItemStatus(db, item.id, 'en', 'publish', actor)).toBe('published');
    });

    it('publishes a language only while the category exists in it', async () => {
      // An item's address has the category's slug of the language in it (chapter 16).
      const gaskets = await createCategory(
        db,
        { typeId: ids.products!, locale: 'en', name: 'Gaskets', slug: 'gaskets' },
        actor,
      );
      const item = await draft('Gasket', gaskets);
      await createItemTranslation(
        ctx,
        item.id,
        { locale: 'zh-CN', name: '垫片', slug: item.slug },
        actor,
      );
      const missing = { code: 'category_language', details: { locales: ['zh-CN'] } };
      expect(await refused(publishItem(db, item.id, 'zh-CN', actor))).toMatchObject({
        ...missing,
        details: { fields: ['categoryId'], locales: ['zh-CN'] },
      });
      expect((await live(item.id, 'zh-CN')).status).toBe('draft');
      // Scheduling is refused at once, not only at its time.
      const q = recordingQueue();
      expect(
        await refused(
          saveItem(ctx, item.id, 'zh-CN', content({ name: '垫片', slug: item.slug }), actor, {
            schedule: { at: inMinutes(10), queue: q.queue },
          }),
        ),
      ).toMatchObject(missing);
      expect(q.sent).toEqual([]);
      // English is there.
      await publishItem(db, item.id, 'en', actor);

      // A publication cannot move a live item into a category that lacks one of its languages.
      const both = await published({}, true);
      await saveItem(
        ctx,
        both.id,
        'en',
        content({ name: 'Live', slug: both.slug, shared: shared({ categoryId: gaskets }) }),
        actor,
      );
      expect(
        await refused(publishItem(db, both.id, 'en', actor, { confirmShared: 'all' })),
      ).toMatchObject(missing);
      expect((await liveItem(both.id)).categoryId).toBe(ids.pumps);

      // Once the category has the language, both publications go through…
      await db.insert(schema.categoriesTranslations).values({
        entityId: gaskets,
        locale: 'zh-CN',
        name: '垫片',
        slug: 'gaskets',
        seo: emptySeo(),
      });
      await publishItem(db, item.id, 'zh-CN', actor);
      await publishItem(db, both.id, 'en', actor, { confirmShared: 'all' });
      expect((await liveItem(both.id)).categoryId).toBe(gaskets);
      // …and the category keeps the language while items are live in it.
      expect(await refused(deleteCategoryTranslation(db, gaskets, 'zh-CN', actor))).toMatchObject({
        code: 'has_live_items',
        details: { count: 2 },
      });
      await changeItemStatus(db, item.id, 'zh-CN', 'unpublish', actor);
      await changeItemStatus(db, both.id, 'zh-CN', 'unpublish', actor);
      await deleteCategoryTranslation(db, gaskets, 'zh-CN', actor);
      // Offline languages do not hold it; they cannot come back until it is there again.
      expect(await refused(changeItemStatus(db, item.id, 'zh-CN', 'publish', actor))).toMatchObject(
        missing,
      );
    });

    it('refuses stale saves, discards and rollbacks of a working copy, and withdraws a review', async () => {
      const item = await published();
      const [revision] = await itemRevisions(db, item.id, 'en');
      await saveItem(ctx, item.id, 'en', content({ name: 'One', slug: item.slug }), actor);
      const opened = await getItemTranslation(db, item.id, 'en');
      const openedShared = await getItem(db, item.id);
      // Someone else saves the language and the shared fields.
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ name: 'Two', slug: item.slug, shared: shared({ model: 'M-2' }) }),
        actor,
      );
      const version = opened.updatedAt.toISOString();
      const sharedVersion = openedShared.updatedAt.toISOString();
      const conflict = { code: 'edit_conflict' };
      expect(
        await refused(
          saveItem(ctx, item.id, 'en', content({ name: 'Mine', slug: item.slug }), actor, {
            version,
          }),
        ),
      ).toMatchObject(conflict);
      expect(await refused(discardItemCopy(db, item.id, 'en', actor, { version }))).toMatchObject(
        conflict,
      );
      expect(
        await refused(discardItemCopy(db, item.id, 'en', actor, { sharedVersion })),
      ).toMatchObject(conflict);
      expect(
        await refused(rollbackItem(ctx, item.id, 'en', revision!.id, actor, { version })),
      ).toMatchObject(conflict);
      expect(
        await refused(rollbackItem(ctx, item.id, 'en', revision!.id, actor, { sharedVersion })),
      ).toMatchObject(conflict);
      // Nothing of it happened.
      expect(await getItemTranslation(db, item.id, 'en')).toMatchObject({ name: 'Two' });
      expect(await getItem(db, item.id)).toMatchObject({ model: 'M-2' });

      // A review of the working copies can be taken back.
      await changeItemStatus(db, item.id, 'en', 'submit', actor);
      expect(await changeItemStatus(db, item.id, 'en', 'withdraw', actor)).toBe('published');
      expect(await getItem(db, item.id)).toMatchObject({
        sharedCopy: { status: 'draft' },
        translations: [{ copy: 'draft' }],
      });
      expect((await audits('catalog.item_status', item.id))[0]?.details).toMatchObject({
        from: 'in_review',
        to: 'draft',
        workingCopy: true,
      });
      expect(await refused(changeItemStatus(db, item.id, 'en', 'withdraw', actor))).toMatchObject({
        code: 'invalid_status',
      });
    });

    it('checks the slug again when a working copy is published', async () => {
      const item = await published();
      const wanted = `${item.slug}-moved`;
      await saveItem(ctx, item.id, 'en', content({ name: 'Live', slug: wanted }), actor);
      // Another item got the slug meanwhile (saves refuse this; a race or an import can not).
      const other = await draft();
      const t = schema.catalogItemsTranslations;
      await db.update(t).set({ slug: wanted }).where(eq(t.entityId, other.id));
      expect(await refused(publishItem(db, item.id, 'en', actor))).toMatchObject({
        code: 'slug_taken',
      });
      expect((await live(item.id)).slug).toBe(item.slug);
    });

    it('leaves out what was deleted since the working copy was saved', async () => {
      const item = await published();
      const related = await draft('Related');
      const [option] = await db
        .insert(schema.specOptions)
        .values({ specId: ids.ports!, key: 'drain', label: { en: 'Drain' } })
        .returning({ id: schema.specOptions.id });
      const [brand] = await db
        .insert(schema.brands)
        .values({ key: 'gone', name: { en: 'Gone' } })
        .returning({ id: schema.brands.id });
      await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Live',
          slug: item.slug,
          shared: shared({
            brandId: brand!.id,
            relatedIds: [related.id],
            specs: { [ids.ports!]: { options: [option!.id, ids.inlet!] } },
          }),
        }),
        actor,
      );
      // Deleted behind the working copy's back (the admin pages refuse this; a race can not).
      await deleteItem(db, related.id, actor);
      await db.delete(schema.specOptions).where(eq(schema.specOptions.id, option!.id));
      await db.delete(schema.brands).where(eq(schema.brands.id, brand!.id));
      await publishItem(db, item.id, 'en', actor);
      expect(await getItem(db, item.id)).toMatchObject({
        brandId: null,
        relatedIds: [],
        specs: { [ids.ports!]: { options: [ids.inlet] } },
      });
    });
  });

  describe('versions', () => {
    it('loads a snapshot into the working copy without touching the live version', async () => {
      const item = await published({ model: 'M-1', specs: { [ids.flow!]: { num: 1 } } });
      const [first] = await itemRevisions(db, item.id, 'en');
      await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Second',
          slug: item.slug,
          shared: shared({ model: 'M-2', specs: { [ids.flow!]: { num: 2 } } }),
        }),
        actor,
        { status: 'publish' },
      );
      const revision = await getItemRevision(db, item.id, 'en', first!.id);
      expect(revision.content.name).toBe('Live');
      expect(revision.shared.model).toBe('M-1');
      expect(revision.changed.sort()).toEqual(['model', 'name', 'specs']);

      const result = await rollbackItem(ctx, item.id, 'en', first!.id, actor);
      expect(result.workingCopy).toBe(true);
      expect(await live(item.id)).toMatchObject({ name: 'Second' });
      expect((await liveItem(item.id)).model).toBe('M-2');
      expect(await getItemTranslation(db, item.id, 'en')).toMatchObject({
        name: 'Live',
        workingCopy: { status: 'draft' },
      });
      expect(await getItem(db, item.id)).toMatchObject({
        model: 'M-1',
        specs: { [ids.flow!]: { num: 1 } },
      });
      expect((await audits('catalog.item_rollback', item.id))[0]?.details).toMatchObject({
        revisionId: first!.id,
      });
      expect(await refused(rollbackItem(ctx, item.id, 'en', actor.id, actor))).toMatchObject({
        code: 'revision_not_found',
      });
    });
  });

  describe('versions of things deleted since', () => {
    it('loads a snapshot without the brand, related item, spec and option deleted since', async () => {
      const related = await draft('Related');
      const [spec] = await db
        .insert(schema.specDefinitions)
        .values({ key: 'weight', name: { en: 'Weight' }, unit: 'kg', type: 'number' })
        .returning({ id: schema.specDefinitions.id });
      await db.insert(schema.specScopes).values({ specId: spec!.id, categoryId: ids.pumps! });
      const [option] = await db
        .insert(schema.specOptions)
        .values({ specId: ids.ports!, key: 'vent', label: { en: 'Vent' } })
        .returning({ id: schema.specOptions.id });
      const [brand] = await db
        .insert(schema.brands)
        .values({ key: 'bygone', name: { en: 'Bygone' } })
        .returning({ id: schema.brands.id });
      const item = await published({
        brandId: brand!.id,
        relatedIds: [related.id],
        specs: {
          [ids.flow!]: { num: 1 },
          [spec!.id]: { num: 5 },
          [ids.ports!]: { options: [option!.id, ids.inlet!] },
        },
      });
      const [first] = await itemRevisions(db, item.id, 'en');
      // A second version without them, so nothing live uses them; then they are deleted.
      await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Live',
          slug: item.slug,
          shared: shared({ specs: { [ids.flow!]: { num: 2 } } }),
        }),
        actor,
        { status: 'publish' },
      );
      await deleteItem(db, related.id, actor);
      await db.delete(schema.specOptions).where(eq(schema.specOptions.id, option!.id));
      await db.delete(schema.specDefinitions).where(eq(schema.specDefinitions.id, spec!.id));
      await db.delete(schema.brands).where(eq(schema.brands.id, brand!.id));

      // The snapshot still names all four; the comparison shows it as stored.
      expect((await getItemRevision(db, item.id, 'en', first!.id)).shared).toMatchObject({
        brandId: brand!.id,
        relatedIds: [related.id],
      });
      const result = await rollbackItem(ctx, item.id, 'en', first!.id, actor);
      expect(result.workingCopy).toBe(true);
      const loaded = await getItem(db, item.id);
      expect(loaded).toMatchObject({
        brandId: null,
        relatedIds: [],
        sharedCopy: { status: 'draft' },
      });
      // What still exists came back: the flow of then, and the option that is left.
      expect(loaded.specs).toEqual({
        [ids.flow!]: { num: 1 },
        [ids.ports!]: { options: [ids.inlet] },
      });
      // The live version is untouched until the working copy is published.
      expect(await liveSpecs(item.id)).toEqual(['flow  2']);
      await publishItem(db, item.id, 'en', actor);
      expect(await liveSpecs(item.id)).toEqual(['flow  1', 'ports  inlet option']);
      expect(await liveItem(item.id)).toMatchObject({ brandId: null });
    });
  });

  describe('scheduled publishing', () => {
    const run = (job: { id: string; scheduleId: string }) =>
      runScheduledPublication(db, {
        id: job.id,
        data: { scheduleId: job.scheduleId },
        retryCount: 0,
      });

    it('publishes an item at its time through the one publish path', async () => {
      const q = recordingQueue();
      const item = await draft('Soon');
      const at = inMinutes(30);
      const result = await saveItem(
        ctx,
        item.id,
        'en',
        content({ name: 'Soon', slug: item.slug }),
        actor,
        { schedule: { at, queue: q.queue } },
      );
      expect(result.scheduledAt).toEqual(at);
      expect((await getItemTranslation(db, item.id, 'en')).schedule).toMatchObject({
        status: 'scheduled',
      });
      expect(
        (await listItems(db, { locale: 'en', status: 'scheduled' })).items.map((i) => i.id),
      ).toContain(item.id);
      expect((await live(item.id)).status).toBe('draft');

      expect(await run(q.last())).toBe('published');
      expect((await live(item.id)).status).toBe('published');
      expect((await audits('catalog.item_publish', item.id))[0]?.details).toMatchObject({
        scheduled: { at: at.toISOString() },
      });
      // The job again: stale, nothing happens.
      expect(await run(q.last())).toBe('stale');
    });

    it('refuses a time that is not ahead, and cancels on request', async () => {
      const q = recordingQueue();
      const item = await draft();
      expect(
        await refused(
          saveItem(ctx, item.id, 'en', content({ slug: item.slug }), actor, {
            schedule: { at: new Date(), queue: q.queue },
          }),
        ),
      ).toMatchObject({ code: 'schedule_past' });
      await saveItem(ctx, item.id, 'en', content({ slug: item.slug }), actor, {
        schedule: { at: inMinutes(10), queue: q.queue },
      });
      await unscheduleItem(db, q.queue, item.id, 'en', actor);
      expect(q.cancelled).toEqual([q.last().id]);
      expect((await getItemTranslation(db, item.id, 'en')).schedule).toBeNull();
      expect(await run(q.last())).toBe('stale');
      expect(await refused(unscheduleItem(db, q.queue, item.id, 'en', actor))).toMatchObject({
        code: 'not_scheduled',
      });
    });

    it('records a refused publication and keeps the item as it was', async () => {
      const q = recordingQueue();
      const item = await published({}, true);
      // Shared changes that would reach Chinese, confirmed by nobody at the time: an editor
      // publishes Chinese after the schedule was made.
      await changeItemStatus(db, item.id, 'zh-CN', 'unpublish', actor);
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ name: 'Live', slug: item.slug, shared: shared({ model: 'Later' }) }),
        actor,
        { schedule: { at: inMinutes(10), queue: q.queue } },
      );
      await changeItemStatus(db, item.id, 'zh-CN', 'publish', actor, { confirmShared: 'all' });
      // That publication took the shared changes live; make new ones.
      await saveItem(
        ctx,
        item.id,
        'zh-CN',
        content({ name: '在线', slug: item.slug, shared: shared({ model: 'Even later' }) }),
        actor,
      );
      expect(await run(q.last())).toBe('failed');
      expect((await getItemTranslation(db, item.id, 'en')).schedule).toMatchObject({
        status: 'failed',
        error: 'shared_confirm',
      });
      expect((await liveItem(item.id)).model).toBe('Later');
      expect((await audits('catalog.schedule_fail', item.id))[0]?.details).toMatchObject({
        error: 'shared_confirm',
      });
    });

    it('refuses to publish for an account that may no longer publish', async () => {
      const q = recordingQueue();
      const [editorRole] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(eq(schema.roles.key, 'editor'));
      const writerRole = await createRole(db, {
        key: 'catalog-writer',
        name: 'Writer',
        permissions: ['catalog.edit'],
      });
      const author = await createUser(db, {
        email: 'demoted@example.com',
        displayName: 'Demoted',
        password: 'a third long password',
        roleId: editorRole!.id,
        locale: 'en',
      });
      const item = await draft();
      await saveItem(
        ctx,
        item.id,
        'en',
        content({ slug: item.slug }),
        { id: author, ip: '' },
        {
          schedule: { at: inMinutes(5), queue: q.queue },
        },
      );
      await db.update(schema.users).set({ roleId: writerRole }).where(eq(schema.users.id, author));
      expect(await run(q.last())).toBe('failed');
      expect((await live(item.id)).status).toBe('draft');
      expect((await getItemTranslation(db, item.id, 'en')).schedule).toMatchObject({
        status: 'failed',
        error: 'not_allowed',
      });
    });
  });

  describe('copying', () => {
    it('copies an item into another catalog type as drafts, with what still applies', async () => {
      const related = await draft('Related');
      const item = await published(
        {
          model: 'PA-7',
          brandId: ids.acme!,
          gallery: [imageId],
          downloads: [{ mediaId: pdfId, title: { en: 'Sheet' } }],
          relatedIds: [related.id],
          specs: {
            [ids.flow!]: { num: 7 },
            [ids.note!]: { text: { en: 'Sturdy' } },
            [ids.material!]: { options: [ids.steel!] },
          },
        },
        true,
      );
      // An unpublished edit: the copy takes what the editor shows.
      await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Edited',
          slug: item.slug,
          seo: {
            summary: 'The sturdy one.',
            canonical: 'https://www.example.com/en/products/pumps/the-original',
          },
        }),
        actor,
      );

      const copyId = await copyItem(ctx, item.id, { categoryId: ids.repairs! }, actor);
      // The SEO texts come along; the canonical URL does not: it would point at the original.
      expect((await getItemTranslation(db, copyId, 'en')).seo).toMatchObject({
        summary: 'The sturdy one.',
        canonical: '',
      });
      const copy = await getItem(db, copyId);
      expect(copy).toMatchObject({
        categoryId: ids.repairs,
        catalogTypeId: ids.services,
        model: 'PA-7',
        brandId: ids.acme,
        gallery: [imageId],
        downloads: [{ mediaId: pdfId, title: { en: 'Sheet' } }],
        relatedIds: [],
        sharedCopy: null,
      });
      // Only the note applies to services.
      expect(copy.specs).toEqual({ [ids.note!]: { text: { en: 'Sturdy' } } });
      expect(copy.translations).toMatchObject([
        { locale: 'en', status: 'draft', name: 'Edited', slug: `${item.slug}-2`, copy: null },
        { locale: 'zh-CN', status: 'draft', name: '在线', slug: `${item.slug}-2`, copy: null },
      ]);
      expect(await itemRevisions(db, copyId, 'en')).toEqual([]);
      expect((await audits('catalog.item_copy', copyId))[0]?.details).toMatchObject({
        from: item.id,
        categoryId: ids.repairs,
      });
      // Independent afterwards.
      await deleteItem(db, copyId, actor);
      expect((await getItem(db, item.id)).model).toBe('PA-7');
      // Not into a catalog type that is switched off.
      expect(
        (await refused(copyItem(ctx, item.id, { categoryId: ids.old! }, actor))).details.fields,
      ).toEqual(['categoryId']);
    });
  });

  describe('lists and pickers', () => {
    it('filters by language, status, category, type and text', async () => {
      const item = await draft('Zebra valve', ids.valves!);
      await saveItem(
        ctx,
        item.id,
        'en',
        content({
          name: 'Zebra valve',
          slug: item.slug,
          shared: shared({ categoryId: ids.valves!, model: 'ZV-42' }),
        }),
        actor,
      );
      const list = (filter: Partial<Parameters<typeof listItems>[1]>) =>
        listItems(db, { locale: 'en', ...filter }).then((r) => r.items.map((i) => i.id));
      expect(await list({ categoryId: ids.valves! })).toEqual([item.id]);
      expect(await list({ query: 'zv-4' })).toEqual([item.id]);
      expect(await list({ query: 'ZEBRA', status: 'draft' })).toEqual([item.id]);
      expect(await list({ query: 'zebra', status: 'published' })).toEqual([]);
      expect(await list({ query: 'zebra', catalogTypeId: ids.services! })).toEqual([]);
      expect(await list({ categoryId: 'nope' })).toEqual([]);
      const missing = await listItems(db, { locale: 'zh-CN', status: 'missing', query: 'zebra' });
      expect(missing.items).toMatchObject([{ id: item.id, locale: null, name: 'Zebra valve' }]);

      expect(await pickItems(db, { locale: 'zh-CN', query: 'zebra' })).toMatchObject([
        { id: item.id, name: 'Zebra valve', locale: 'en', model: 'ZV-42', status: null },
      ]);
      expect(await pickItems(db, { locale: 'en', query: 'zebra', exceptId: item.id })).toEqual([]);
      expect(await pickItems(db, { locale: 'en', ids: [actor.id, item.id] })).toMatchObject([
        { id: item.id, status: 'draft' },
      ]);
    });
  });

  describe('deleting', () => {
    it('deletes a language but not the last one', async () => {
      const item = await published({}, true);
      await deleteItemTranslation(db, item.id, 'zh-CN', actor);
      expect((await getItem(db, item.id)).translations.map((t) => t.locale)).toEqual(['en']);
      expect((await revisionCounts(db, 'catalog_item', item.id)).get('zh-CN')).toBeUndefined();
      expect(await refused(deleteItemTranslation(db, item.id, 'en', actor))).toMatchObject({
        code: 'last_translation',
      });
    });

    it('deletes an item with its history, usages and the relations that point at it', async () => {
      const item = await published({ gallery: [otherImageId], specs: { [ids.flow!]: { num: 1 } } });
      const other = await draft();
      await saveItem(
        ctx,
        other.id,
        'en',
        content({ slug: other.slug, shared: shared({ relatedIds: [item.id] }) }),
        actor,
      );
      await deleteItem(db, item.id, actor);
      expect(await refused(getItem(db, item.id))).toMatchObject({ code: 'not_found' });
      expect((await getItem(db, other.id)).relatedIds).toEqual([]);
      expect((await usagesOf(db, otherImageId)).filter((u) => u.targetId === item.id)).toEqual([]);
      expect((await revisionCounts(db, 'catalog_item', item.id)).size).toBe(0);
      expect((await audits('catalog.item_delete', item.id))[0]?.details).toMatchObject({
        versions: [{ locale: 'en', status: 'published' }],
      });
    });
  });
});
