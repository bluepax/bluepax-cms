// Catalog types (docs/spec/README.md chapter 8; docs/adr/0037, 0039): as many as the instance
// needs, each with a key, a name per content language, an order and a switch. They are live
// once saved. The key is the first segment of the type's frontend addresses and part of its API
// paths: it is a reserved slug, and changing it moves every address of the type (301s, after a
// confirmation). The helpers at the top are shared with the spec and brand dictionaries.
import { schema, type Database, type Executor, type Localized } from '@bluepax/db';
import {
  CATALOG_NAME_MAX_LENGTH,
  CATALOG_TYPES_MAX,
  isCatalogKey,
  routeFixedSegments,
} from '@bluepax/presets';
import { asc, count, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import {
  catalogAddresses,
  currentRouting,
  movedAddresses,
  type AddressChange,
} from '../../content/routes.ts';
import { holdInstanceConfig, instanceSettings } from '../../instance.ts';
import { emitCatalogUpdated, emitSiteUpdated } from '../../webhooks/outbox.ts';
import { routedValues } from '../inquiries/routing.ts';
import { pagesUsingSlugs } from '../pages/slugs.ts';
import { postsUsingSlugs } from '../posts/slugs.ts';
import { claimCatalog, recordMoves } from '../seo/auto.ts';
import { checked, integer, localizedText, text } from '../site/forms.ts';
import { contentLanguages } from '../site/settings.ts';
import { localized, mergeLocalized, sortOrder } from '../site/values.ts';
import type { Actor } from './common.ts';
import { CatalogError, referenced } from './errors.ts';
import { catalogTypeUses, lockTypeKeys, renameTypeInBlocks } from './references.ts';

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

const typeFields = z.object({
  name: catalogName,
  sortOrder,
  enabled: z.boolean(),
  /** Left out (the inquiries module is off): unchanged. */
  defaultBusinessType: z.string().max(40).nullable().optional(),
});
const newTypeFields = typeFields.extend({ key: catalogKey });
/** Without a key the type keeps the one it has. */
const changedTypeFields = typeFields.extend({ key: catalogKey.optional() });

export type TypeUpdate = z.input<typeof changedTypeFields>;
export type TypeInput = z.input<typeof newTypeFields>;
export type TypeRow = typeof schema.catalogTypes.$inferSelect;

/** How many moved addresses a `confirm_required` refusal shows. */
const SHOWN_MOVES = 20;

/**
 * Refuses a key that cannot be the first segment of the catalog's addresses (docs/adr/0039): a
 * reserved slug of the frontend section or a fixed segment of a route template (`key_reserved`),
 * or the slug of a page or post, live or in a working copy (`key_in_use`, with how many and the
 * first one's title). The key becomes a reserved slug itself, so none can take it afterwards.
 */
async function checkTypeKey(tx: Executor, key: string): Promise<void> {
  const { frontend } = await instanceSettings(tx);
  if (frontend.reservedSlugs.includes(key) || routeFixedSegments(frontend.routes).includes(key)) {
    throw new CatalogError('key_reserved', { fields: ['key'] });
  }
  const used = [...(await pagesUsingSlugs(tx, [key])), ...(await postsUsingSlugs(tx, [key]))];
  if (used.length > 0) {
    throw new CatalogError('key_in_use', {
      fields: ['key'],
      count: used.length,
      title: used[0]!.title,
    });
  }
}

/**
 * A default business type has to be one the form offers; what the type had before may stay
 * although it was switched off. Callers hold the configuration.
 */
async function checkBusinessType(
  tx: Executor,
  key: string | null | undefined,
  before: string | null,
): Promise<void> {
  if (!key || key === before) return;
  const { inquiries } = await instanceSettings(tx);
  if (!inquiries.businessTypes.some((type) => type.key === key && type.enabled)) {
    throw new CatalogError('invalid', { fields: ['defaultBusinessType'] });
  }
}

/** What the type form holds. */
export function typeInput(form: FormData, languages: readonly string[]): TypeInput {
  return {
    key: text(form, 'key'),
    name: localizedText(form, 'name', languages),
    sortOrder: integer(form, 'sortOrder'),
    enabled: checked(form, 'enabled'),
    ...(form.has('defaultBusinessType') && {
      defaultBusinessType: text(form, 'defaultBusinessType') || null,
    }),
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

/**
 * Creates a catalog type; the key must be free (`key_taken`), usable as an address segment
 * (`checkTypeKey`) and the limit not reached.
 */
export async function createType(db: Database, input: TypeInput, actor: Actor): Promise<string> {
  const value = parseFields(newTypeFields, input);
  return db.transaction(async (tx) => {
    if (value.defaultBusinessType) await holdInstanceConfig(tx);
    requirePrimary('name', value.name, (await contentLanguages(tx)).primary);
    await lockDefinitions(tx, 'types');
    const existing = await tx.select({ key: schema.catalogTypes.key }).from(schema.catalogTypes);
    if (existing.some((row) => row.key === value.key)) {
      throw new CatalogError('key_taken', { fields: ['key'] });
    }
    if (existing.length >= CATALOG_TYPES_MAX) throw new CatalogError('too_many');
    await checkTypeKey(tx, value.key);
    await checkBusinessType(tx, value.defaultBusinessType, null);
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
    // `GET /site` lists the catalog types.
    await emitSiteUpdated(tx);
    await emitCatalogUpdated(tx, { typeKey: value.key });
    return row!.id;
  });
}

/**
 * Changes the names, the order, the switch and, when `input.key` differs, the key.
 *
 * A new key must be free and usable like a new type's. It moves every address of the type —
 * its page, its categories' and its items' — so the change is refused with `confirm_required`
 * (the number of addresses that move and the first of them) until `confirmed` is that number;
 * then every old address gets a 301 (docs/adr/0023) and the change is audited as
 * `catalog.type_key_change` with every moved address. Switching a type off or on moves nothing:
 * its addresses answer 404 while it is off. A new key moves them then too, after the same
 * confirmation, so the old ones work again with the switch (docs/adr/0041).
 */
export async function updateType(
  db: Database,
  id: string,
  input: TypeUpdate,
  actor: Actor,
  options: { confirmed?: number | null } = {},
): Promise<void> {
  requireId(id);
  const value = parseFields(changedTypeFields, input);
  await db.transaction(async (tx) => {
    if (value.defaultBusinessType) await holdInstanceConfig(tx);
    // Before the row: a page that names the type is saved or published with these two locks in
    // the same order.
    if (value.key !== undefined) await lockTypeKeys(tx, 'change');
    const { codes, primary } = await contentLanguages(tx);
    requirePrimary('name', value.name, primary);
    const [before] = await tx
      .select()
      .from(schema.catalogTypes)
      .where(eq(schema.catalogTypes.id, id))
      .for('update');
    if (!before) throw new CatalogError('not_found');
    await checkBusinessType(tx, value.defaultBusinessType, before.defaultBusinessType);
    const key = value.key ?? before.key;
    const setup = await currentRouting(tx);
    // Before the change: what it moves, and what the webhook names besides the new addresses.
    const addresses = await catalogAddresses(tx, setup, { typeKey: before.key, hidden: true });
    if (key !== before.key) {
      await lockDefinitions(tx, 'types');
      const [taken] = await tx
        .select({ id: schema.catalogTypes.id })
        .from(schema.catalogTypes)
        .where(eq(schema.catalogTypes.key, key));
      if (taken) throw new CatalogError('key_taken', { fields: ['key'] });
      await checkTypeKey(tx, key);
    }
    await tx
      .update(schema.catalogTypes)
      .set({
        key,
        name: mergeLocalized(before.name, value.name, codes),
        sortOrder: value.sortOrder,
        enabled: value.enabled,
        ...(value.defaultBusinessType !== undefined && {
          defaultBusinessType: value.defaultBusinessType,
        }),
        updatedAt: sql`now()`,
      })
      .where(eq(schema.catalogTypes.id, id));
    await audit(tx, {
      action: 'catalog.type_update',
      actorId: actor.id,
      targetType: 'catalog_type',
      targetId: id,
      details: { key, enabled: value.enabled },
      ip: actor.ip,
    });
    if (key !== before.key) {
      const moves: AddressChange[] = movedAddresses(
        addresses,
        await catalogAddresses(tx, setup, { typeKey: key, hidden: true }),
      );
      if (moves.length > 0 && options.confirmed !== moves.length) {
        // Thrown inside the transaction: nothing of the change stays.
        throw new CatalogError('confirm_required', {
          fields: ['key'],
          count: moves.length,
          moves: moves.slice(0, SHOWN_MOVES).map(({ from, to }) => ({ from, to })),
        });
      }
      // The category entries and selector bars of pages name the type by its key.
      const blocks = await renameTypeInBlocks(tx, before.key, key);
      await audit(tx, {
        action: 'catalog.type_key_change',
        actorId: actor.id,
        targetType: 'catalog_type',
        targetId: id,
        details: { from: before.key, to: key, addresses: moves, blocks },
        ip: actor.ip,
      });
      await recordMoves(tx, moves, actor, 'type_key_change', { setup });
    }
    // Its addresses are live again: redirects entered at them meanwhile go.
    if (value.enabled && !before.enabled) await claimCatalog(tx, actor, { typeKey: key });
    await emitSiteUpdated(tx);
    await emitCatalogUpdated(
      tx,
      { typeKey: key },
      addresses.map((a) => a.path),
    );
  });
}

/**
 * Deletes a catalog type. Refused while it has categories (`has_categories`, and so while it
 * has items) and while category entries, selector bars or menus use it (`referenced`,
 * docs/adr/0040), or a routing rule of inquiries names it (`in_routing`); the scopes of specs that name it go with it.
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
    const uses = await catalogTypeUses(tx, before, (await contentLanguages(tx)).primary);
    if (uses.length > 0) throw referenced(uses);
    if ((await routedValues(tx, 'catalog_type', [id])).length > 0) {
      throw new CatalogError('in_routing');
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
    await emitSiteUpdated(tx);
    await emitCatalogUpdated(tx, { typeKey: before.key });
  });
}
