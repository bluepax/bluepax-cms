// Catalog types (docs/spec/README.md chapter 4; docs/adr/0037): as many as the instance needs,
// each with a key that never changes, a name per content language, an order and a switch. They
// are live once saved. The helpers at the top are shared with the spec and brand dictionaries.
import { schema, type Database, type Executor, type Localized } from '@bluepax/db';
import { CATALOG_NAME_MAX_LENGTH, CATALOG_TYPES_MAX, isCatalogKey } from '@bluepax/presets';
import { asc, count, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { checked, integer, localizedText, text } from '../site/forms.ts';
import { contentLanguages } from '../site/settings.ts';
import { localized, mergeLocalized, sortOrder } from '../site/values.ts';
import type { Actor } from './common.ts';
import { CatalogError } from './errors.ts';

// ---------------------------------------------------------------------------------------------
// Shared by types.ts, specs.ts and brands.ts

/** A key of a type, spec, option or brand (`isCatalogKey`). */
export const catalogKey = z.string().refine(isCatalogKey);
/** A name per content language. */
export const catalogName = localized(CATALOG_NAME_MAX_LENGTH);
export { sortOrder };

/** Parses with a Zod schema; failing fields come back as a CatalogError('invalid'). */
export function parseFields<S extends z.ZodType>(fields: S, input: unknown): z.output<S> {
  const result = fields.safeParse(input);
  if (result.success) return result.data;
  throw new CatalogError('invalid', {
    fields: [...new Set(result.error.issues.map((issue) => issue.path.join('.') || 'form'))],
  });
}

/** A name needs a text in the primary language. */
export function requirePrimary(field: string, value: Localized, primary: string): void {
  if (!value[primary]) throw new CatalogError('invalid', { fields: [`${field}.${primary}`] });
}

/** Ids come from URLs and forms; anything that is not a UUID cannot exist. */
export function isId(id: string): boolean {
  return z.uuid().safeParse(id).success;
}

export function requireId(id: string): void {
  if (!isId(id)) throw new CatalogError('not_found');
}

/**
 * Serialises the creations of one kind of definition, so its limit and the uniqueness of its
 * keys hold between the check and the insert.
 */
export async function lockDefinitions(
  tx: Executor,
  kind: 'types' | 'categories' | 'specs' | 'options' | 'brands',
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`bluepax:catalog:${kind}`}))`);
}

// ---------------------------------------------------------------------------------------------
// Catalog types

const typeFields = z.object({ name: catalogName, sortOrder, enabled: z.boolean() });
const newTypeFields = typeFields.extend({ key: catalogKey });

export type TypeUpdate = z.input<typeof typeFields>;
export type TypeInput = z.input<typeof newTypeFields>;
export type TypeRow = typeof schema.catalogTypes.$inferSelect;

/** What the type form holds; the key only matters when the type is created. */
export function typeInput(form: FormData, languages: readonly string[]): TypeInput {
  return {
    key: text(form, 'key'),
    name: localizedText(form, 'name', languages),
    sortOrder: integer(form, 'sortOrder'),
    enabled: checked(form, 'enabled'),
  };
}

const typeOrder = [asc(schema.catalogTypes.sortOrder), asc(schema.catalogTypes.createdAt)] as const;

/** Every catalog type in its order, with how many categories and items it has. */
export async function listTypes(
  db: Executor,
): Promise<(TypeRow & { categories: number; items: number })[]> {
  const types = await db
    .select()
    .from(schema.catalogTypes)
    .orderBy(...typeOrder);
  const categories = await db
    .select({ id: schema.categories.catalogTypeId, n: count() })
    .from(schema.categories)
    .groupBy(schema.categories.catalogTypeId);
  const items = await db
    .select({ id: schema.catalogItems.catalogTypeId, n: count() })
    .from(schema.catalogItems)
    .groupBy(schema.catalogItems.catalogTypeId);
  return types.map((type) => ({
    ...type,
    categories: categories.find((row) => row.id === type.id)?.n ?? 0,
    items: items.find((row) => row.id === type.id)?.n ?? 0,
  }));
}

export async function getType(db: Executor, id: string): Promise<TypeRow | null> {
  if (!isId(id)) return null;
  const [row] = await db.select().from(schema.catalogTypes).where(eq(schema.catalogTypes.id, id));
  return row ?? null;
}

/** Creates a catalog type; the key must be free (`key_taken`) and the limit not reached. */
export async function createType(db: Database, input: TypeInput, actor: Actor): Promise<string> {
  const value = parseFields(newTypeFields, input);
  return db.transaction(async (tx) => {
    requirePrimary('name', value.name, (await contentLanguages(tx)).primary);
    await lockDefinitions(tx, 'types');
    const existing = await tx.select({ key: schema.catalogTypes.key }).from(schema.catalogTypes);
    if (existing.some((row) => row.key === value.key)) {
      throw new CatalogError('key_taken', { fields: ['key'] });
    }
    if (existing.length >= CATALOG_TYPES_MAX) throw new CatalogError('too_many');
    const [row] = await tx
      .insert(schema.catalogTypes)
      .values(value)
      .returning({ id: schema.catalogTypes.id });
    await audit(tx, {
      action: 'catalog.type_create',
      actorId: actor.id,
      targetType: 'catalog_type',
      targetId: row!.id,
      details: { key: value.key, name: value.name },
      ip: actor.ip,
    });
    return row!.id;
  });
}

/** Changes the names, the order and the switch; the key stays. */
export async function updateType(
  db: Database,
  id: string,
  input: TypeUpdate,
  actor: Actor,
): Promise<void> {
  requireId(id);
  const value = parseFields(typeFields, input);
  await db.transaction(async (tx) => {
    const { codes, primary } = await contentLanguages(tx);
    requirePrimary('name', value.name, primary);
    const [before] = await tx
      .select()
      .from(schema.catalogTypes)
      .where(eq(schema.catalogTypes.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    await tx
      .update(schema.catalogTypes)
      .set({
        name: mergeLocalized(before.name, value.name, codes),
        sortOrder: value.sortOrder,
        enabled: value.enabled,
        updatedAt: sql`now()`,
      })
      .where(eq(schema.catalogTypes.id, id));
    await audit(tx, {
      action: 'catalog.type_update',
      actorId: actor.id,
      targetType: 'catalog_type',
      targetId: id,
      details: { key: before.key, enabled: value.enabled },
      ip: actor.ip,
    });
  });
}

/**
 * Deletes a catalog type. Refused while it has categories (`has_categories`, and so while it
 * has items); the scopes of specs that name it go with it.
 */
export async function deleteType(db: Database, id: string, actor: Actor): Promise<void> {
  requireId(id);
  await db.transaction(async (tx) => {
    // The lock also holds back a category that is being created in the type.
    const [before] = await tx
      .select()
      .from(schema.catalogTypes)
      .where(eq(schema.catalogTypes.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    const [categories] = await tx
      .select({ n: count() })
      .from(schema.categories)
      .where(eq(schema.categories.catalogTypeId, id));
    if ((categories?.n ?? 0) > 0) {
      throw new CatalogError('has_categories', { count: categories!.n });
    }
    await tx.delete(schema.catalogTypes).where(eq(schema.catalogTypes.id, id));
    await audit(tx, {
      action: 'catalog.type_delete',
      actorId: actor.id,
      targetType: 'catalog_type',
      targetId: id,
      details: { key: before.key, name: before.name },
      ip: actor.ip,
    });
  });
}
