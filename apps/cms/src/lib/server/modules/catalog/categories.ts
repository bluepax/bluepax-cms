// Categories of the catalog (docs/spec/README.md chapters 3 and 4; docs/adr/0037). A category
// belongs to one catalog type for good and has a cover, an order and the filter switch, shared
// by all languages; name, slug, description and SEO fields per content language. Like post
// categories (docs/adr/0010) it has no status: it exists in a language when it has a translation
// there, and a save is live. It cannot be deleted while catalog items are in it.
//
// Its address has its slug in it, and so have the addresses of its items (docs/adr/0039): a new
// slug moves them all, each with a 301; a deleted category or language leaves a 410. Every
// change sends `catalog.updated` with the addresses that show the category.
import { isSlug } from '@bluepax/core';
import { schema, type Database, type Executor, type Localized, type SeoFields } from '@bluepax/db';
import { CATALOG_CATEGORIES_MAX, CATALOG_NAME_MAX_LENGTH } from '@bluepax/presets';
import { and, asc, count, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { catalogAddresses, currentRouting, movedAddresses } from '../../content/routes.ts';
import { emptySeo } from '../../content/seo.ts';
import { isUuid, pgError } from '../../content/status.ts';
import { SHARED } from '../../content/working-copies.ts';
import { emitCatalogUpdated, trackCatalogSite } from '../../webhooks/outbox.ts';
import { clearMediaUsages, type MediaContext } from '../media/library.ts';
import { seoInput } from '../pages/forms.ts';
import { claimAddresses, goneAddresses, recordGone, recordMoves } from '../seo/auto.ts';
import { checked, integer, text } from '../site/forms.ts';
import { contentLanguages } from '../site/settings.ts';
import {
  changedFields,
  fieldChecks,
  ogImageUse,
  optionalText,
  parseSeo,
  prepareMedia,
  requireLanguage,
  requiredText,
  writeUsages,
  type Actor,
  type MediaUse,
} from './common.ts';
import { CatalogError, referenced } from './errors.ts';
import { catalogCategoryUses } from './references.ts';
import { lockDefinitions } from './types.ts';

export const CATEGORY_DESCRIPTION_MAX_LENGTH = 2000;

const SLUG_UNIQUE = 'categories_translations_locale_slug_unique';
const LOCALE_UNIQUE = 'categories_translations_entity_locale_unique';

const c = schema.categories;
const t = schema.categoriesTranslations;

/** Media usages: the cover under the empty locale, the OG image under its language. */
const target = (id: string, locale?: string) => ({
  module: 'catalog',
  targetType: 'catalog_category',
  targetId: id,
  ...(locale !== undefined && { locale }),
});

const audited = (event: string) => `catalog.category_${event}`;

// ---------------------------------------------------------------------------------------------
// Reading

export interface CategoryType {
  id: string;
  key: string;
  name: Localized;
  enabled: boolean;
}

/** Every catalog type in its order, for the filter of the list and the form of a new category. */
export async function categoryTypes(db: Executor): Promise<CategoryType[]> {
  const types = schema.catalogTypes;
  return db
    .select({ id: types.id, key: types.key, name: types.name, enabled: types.enabled })
    .from(types)
    .orderBy(asc(types.sortOrder), asc(types.key));
}

async function versionsOf(db: Executor, ids: string[]) {
  const map = new Map<string, { names: Localized; slugs: Localized }>();
  if (ids.length === 0) return map;
  const rows = await db
    .select({ id: t.entityId, locale: t.locale, name: t.name, slug: t.slug })
    .from(t)
    .where(inArray(t.entityId, ids))
    .orderBy(asc(t.locale));
  for (const row of rows) {
    const entry = map.get(row.id) ?? { names: {}, slugs: {} };
    entry.names[row.locale] = row.name;
    entry.slugs[row.locale] = row.slug;
    map.set(row.id, entry);
  }
  return map;
}

/** Live items per category. */
async function itemCounts(db: Executor, ids: string[]) {
  if (ids.length === 0) return new Map<string, number>();
  const items = schema.catalogItems;
  const rows = await db
    .select({ id: items.categoryId, n: count() })
    .from(items)
    .where(inArray(items.categoryId, ids))
    .groupBy(items.categoryId);
  return new Map(rows.map((r) => [r.id, r.n]));
}

/**
 * Items that keep a category from being deleted: those in it, and those whose working copy of
 * the shared fields moves them into it (docs/adr/0020, 0037).
 */
async function itemsUsing(db: Executor, id: string): Promise<number> {
  const items = schema.catalogItems;
  const live = await db.select({ id: items.id }).from(items).where(eq(items.categoryId, id));
  const copies = await db
    .select({ id: schema.drafts.entityId })
    .from(schema.drafts)
    .where(
      and(
        eq(schema.drafts.entityType, 'catalog_item'),
        eq(schema.drafts.locale, SHARED),
        sql`${schema.drafts.content} ->> 'categoryId' = ${id}`,
      ),
    );
  return new Set([...live, ...copies].map((row) => row.id)).size;
}

/** The categories with their type, in the order of the types and then their own. */
function orderedRows(db: Executor, typeId?: string) {
  const types = schema.catalogTypes;
  return db
    .select({
      id: c.id,
      catalogTypeId: c.catalogTypeId,
      typeKey: types.key,
      typeEnabled: types.enabled,
      sortOrder: c.sortOrder,
      showFilters: c.showFilters,
      updatedAt: c.updatedAt,
    })
    .from(c)
    .innerJoin(types, eq(types.id, c.catalogTypeId))
    .where(typeId ? eq(c.catalogTypeId, typeId) : undefined)
    .orderBy(asc(types.sortOrder), asc(types.key), asc(c.sortOrder), asc(c.createdAt), asc(c.id));
}

export interface CategoryListItem {
  id: string;
  catalogTypeId: string;
  typeKey: string;
  sortOrder: number;
  showFilters: boolean;
  names: Localized;
  slugs: Localized;
  /** Live catalog items in the category. */
  items: number;
  updatedAt: Date;
}

/** Every category (there are at most CATALOG_CATEGORIES_MAX), or those of one catalog type. */
export async function listCategories(
  db: Executor,
  filter: { typeId?: string | undefined } = {},
): Promise<CategoryListItem[]> {
  if (filter.typeId !== undefined && !isUuid(filter.typeId)) return [];
  const rows = await orderedRows(db, filter.typeId);
  const ids = rows.map((r) => r.id);
  const versions = await versionsOf(db, ids);
  const counts = await itemCounts(db, ids);
  return rows.map((row) => ({
    id: row.id,
    catalogTypeId: row.catalogTypeId,
    typeKey: row.typeKey,
    sortOrder: row.sortOrder,
    showFilters: row.showFilters,
    names: versions.get(row.id)?.names ?? {},
    slugs: versions.get(row.id)?.slugs ?? {},
    items: counts.get(row.id) ?? 0,
    updatedAt: row.updatedAt,
  }));
}

/** Every category with its names and slugs per language, for pickers: by type, then in order. */
export async function categoryOptions(db: Executor): Promise<
  {
    id: string;
    catalogTypeId: string;
    typeKey: string;
    typeEnabled: boolean;
    names: Record<string, string>;
    slugs: Record<string, string>;
    sortOrder: number;
  }[]
> {
  const rows = await orderedRows(db);
  const versions = await versionsOf(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((row) => ({
    id: row.id,
    catalogTypeId: row.catalogTypeId,
    typeKey: row.typeKey,
    typeEnabled: row.typeEnabled,
    names: versions.get(row.id)?.names ?? {},
    slugs: versions.get(row.id)?.slugs ?? {},
    sortOrder: row.sortOrder,
  }));
}

export interface CategoryTranslation {
  locale: string;
  name: string;
  slug: string;
  description: string;
  seo: SeoFields;
  updatedAt: Date;
}

export interface Category {
  id: string;
  type: CategoryType;
  cover: string | null;
  sortOrder: number;
  showFilters: boolean;
  /** Live catalog items in the category. */
  items: number;
  /** Version for edit conflicts: changes with every save. */
  updatedAt: Date;
  translations: CategoryTranslation[];
}

export async function getCategory(db: Executor, id: string): Promise<Category> {
  if (!isUuid(id)) throw new CatalogError('not_found');
  const types = schema.catalogTypes;
  const [row] = await db
    .select({
      id: c.id,
      cover: c.cover,
      sortOrder: c.sortOrder,
      showFilters: c.showFilters,
      updatedAt: c.updatedAt,
      type: { id: types.id, key: types.key, name: types.name, enabled: types.enabled },
    })
    .from(c)
    .innerJoin(types, eq(types.id, c.catalogTypeId))
    .where(eq(c.id, id));
  if (!row) throw new CatalogError('not_found');
  const translations = await db
    .select({
      locale: t.locale,
      name: t.name,
      slug: t.slug,
      description: t.description,
      seo: t.seo,
      updatedAt: t.updatedAt,
    })
    .from(t)
    .where(eq(t.entityId, id))
    .orderBy(asc(t.locale));
  return { ...row, items: (await itemCounts(db, [id])).get(id) ?? 0, translations };
}

// ---------------------------------------------------------------------------------------------
// Writing

/**
 * Checks a category slug for one language: lowercase Latin (`isSlug`) and not used by another
 * category of any catalog type in that language (`slug_taken`, 409). Reserved slugs do not
 * apply: a category's address sits below its catalog type (docs/adr/0037).
 */
async function checkSlug(db: Executor, locale: string, slug: string, id?: string): Promise<void> {
  if (!isSlug(slug)) throw new CatalogError('invalid', { fields: ['slug'] });
  const [taken] = await db
    .select({ name: t.name })
    .from(t)
    .where(and(eq(t.locale, locale), eq(t.slug, slug), id ? ne(t.entityId, id) : undefined));
  if (taken) throw new CatalogError('slug_taken', { fields: ['slug'], title: taken.name });
}

/** A unique violation from a concurrent save: the slug or the language version is taken. */
function uniqueRace(error: unknown): never {
  const { code, constraint } = pgError(error);
  if (code === '23505' && constraint === SLUG_UNIQUE) {
    throw new CatalogError('slug_taken', { fields: ['slug'] });
  }
  if (code === '23505' && constraint === LOCALE_UNIQUE) {
    throw new CatalogError('translation_exists', { fields: ['locale'] });
  }
  throw error;
}

export interface NewCategoryInput {
  /** The catalog type, which cannot be changed later; it must be switched on. */
  typeId: string;
  locale: string;
  name: string;
  slug: string;
}

/** Creates a category with its first language version, last in its catalog type. */
export async function createCategory(
  db: Database,
  input: NewCategoryInput,
  actor: Actor,
): Promise<string> {
  const checks = fieldChecks();
  const name = checks.attempt(() => requiredText(input.name, 'name', CATALOG_NAME_MAX_LENGTH));
  if (!isUuid(input.typeId)) checks.fail('typeId');
  checks.throwIfFailed();
  try {
    return await db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      // One creation at a time, so the limit holds between the count and the insert; the row
      // lock keeps the type from being deleted meanwhile.
      await lockDefinitions(tx, 'categories');
      const [type] = await tx
        .select({ id: schema.catalogTypes.id, enabled: schema.catalogTypes.enabled })
        .from(schema.catalogTypes)
        .where(eq(schema.catalogTypes.id, input.typeId))
        .for('share');
      if (!type?.enabled) throw new CatalogError('invalid', { fields: ['typeId'] });
      const [total] = await tx.select({ n: count() }).from(c);
      if ((total?.n ?? 0) >= CATALOG_CATEGORIES_MAX) throw new CatalogError('too_many');
      await checkSlug(tx, input.locale, input.slug);
      const [last] = await tx
        .select({ max: sql<number | null>`max(${c.sortOrder})` })
        .from(c)
        .where(eq(c.catalogTypeId, type.id));
      const site = await trackCatalogSite(tx);
      const [row] = await tx
        .insert(c)
        .values({ catalogTypeId: type.id, sortOrder: (last?.max ?? -10) + 10 })
        .returning({ id: c.id });
      const id = row!.id;
      await tx.insert(t).values({
        entityId: id,
        locale: input.locale,
        name: name!,
        slug: input.slug,
        seo: emptySeo(),
      });
      await audit(tx, {
        action: audited('create'),
        actorId: actor.id,
        targetType: 'catalog_category',
        targetId: id,
        details: { typeId: type.id, locale: input.locale, slug: input.slug },
        ip: actor.ip,
      });
      // Content comes first: an entry of the redirect table at the new address goes.
      await claimAddresses(tx, { type: 'catalogCategory', id }, actor);
      await emitCatalogUpdated(tx, { categoryId: id });
      await site?.emit();
      return id;
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return uniqueRace(error);
  }
}

export interface CategoryInput {
  name: string;
  slug: string;
  description: string;
  /** SEO fields as submitted; see seoSchema. */
  seo: unknown;
  /** Fields shared by all languages. */
  cover: string | null;
  sortOrder: number;
  showFilters: boolean;
}

/** The category editor: one language with the SEO panel, and the shared fields. */
export function categoryInput(form: FormData): CategoryInput {
  return {
    name: text(form, 'name'),
    slug: text(form, 'slug'),
    description: text(form, 'description'),
    seo: seoInput(form),
    cover: text(form, 'cover') || null,
    sortOrder: integer(form, 'sortOrder'),
    showFilters: checked(form, 'showFilters'),
  };
}

/**
 * Saves one language of a category, adding the language version if it does not exist yet, and
 * the fields shared by all languages. `version` is the category's `updatedAt` when the editor
 * opened it; if anyone saved the category since, the save is refused with `edit_conflict` (409).
 */
export async function saveCategory(
  ctx: MediaContext,
  id: string,
  locale: string,
  input: CategoryInput,
  actor: Actor,
  options: { version?: string | undefined } = {},
): Promise<{ created: boolean }> {
  await getCategory(ctx.db, id);
  const checks = fieldChecks();
  const name = checks.attempt(() => requiredText(input.name, 'name', CATALOG_NAME_MAX_LENGTH));
  const description = checks.attempt(() =>
    optionalText(input.description, 'description', CATEGORY_DESCRIPTION_MAX_LENGTH),
  );
  const seo = checks.attempt(() => parseSeo(input.seo));
  if (!z.int().min(-1_000_000).max(1_000_000).safeParse(input.sortOrder).success) {
    checks.fail('sortOrder');
  }
  if (input.cover !== null && !isUuid(input.cover)) checks.fail('cover');
  checks.throwIfFailed();
  const shared = {
    cover: input.cover,
    sortOrder: input.sortOrder,
    showFilters: input.showFilters,
  };
  const sharedUses: MediaUse[] = shared.cover
    ? [{ ref: { mediaId: shared.cover, field: 'cover', kind: 'image' }, formField: 'cover' }]
    : [];
  const uses = ogImageUse(seo!.ogImage);
  await prepareMedia(ctx, [...sharedUses, ...uses]);

  try {
    return await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, locale);
      const [entity] = await tx.select().from(c).where(eq(c.id, id)).for('update');
      if (!entity) throw new CatalogError('not_found');
      if (options.version && entity.updatedAt.toISOString() !== options.version) {
        throw new CatalogError('edit_conflict');
      }
      // The addresses that show the category, before the change: its own, its items' and its
      // type's. A new slug moves the first two, also while the type is switched off.
      const setup = await currentRouting(tx);
      const site = await trackCatalogSite(tx);
      const addresses = await catalogAddresses(tx, setup, { categoryId: id, hidden: true });
      const [before] = await tx
        .select()
        .from(t)
        .where(and(eq(t.entityId, id), eq(t.locale, locale)));
      if (!before || before.slug !== input.slug) await checkSlug(tx, locale, input.slug, id);
      const values = { name: name!, slug: input.slug, description: description!, seo: seo! };
      if (before) {
        await tx
          .update(t)
          .set({ ...values, updatedAt: sql`now()` })
          .where(eq(t.id, before.id));
      } else {
        await tx.insert(t).values({ entityId: id, locale, ...values });
      }
      await tx
        .update(c)
        .set({ ...shared, updatedAt: sql`now()` })
        .where(eq(c.id, id));
      await writeUsages(tx, target(id, SHARED), sharedUses);
      await writeUsages(tx, target(id, locale), uses);

      const fields = [
        ...changedFields(
          { cover: entity.cover, sortOrder: entity.sortOrder, showFilters: entity.showFilters },
          shared,
        ),
        ...(before
          ? changedFields(
              {
                name: before.name,
                slug: before.slug,
                description: before.description,
                seo: before.seo,
              },
              values,
            )
          : []),
      ];
      if (!before) {
        await audit(tx, {
          action: audited('translation_create'),
          actorId: actor.id,
          targetType: 'catalog_category',
          targetId: id,
          details: { locale, slug: input.slug, ...(fields.length > 0 && { fields }) },
          ip: actor.ip,
        });
      } else if (fields.length > 0) {
        await audit(tx, {
          action: audited('update'),
          actorId: actor.id,
          targetType: 'catalog_category',
          targetId: id,
          details: {
            locale,
            fields,
            ...(before.slug !== input.slug && { slug: { from: before.slug, to: input.slug } }),
          },
          ip: actor.ip,
        });
      }
      const ref = { type: 'catalogCategory' as const, id };
      const after = await catalogAddresses(tx, setup, { categoryId: id, hidden: true });
      if (before && before.slug !== input.slug) {
        await recordMoves(tx, movedAddresses(addresses, after), actor, 'slug_change', {
          setup,
          content: ref,
        });
      }
      if (!before || before.slug !== input.slug) await claimAddresses(tx, ref, actor);
      await emitCatalogUpdated(
        tx,
        { categoryId: id },
        addresses.map((a) => a.path),
      );
      await site?.emit();
      return { created: !before };
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return uniqueRace(error);
  }
}

/**
 * Deletes one language version of a category; the last one is refused (delete the category).
 * So is one that published items need: an item's address has its category's slug in it, so a
 * language of the category stays while items of the category are live in it (`has_live_items`
 * with their number; chapter 4, docs/adr/0038). The row lock holds back a publication that is
 * checking the category (items.ts requireCategoryLanguages).
 */
export async function deleteCategoryTranslation(
  db: Database,
  id: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  if (!isUuid(id)) throw new CatalogError('not_found');
  await db.transaction(async (tx) => {
    const [entity] = await tx.select({ id: c.id }).from(c).where(eq(c.id, id)).for('update');
    if (!entity) throw new CatalogError('not_found');
    const [row] = await tx
      .select({ id: t.id, slug: t.slug, name: t.name })
      .from(t)
      .where(and(eq(t.entityId, id), eq(t.locale, locale)));
    if (!row) throw new CatalogError('not_found');
    const [others] = await tx
      .select({ n: count() })
      .from(t)
      .where(and(eq(t.entityId, id), ne(t.id, row.id)));
    if ((others?.n ?? 0) === 0) throw new CatalogError('last_translation');
    const it = schema.catalogItemsTranslations;
    const [live] = await tx
      .select({ n: count() })
      .from(it)
      .innerJoin(schema.catalogItems, eq(schema.catalogItems.id, it.entityId))
      .where(
        and(
          eq(schema.catalogItems.categoryId, id),
          eq(it.locale, locale),
          eq(it.status, 'published'),
        ),
      );
    if ((live?.n ?? 0) > 0) throw new CatalogError('has_live_items', { count: live!.n });
    const ref = { type: 'catalogCategory' as const, id };
    const gone = await goneAddresses(tx, ref, [locale]);
    const addresses = await catalogAddresses(tx, await currentRouting(tx), { categoryId: id });
    const site = await trackCatalogSite(tx);
    await tx.delete(t).where(eq(t.id, row.id));
    await tx
      .update(c)
      .set({ updatedAt: sql`now()` })
      .where(eq(c.id, id));
    // Only this language's usages (the OG image); the cover is under the empty locale.
    await clearMediaUsages(tx, target(id, locale));
    await audit(tx, {
      action: audited('translation_delete'),
      actorId: actor.id,
      targetType: 'catalog_category',
      targetId: id,
      details: { locale, slug: row.slug, name: row.name },
      ip: actor.ip,
    });
    await recordGone(tx, gone, actor, ref);
    await emitCatalogUpdated(
      tx,
      { categoryId: id },
      addresses.map((a) => a.path),
    );
    await site?.emit();
  });
}

/**
 * Deletes a category with every language version. It is refused while catalog items are in it,
 * live or in the working copy of their shared fields (`has_items` with their number), and
 * while catalog lists of pages or menus use it (`referenced`, docs/adr/0040). The spec scopes
 * that name the category go with it (ON DELETE CASCADE).
 */
export async function deleteCategory(db: Database, id: string, actor: Actor): Promise<void> {
  if (!isUuid(id)) throw new CatalogError('not_found');
  await db.transaction(async (tx) => {
    const [entity] = await tx
      .select({ id: c.id, catalogTypeId: c.catalogTypeId })
      .from(c)
      .where(eq(c.id, id))
      .for('update');
    if (!entity) throw new CatalogError('not_found');
    const using = await itemsUsing(tx, id);
    if (using > 0) throw new CatalogError('has_items', { count: using });
    const uses = await catalogCategoryUses(tx, id, (await contentLanguages(tx)).primary);
    if (uses.length > 0) throw referenced(uses);
    const versions = await tx
      .select({ locale: t.locale, slug: t.slug, name: t.name })
      .from(t)
      .where(eq(t.entityId, id));
    const ref = { type: 'catalogCategory' as const, id };
    const gone = await goneAddresses(tx, ref);
    const addresses = await catalogAddresses(tx, await currentRouting(tx), { categoryId: id });
    const site = await trackCatalogSite(tx);
    await clearMediaUsages(tx, target(id));
    try {
      await tx.delete(c).where(eq(c.id, id));
    } catch (error) {
      // An item was put into the category meanwhile (ON DELETE RESTRICT).
      if (pgError(error).code === '23503') throw new CatalogError('has_items', { count: 1 });
      throw error;
    }
    await audit(tx, {
      action: audited('delete'),
      actorId: actor.id,
      targetType: 'catalog_category',
      targetId: id,
      details: { typeId: entity.catalogTypeId, versions },
      ip: actor.ip,
    });
    await recordGone(tx, gone, actor, ref);
    // The type's page listed the category; with its last category the page itself is gone.
    await emitCatalogUpdated(
      tx,
      { categoryId: id },
      addresses.map((a) => a.path),
    );
    await site?.emit();
  });
}
