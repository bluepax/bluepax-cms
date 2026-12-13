// The brand dictionary (docs/spec/README.md chapter 4; docs/adr/0037): brands with a key that
// never changes, a name per content language, a logo and an order, and the switch that turns
// the whole dictionary off. A brand that catalog items use cannot be deleted.
import { schema, type Database, type Executor } from '@bluepax/db';
import { CATALOG_BRANDS_MAX } from '@bluepax/presets';
import { and, asc, count, eq, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { clearMediaUsages, type MediaContext, type UsageTarget } from '../media/library.ts';
import { integer, localizedText, text } from '../site/forms.ts';
import { contentLanguages } from '../site/settings.ts';
import { mergeLocalized } from '../site/values.ts';
import { prepareMedia, writeUsages, type Actor, type MediaUse } from './common.ts';
import { CatalogError } from './errors.ts';
import {
  catalogKey,
  catalogName,
  isId,
  lockDefinitions,
  parseFields,
  requireId,
  requirePrimary,
  sortOrder,
} from './types.ts';

const brandFields = z.object({ name: catalogName, logo: z.uuid().nullable(), sortOrder });
const newBrandFields = brandFields.extend({ key: catalogKey });

export type BrandUpdate = z.input<typeof brandFields>;
export type BrandInput = z.input<typeof newBrandFields>;
export type BrandRow = typeof schema.brands.$inferSelect;

/** What the brand form holds; the key only matters when the brand is created. */
export function brandInput(form: FormData, languages: readonly string[]): BrandInput {
  return {
    key: text(form, 'key'),
    name: localizedText(form, 'name', languages),
    logo: text(form, 'logo') || null,
    sortOrder: integer(form, 'sortOrder'),
  };
}

const usageTarget = (brandId: string): UsageTarget => ({
  module: 'catalog',
  targetType: 'brand',
  targetId: brandId,
});

function logoUses(logo: string | null): MediaUse[] {
  return logo ? [{ ref: { mediaId: logo, field: 'logo', kind: 'image' }, formField: 'logo' }] : [];
}

// ---------------------------------------------------------------------------------------------
// The switch

const SETTINGS_KEY = 'catalog';

/** Whether catalog items have a brand; on until someone switches the dictionary off. */
export async function brandsEnabled(db: Executor): Promise<boolean> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, SETTINGS_KEY));
  return (row?.value as { brandsEnabled?: unknown } | undefined)?.brandsEnabled !== false;
}

