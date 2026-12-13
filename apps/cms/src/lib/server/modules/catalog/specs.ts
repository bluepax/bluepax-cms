// The spec dictionary (docs/spec/README.md chapter 4, "规格定义"; docs/adr/0037): specs with a
// key and a type that never change, a name per content language, a unit, the switches for
// filters and cards, where they apply (whole catalog types and single categories) and, for enum
// specs, their options. A spec or option that catalog items use cannot be deleted.
import { schema, type Database, type Executor, type Localized } from '@bluepax/db';
import {
  CATALOG_SPEC_OPTIONS_MAX,
  CATALOG_SPEC_TYPES,
  CATALOG_SPECS_MAX,
  CATALOG_UNIT_MAX_LENGTH,
} from '@bluepax/presets';
import { and, asc, count, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { all, checked, integer, localizedText, text } from '../site/forms.ts';
import { contentLanguages } from '../site/settings.ts';
import { mergeLocalized } from '../site/values.ts';
import type { Actor } from './common.ts';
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

const ids = z.array(z.uuid()).max(1000);

const specFields = z.object({
  name: catalogName,
  unit: z.string().trim().max(CATALOG_UNIT_MAX_LENGTH),
  multiple: z.boolean(),
  filterable: z.boolean(),
  onCard: z.boolean(),
  sortOrder,
  /** Catalog types the spec applies to as a whole. */
  scopeTypes: ids,
  /** Single categories the spec applies to. */
  scopeCategories: ids,
});
const newSpecFields = specFields.extend({ key: catalogKey, type: z.enum(CATALOG_SPEC_TYPES) });

const optionFields = z.object({ label: catalogName, sortOrder });
const newOptionFields = optionFields.extend({ key: catalogKey });

export type SpecUpdate = z.input<typeof specFields>;
export type SpecInput = z.input<typeof newSpecFields>;
export type OptionUpdate = z.input<typeof optionFields>;
export type OptionInput = z.input<typeof newOptionFields>;
export type SpecRow = typeof schema.specDefinitions.$inferSelect;
export type OptionRow = typeof schema.specOptions.$inferSelect;

export interface SpecScope {
  /** IDs of the catalog types the spec applies to as a whole. */
  types: string[];
  /** IDs of the single categories it applies to. */
  categories: string[];
}

/** What the spec form holds; key and type only matter when the spec is created. */
export function specInput(form: FormData, languages: readonly string[]): SpecInput {
  return {
    key: text(form, 'key'),
    // The service refuses anything but its three types.
    type: text(form, 'type') as SpecInput['type'],
    name: localizedText(form, 'name', languages),
    unit: text(form, 'unit'),
    multiple: checked(form, 'multiple'),
    filterable: checked(form, 'filterable'),
    onCard: checked(form, 'onCard'),
    sortOrder: integer(form, 'sortOrder'),
    scopeTypes: all(form, 'scopeType'),
    scopeCategories: all(form, 'scopeCategory'),
  };
}

/** What an option form holds; the key only matters when the option is added. */
export function optionInput(form: FormData, languages: readonly string[]): OptionInput {
  return {
    key: text(form, 'key'),
    label: localizedText(form, 'label', languages),
    sortOrder: integer(form, 'sortOrder'),
  };
}

const specOrder = [
  asc(schema.specDefinitions.sortOrder),
  asc(schema.specDefinitions.createdAt),
] as const;
const optionOrder = [asc(schema.specOptions.sortOrder), asc(schema.specOptions.createdAt)] as const;

/** Every spec in its order, with its number of options and what it applies to. */
export async function listSpecs(
  db: Executor,
): Promise<(SpecRow & { options: number; scope: SpecScope })[]> {
  const specs = await db
    .select()
    .from(schema.specDefinitions)
    .orderBy(...specOrder);
  const options = await db
    .select({ id: schema.specOptions.specId, n: count() })
    .from(schema.specOptions)
    .groupBy(schema.specOptions.specId);
  const scopes = await db.select().from(schema.specScopes);
  return specs.map((spec) => ({
    ...spec,
    options: options.find((row) => row.id === spec.id)?.n ?? 0,
    scope: scopeOf(scopes.filter((row) => row.specId === spec.id)),
  }));
}

function scopeOf(rows: readonly (typeof schema.specScopes.$inferSelect)[]): SpecScope {
  return {
    types: rows.flatMap((row) => row.catalogTypeId ?? []),
    categories: rows.flatMap((row) => row.categoryId ?? []),
  };
}

/** A spec with what it applies to and its options in their order. */
export async function getSpec(
  db: Executor,
  id: string,
): Promise<(SpecRow & { scope: SpecScope; options: OptionRow[] }) | null> {
  if (!isId(id)) return null;
  const [spec] = await db
    .select()
    .from(schema.specDefinitions)
    .where(eq(schema.specDefinitions.id, id));
  if (!spec) return null;
  const scopes = await db.select().from(schema.specScopes).where(eq(schema.specScopes.specId, id));
  const options = await db
    .select()
    .from(schema.specOptions)
    .where(eq(schema.specOptions.specId, id))
    .orderBy(...optionOrder);
  return { ...spec, scope: scopeOf(scopes), options };
}

export interface ScopeChoice {
  id: string;
  key: string;
  name: Localized;
  enabled: boolean;
  /** The type's categories, named in the primary language (else in any). */
  categories: { id: string; name: string }[];
}

/** What a spec can apply to: every catalog type with its categories, in their order. */
export async function scopeChoices(db: Executor): Promise<ScopeChoice[]> {
  const { primary } = await contentLanguages(db);
  const types = await db
    .select()
    .from(schema.catalogTypes)
    .orderBy(asc(schema.catalogTypes.sortOrder), asc(schema.catalogTypes.createdAt));
  const categories = await db
    .select({ id: schema.categories.id, typeId: schema.categories.catalogTypeId })
    .from(schema.categories)
    .orderBy(asc(schema.categories.sortOrder), asc(schema.categories.createdAt));
  const names = await db
    .select({
      id: schema.categoriesTranslations.entityId,
      locale: schema.categoriesTranslations.locale,
      name: schema.categoriesTranslations.name,
    })
    .from(schema.categoriesTranslations);
  const nameOf = (id: string) => {
    const own = names.filter((row) => row.id === id);
    return (own.find((row) => row.locale === primary) ?? own[0])?.name ?? '';
  };
  return types.map((type) => ({
    id: type.id,
    key: type.key,
    name: type.name,
    enabled: type.enabled,
    categories: categories
      .filter((category) => category.typeId === type.id)
      .map((category) => ({ id: category.id, name: nameOf(category.id) })),
  }));
}

/**
 * Replaces what a spec applies to. Every type and category must exist; a category whose whole
 * type is ticked needs no row of its own.
 */
async function writeScope(
  tx: Executor,
  specId: string,
  value: { scopeTypes: string[]; scopeCategories: string[] },
): Promise<SpecScope> {
  const types = [...new Set(value.scopeTypes)];
  const wanted = [...new Set(value.scopeCategories)];
  if (types.length > 0) {
    // Key-share locks: a type or category deleted meanwhile waits, then takes its rows along.
    const found = await tx
      .select({ id: schema.catalogTypes.id })
      .from(schema.catalogTypes)
      .where(inArray(schema.catalogTypes.id, types))
      .for('key share');
    if (found.length !== types.length) throw new CatalogError('invalid', { fields: ['scope'] });
  }
  let categories: string[] = [];
  if (wanted.length > 0) {
    const found = await tx
      .select({ id: schema.categories.id, typeId: schema.categories.catalogTypeId })
      .from(schema.categories)
      .where(inArray(schema.categories.id, wanted))
      .for('key share');
    if (found.length !== wanted.length) throw new CatalogError('invalid', { fields: ['scope'] });
    categories = wanted.filter((id) => !types.includes(found.find((row) => row.id === id)!.typeId));
  }
  await tx.delete(schema.specScopes).where(eq(schema.specScopes.specId, specId));
  const rows = [
    ...types.map((catalogTypeId) => ({ specId, catalogTypeId })),
    ...categories.map((categoryId) => ({ specId, categoryId })),
  ];
  if (rows.length > 0) await tx.insert(schema.specScopes).values(rows);
  return { types, categories };
}

/** Creates a spec; the key must be free (`key_taken`) and the limit not reached. */
export async function createSpec(db: Database, input: SpecInput, actor: Actor): Promise<string> {
  const { scopeTypes, scopeCategories, ...value } = parseFields(newSpecFields, input);
  return db.transaction(async (tx) => {
    requirePrimary('name', value.name, (await contentLanguages(tx)).primary);
    await lockDefinitions(tx, 'specs');
    const [taken] = await tx
      .select({ id: schema.specDefinitions.id })
      .from(schema.specDefinitions)
      .where(eq(schema.specDefinitions.key, value.key));
    if (taken) throw new CatalogError('key_taken', { fields: ['key'] });
    const [total] = await tx.select({ n: count() }).from(schema.specDefinitions);
    if ((total?.n ?? 0) >= CATALOG_SPECS_MAX) throw new CatalogError('too_many');
    const [row] = await tx
      .insert(schema.specDefinitions)
      // Only an enum spec can hold several options.
      .values({ ...value, multiple: value.type === 'enum' && value.multiple })
      .returning({ id: schema.specDefinitions.id });
    const scope = await writeScope(tx, row!.id, { scopeTypes, scopeCategories });
    await audit(tx, {
      action: 'catalog.spec_create',
      actorId: actor.id,
      targetType: 'spec',
      targetId: row!.id,
      details: { key: value.key, type: value.type, name: value.name, scope },
      ip: actor.ip,
    });
    return row!.id;
  });
}

/** Items that hold more than one option of a spec, live or in a working copy. */
async function multiOptionItems(tx: Executor, specId: string): Promise<number> {
  const t = schema.catalogItemSpecs;
  const live = await tx
    .select({ id: t.itemId })
    .from(t)
    .where(and(eq(t.specId, specId), isNotNull(t.optionId)))
    .groupBy(t.itemId)
    .having(gt(count(), 1));
  const options = sql`${schema.drafts.content} -> 'specs' -> ${specId}::text -> 'options'`;
  const copies = await tx
    .select({ id: schema.drafts.entityId })
    .from(schema.drafts)
    .where(
      and(
        eq(schema.drafts.entityType, 'catalog_item'),
        eq(schema.drafts.locale, ''),
        sql`case when jsonb_typeof(${options}) = 'array' then jsonb_array_length(${options}) > 1 else false end`,
      ),
    );
  return new Set([...live, ...copies].map((row) => row.id)).size;
}

/**
 * Changes a spec; key and type stay. "Several options" can be switched on at any time, and off
 * only while no item holds more than one option (`in_use` with their number).
 */
export async function updateSpec(
  db: Database,
  id: string,
  input: SpecUpdate,
  actor: Actor,
): Promise<void> {
  requireId(id);
  const { scopeTypes, scopeCategories, ...value } = parseFields(specFields, input);
  await db.transaction(async (tx) => {
    const { codes, primary } = await contentLanguages(tx);
    requirePrimary('name', value.name, primary);
    const [before] = await tx
      .select()
      .from(schema.specDefinitions)
      .where(eq(schema.specDefinitions.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    const multiple = before.type === 'enum' && value.multiple;
    if (before.multiple && !multiple) {
      const items = await multiOptionItems(tx, id);
      if (items > 0) throw new CatalogError('in_use', { fields: ['multiple'], count: items });
    }
    await tx
      .update(schema.specDefinitions)
      .set({
        ...value,
        multiple,
        name: mergeLocalized(before.name, value.name, codes),
        updatedAt: sql`now()`,
      })
      .where(eq(schema.specDefinitions.id, id));
    const scope = await writeScope(tx, id, { scopeTypes, scopeCategories });
    await audit(tx, {
      action: 'catalog.spec_update',
      actorId: actor.id,
      targetType: 'spec',
      targetId: id,
      details: { key: before.key, scope },
      ip: actor.ip,
    });
  });
}

const sharedCopies = and(
  eq(schema.drafts.entityType, 'catalog_item'),
  eq(schema.drafts.locale, ''),
);

/**
 * How many catalog items have a value for a spec: live ones and those whose working copy of the
 * shared fields holds one (docs/adr/0020). Version snapshots do not count.
 */
export async function specUses(db: Executor, id: string): Promise<number> {
  const live = await db
    .selectDistinct({ id: schema.catalogItemSpecs.itemId })
    .from(schema.catalogItemSpecs)
    .where(eq(schema.catalogItemSpecs.specId, id));
  const copies = await db
    .select({ id: schema.drafts.entityId })
    .from(schema.drafts)
    .where(and(sharedCopies, sql`jsonb_exists(${schema.drafts.content} -> 'specs', ${id}::text)`));
  return new Set([...live, ...copies].map((row) => row.id)).size;
}

/** How many catalog items have an option ticked, live or in a working copy. */
export async function optionUses(db: Executor, specId: string, optionId: string): Promise<number> {
  const live = await db
    .selectDistinct({ id: schema.catalogItemSpecs.itemId })
    .from(schema.catalogItemSpecs)
    .where(eq(schema.catalogItemSpecs.optionId, optionId));
  const options = sql`${schema.drafts.content} -> 'specs' -> ${specId}::text -> 'options'`;
  const copies = await db
    .select({ id: schema.drafts.entityId })
    .from(schema.drafts)
    .where(and(sharedCopies, sql`jsonb_exists(${options}, ${optionId}::text)`));
  return new Set([...live, ...copies].map((row) => row.id)).size;
}

/**
 * Deletes a spec with its options and scopes. Refused while catalog items have a value for it
 * (`in_use` with their number).
 */
export async function deleteSpec(db: Database, id: string, actor: Actor): Promise<void> {
  requireId(id);
  await db.transaction(async (tx) => {
    // The lock also holds back an item that is being saved with a value for the spec.
    const [before] = await tx
      .select()
      .from(schema.specDefinitions)
      .where(eq(schema.specDefinitions.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    const used = await specUses(tx, id);
    if (used > 0) throw new CatalogError('in_use', { count: used });
    await tx.delete(schema.specDefinitions).where(eq(schema.specDefinitions.id, id));
    await audit(tx, {
      action: 'catalog.spec_delete',
      actorId: actor.id,
      targetType: 'spec',
      targetId: id,
      details: { key: before.key, type: before.type, name: before.name },
      ip: actor.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Options of an enum spec

/** Adds an option to an enum spec; its key must be free within the spec (`key_taken`). */
export async function addOption(
  db: Database,
  specId: string,
  input: OptionInput,
  actor: Actor,
): Promise<string> {
  requireId(specId);
  const value = parseFields(newOptionFields, input);
  return db.transaction(async (tx) => {
    requirePrimary('label', value.label, (await contentLanguages(tx)).primary);
    // The spec's row lock serialises the additions to it.
    const [spec] = await tx
      .select()
      .from(schema.specDefinitions)
      .where(eq(schema.specDefinitions.id, specId))
      .for('update');
    if (!spec) throw new CatalogError('not_found');
    if (spec.type !== 'enum') throw new CatalogError('invalid', { fields: ['form'] });
    const existing = await tx
      .select({ key: schema.specOptions.key })
      .from(schema.specOptions)
      .where(eq(schema.specOptions.specId, specId));
    if (existing.some((row) => row.key === value.key)) {
      throw new CatalogError('key_taken', { fields: ['key'] });
    }
    if (existing.length >= CATALOG_SPEC_OPTIONS_MAX) throw new CatalogError('too_many');
    const [row] = await tx
      .insert(schema.specOptions)
      .values({ ...value, specId })
      .returning({ id: schema.specOptions.id });
    await audit(tx, {
      action: 'catalog.spec_update',
      actorId: actor.id,
      targetType: 'spec',
      targetId: specId,
      details: { key: spec.key, optionAdded: value.key },
      ip: actor.ip,
    });
    return row!.id;
  });
}

async function lockOption(tx: Executor, optionId: string) {
  const [option] = await tx
    .select()
    .from(schema.specOptions)
    .where(eq(schema.specOptions.id, optionId))
    .for('update');
  if (!option) throw new CatalogError('not_found');
  const [spec] = await tx
    .select({ key: schema.specDefinitions.key })
    .from(schema.specDefinitions)
    .where(eq(schema.specDefinitions.id, option.specId));
  return { option, specKey: spec?.key ?? '' };
}

/** Changes an option's labels and order; its key stays. */
export async function updateOption(
  db: Database,
  optionId: string,
  input: OptionUpdate,
  actor: Actor,
): Promise<void> {
  requireId(optionId);
  const value = parseFields(optionFields, input);
  await db.transaction(async (tx) => {
    const { codes, primary } = await contentLanguages(tx);
    requirePrimary('label', value.label, primary);
    const { option, specKey } = await lockOption(tx, optionId);
    await tx
      .update(schema.specOptions)
      .set({
        label: mergeLocalized(option.label, value.label, codes),
        sortOrder: value.sortOrder,
        updatedAt: sql`now()`,
      })
      .where(eq(schema.specOptions.id, optionId));
    await audit(tx, {
      action: 'catalog.spec_update',
      actorId: actor.id,
      targetType: 'spec',
      targetId: option.specId,
      details: { key: specKey, optionUpdated: option.key },
      ip: actor.ip,
    });
  });
}

/** Deletes an option. Refused while catalog items have it ticked (`in_use` with their number). */
export async function deleteOption(db: Database, optionId: string, actor: Actor): Promise<void> {
  requireId(optionId);
  await db.transaction(async (tx) => {
    const { option, specKey } = await lockOption(tx, optionId);
    const used = await optionUses(tx, option.specId, optionId);
    if (used > 0) throw new CatalogError('in_use', { count: used });
    await tx.delete(schema.specOptions).where(eq(schema.specOptions.id, optionId));
    await audit(tx, {
      action: 'catalog.spec_update',
      actorId: actor.id,
      targetType: 'spec',
      targetId: option.specId,
      details: { key: specKey, optionDeleted: option.key },
      ip: actor.ip,
    });
  });
}