/** Switches the brand dictionary on or off. Brands and the items' brands are kept either way. */
export async function setBrandsEnabled(
  db: Database,
  enabled: boolean,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:catalog:settings'))`);
    const [row] = await tx
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, SETTINGS_KEY));
    const before = (row?.value ?? {}) as Record<string, unknown>;
    if ((before.brandsEnabled !== false) === enabled) return;
    const value = { ...before, brandsEnabled: enabled };
    await tx
      .insert(schema.settings)
      .values({ key: SETTINGS_KEY, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
    await audit(tx, {
      action: 'catalog.brands_switch',
      actorId: actor.id,
      targetType: 'settings',
      targetId: SETTINGS_KEY,
      details: { enabled },
      ip: actor.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Brands

const brandOrder = [asc(schema.brands.sortOrder), asc(schema.brands.createdAt)] as const;

/** Every brand in its order, with how many live items carry it. */
export async function listBrands(db: Executor): Promise<(BrandRow & { items: number })[]> {
  const brands = await db
    .select()
    .from(schema.brands)
    .orderBy(...brandOrder);
  const items = await db
    .select({ id: schema.catalogItems.brandId, n: count() })
    .from(schema.catalogItems)
    .where(isNotNull(schema.catalogItems.brandId))
    .groupBy(schema.catalogItems.brandId);
  return brands.map((brand) => ({
    ...brand,
    items: items.find((row) => row.id === brand.id)?.n ?? 0,
  }));
}

export async function getBrand(db: Executor, id: string): Promise<BrandRow | null> {
  if (!isId(id)) return null;
  const [row] = await db.select().from(schema.brands).where(eq(schema.brands.id, id));
  return row ?? null;
}

/**
 * How many catalog items use a brand: live ones and those whose working copy of the shared
 * fields names it (docs/adr/0020). Version snapshots do not count.
 */
export async function brandUses(db: Executor, id: string): Promise<number> {
  const live = await db
    .select({ id: schema.catalogItems.id })
    .from(schema.catalogItems)
    .where(eq(schema.catalogItems.brandId, id));
  const copies = await db
    .select({ id: schema.drafts.entityId })
    .from(schema.drafts)
    .where(
      and(
        eq(schema.drafts.entityType, 'catalog_item'),
        eq(schema.drafts.locale, ''),
        sql`${schema.drafts.content} ->> 'brandId' = ${id}`,
      ),
    );
  return new Set([...live, ...copies].map((row) => row.id)).size;
}

/** Creates a brand; the key must be free (`key_taken`) and the limit not reached. */
export async function createBrand(
  media: MediaContext,
  input: BrandInput,
  actor: Actor,
): Promise<string> {
  const value = parseFields(newBrandFields, input);
  const uses = logoUses(value.logo);
  await prepareMedia(media, uses);
  return media.db.transaction(async (tx) => {
    requirePrimary('name', value.name, (await contentLanguages(tx)).primary);
    await lockDefinitions(tx, 'brands');
    const [taken] = await tx
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(eq(schema.brands.key, value.key));
    if (taken) throw new CatalogError('key_taken', { fields: ['key'] });
    const [total] = await tx.select({ n: count() }).from(schema.brands);
    if ((total?.n ?? 0) >= CATALOG_BRANDS_MAX) throw new CatalogError('too_many');
    const [row] = await tx.insert(schema.brands).values(value).returning({ id: schema.brands.id });
    await writeUsages(tx, usageTarget(row!.id), uses);
    await audit(tx, {
      action: 'catalog.brand_create',
      actorId: actor.id,
      targetType: 'brand',
      targetId: row!.id,
      details: { key: value.key, name: value.name },
      ip: actor.ip,
    });
    return row!.id;
  });
}

/** Changes the names, the logo and the order; the key stays. */
export async function updateBrand(
  media: MediaContext,
  id: string,
  input: BrandUpdate,
  actor: Actor,
): Promise<void> {
  requireId(id);
  const value = parseFields(brandFields, input);
  const uses = logoUses(value.logo);
  await prepareMedia(media, uses);
  await media.db.transaction(async (tx) => {
    const { codes, primary } = await contentLanguages(tx);
    requirePrimary('name', value.name, primary);
    const [before] = await tx
      .select()
      .from(schema.brands)
      .where(eq(schema.brands.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    await tx
      .update(schema.brands)
      .set({
        name: mergeLocalized(before.name, value.name, codes),
        logo: value.logo,
        sortOrder: value.sortOrder,
        updatedAt: sql`now()`,
      })
      .where(eq(schema.brands.id, id));
    await writeUsages(tx, usageTarget(id), uses);
    await audit(tx, {
      action: 'catalog.brand_update',
      actorId: actor.id,
      targetType: 'brand',
      targetId: id,
      details: { key: before.key },
      ip: actor.ip,
    });
  });
}

/** Deletes a brand. Refused while catalog items use it (`in_use` with their number). */
export async function deleteBrand(db: Database, id: string, actor: Actor): Promise<void> {
  requireId(id);
  await db.transaction(async (tx) => {
    // The lock also holds back an item that is being saved with the brand.
    const [before] = await tx
      .select()
      .from(schema.brands)
      .where(eq(schema.brands.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    const used = await brandUses(tx, id);
    if (used > 0) throw new CatalogError('in_use', { count: used });
    await tx.delete(schema.brands).where(eq(schema.brands.id, id));
    await clearMediaUsages(tx, usageTarget(id));
    await audit(tx, {
      action: 'catalog.brand_delete',
      actorId: actor.id,
      targetType: 'brand',
      targetId: id,
      details: { key: before.key, name: before.name },
      ip: actor.ip,
    });
  });
}
