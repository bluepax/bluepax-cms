// Where the catalog is used outside itself (docs/spec/README.md chapter 4; docs/adr/0040): the
// blocks of pages (the Hero's selector bar, the category entry, the catalog list), catalog item
// cards in rich text (page blocks, post bodies, item descriptions), the related items of posts
// and menu items — live or in a working copy. What is used cannot be deleted, a block or a
// document may only name what exists, and a catalog type that gets a new key takes the blocks
// that name it along. Version snapshots are history: they are not counted as uses, and only
// the key change rewrites them, so a rollback still finds the type.
import { blockCatalogRefs, type Block } from '@bluepax/cms-blocks';
import { schema, type Executor } from '@bluepax/db';
import { and, asc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { SHARED } from '../../content/working-copies.ts';

/** One place that uses a catalog type, category or item. */
export interface CatalogUse {
  kind: 'page' | 'post' | 'item' | 'menu';
  /** Language of the page, post or item version; the menu (`header`, `footer`) of a menu item. */
  where: string;
  /** Title or name; the label of a menu item in the primary language. */
  title: string;
}

/** What the catalog blocks and menu items can pick: the types and the categories. */
export interface CatalogOptions {
  /** In their order; switched-off types too, so a block that names one still shows it. */
  types: { id: string; key: string; names: Record<string, string>; enabled: boolean }[];
  /** By type, then in their order, with the name per language. */
  categories: { id: string; typeKey: string; names: Record<string, string> }[];
}

export async function catalogOptions(db: Executor): Promise<CatalogOptions> {
  const types = schema.catalogTypes;
  const c = schema.categories;
  const ct = schema.categoriesTranslations;
  const typeRows = await db
    .select({ id: types.id, key: types.key, names: types.name, enabled: types.enabled })
    .from(types)
    .orderBy(asc(types.sortOrder), asc(types.key));
  const categoryRows = await db
    .select({ id: c.id, typeKey: types.key })
    .from(c)
    .innerJoin(types, eq(types.id, c.catalogTypeId))
    .orderBy(asc(types.sortOrder), asc(types.key), asc(c.sortOrder), asc(c.createdAt), asc(c.id));
  const names = await db
    .select({ id: ct.entityId, locale: ct.locale, name: ct.name })
    .from(ct)
    .orderBy(asc(ct.locale));
  return {
    types: typeRows,
    categories: categoryRows.map((row) => ({
      ...row,
      names: Object.fromEntries(
        names.filter((name) => name.id === row.id).map((name) => [name.locale, name.name]),
      ),
    })),
  };
}

/** Every catalog item with its name per language and its model, for the menu editor. */
export async function catalogItemOptions(
  db: Executor,
): Promise<{ id: string; names: Record<string, string>; model: string }[]> {
  const t = schema.catalogItemsTranslations;
  const i = schema.catalogItems;
  const rows = await db
    .select({ id: i.id, model: i.model, locale: t.locale, name: t.name })
    .from(t)
    .innerJoin(i, eq(i.id, t.entityId))
    .orderBy(asc(t.name), asc(t.locale));
  const items = new Map<string, { id: string; names: Record<string, string>; model: string }>();
  for (const row of rows) {
    const item = items.get(row.id) ?? { id: row.id, names: {}, model: row.model };
    item.names[row.locale] = row.name;
    items.set(row.id, item);
  }
  return [...items.values()];
}

const b = schema.pageBlocks;
const pt = schema.pagesTranslations;
const d = schema.drafts;

const jsonList = (id: string) => JSON.stringify([id]);

/** A rich text document (a jsonb expression) shows the item as a card — or, without one, any. */
export function hasCard(doc: SQL, itemId?: string): SQL {
  return itemId === undefined
    ? sql`jsonb_path_exists(${doc}, '$.content[*] ? (@.type == "catalogItem")'::jsonpath)`
    : sql`jsonb_path_exists(${doc}, '$.content[*] ? (@.type == "catalogItem" && @.attrs.itemId == $id)'::jsonpath, ${JSON.stringify({ id: itemId })}::jsonb)`;
}

/** Page languages whose blocks match, live (`block` is `data`'s row) or in the working copy. */
async function pagesWhere(
  db: Executor,
  live: SQL,
  inCopy: (block: SQL) => SQL,
): Promise<CatalogUse[]> {
  const rows = await db
    .selectDistinct({ id: pt.entityId, locale: pt.locale, title: pt.title })
    .from(b)
    .innerJoin(pt, eq(pt.id, b.translationId))
    .where(live);
  const copies = await db
    .select({
      id: d.entityId,
      locale: d.locale,
      title: sql<string>`coalesce(${d.content} ->> 'title', '')`,
    })
    .from(d)
    .where(
      and(
        eq(d.entityType, 'page'),
        ne(d.locale, SHARED),
        inBlocks(sql`${d.content} -> 'blocks'`, inCopy(sql`block`)),
      ),
    );
  return versions('page', [...rows, ...copies]);
}

/** Some block of a stored list of blocks (`block`) matches; false for anything but a list. */
const inBlocks = (blocks: SQL, matches: SQL) =>
  // CASE, not AND: the elements may only be read once the value is known to be an array.
  sql`case when jsonb_typeof(${blocks}) = 'array' then exists (select 1 from jsonb_array_elements(${blocks}) as block where ${matches}) else false end`;

/** One use per language version: live and working copy of the same one count once. */
function versions(
  kind: CatalogUse['kind'],
  rows: { id: string; locale: string; title: string }[],
): CatalogUse[] {
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const key = `${row.id}\n${row.locale}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ kind, where: row.locale, title: row.title }];
  });
}

async function menuUses(db: Executor, where: SQL, primary: string): Promise<CatalogUse[]> {
  const rows = await db
    .select({ menu: schema.navItems.menu, label: schema.navItems.label })
    .from(schema.navItems)
    .where(where);
  return rows.map((row) => ({
    kind: 'menu',
    where: row.menu,
    title: row.label[primary] ?? Object.values(row.label)[0] ?? '',
  }));
}

const RICH_TEXT_BLOCKS = ['text-media', 'rich-text'];

/**
 * Where a catalog item is used: catalog lists that pick it by hand and rich text that shows
 * its card on pages, posts that relate to it or show its card, other items whose description
 * shows its card, and menu items. Related items of other catalog items are no use: deleting an
 * item takes it out of them (docs/adr/0037).
 */
export async function catalogItemUses(
  db: Executor,
  itemId: string,
  primary: string,
): Promise<CatalogUse[]> {
  const list = jsonList(itemId);
  const pages = await pagesWhere(
    db,
    or(
      and(
        eq(b.type, 'catalog-list'),
        sql`${b.data} ->> 'mode' = 'manual'`,
        sql`${b.data} -> 'itemIds' @> ${list}::jsonb`,
      ),
      and(inArray(b.type, RICH_TEXT_BLOCKS), hasCard(sql`${b.data} -> 'body'`, itemId)),
    )!,
    (block) =>
      sql`(${block} ->> 'type' = 'catalog-list' and ${block} -> 'data' ->> 'mode' = 'manual' and ${block} -> 'data' -> 'itemIds' @> ${list}::jsonb) or (${block} ->> 'type' in ('text-media', 'rich-text') and ${hasCard(sql`${block} -> 'data' -> 'body'`, itemId)})`,
  );

  // Posts: the related items (live, or in the working copy of the shared fields) and the cards
  // in a body (live, or in a language's working copy). One entry per post language.
  const postT = schema.postsTranslations;
  const related = await db
    .select({ id: schema.postCatalogItems.postId })
    .from(schema.postCatalogItems)
    .where(eq(schema.postCatalogItems.itemId, itemId));
  const relatedCopies = await db
    .select({ id: d.entityId })
    .from(d)
    .where(
      and(
        eq(d.entityType, 'post'),
        eq(d.locale, SHARED),
        sql`${d.content} -> 'catalogItemIds' @> ${list}::jsonb`,
      ),
    );
  const relatingIds = [...new Set([...related, ...relatedCopies].map((row) => row.id))];
  const relating =
    relatingIds.length === 0
      ? []
      : await db
          .select({ id: postT.entityId, locale: postT.locale, title: postT.title })
          .from(postT)
          .where(inArray(postT.entityId, relatingIds));
  const bodies = await db
    .select({ id: postT.entityId, locale: postT.locale, title: postT.title })
    .from(postT)
    .where(hasCard(sql`${postT.body}`, itemId));
  const bodyCopies = await db
    .select({
      id: d.entityId,
      locale: d.locale,
      title: sql<string>`coalesce(${d.content} ->> 'title', '')`,
    })
    .from(d)
    .where(
      and(
        eq(d.entityType, 'post'),
        ne(d.locale, SHARED),
        hasCard(sql`${d.content} -> 'body'`, itemId),
      ),
    );
  // A post that relates to the item is named once, by its primary-language title where it has
  // one; a post that shows the card, once per language that does.
  const posts = versions('post', [
    ...relatingIds.flatMap((id) => {
      const translations = relating.filter((row) => row.id === id);
      const shown = translations.find((row) => row.locale === primary) ?? translations[0];
      return shown ? [shown] : [];
    }),
    ...bodies,
    ...bodyCopies,
  ]);

  // Other items whose description shows the card; the item's own description is no use.
  const itemT = schema.catalogItemsTranslations;
  const descriptions = await db
    .select({ id: itemT.entityId, locale: itemT.locale, title: itemT.name })
    .from(itemT)
    .where(and(ne(itemT.entityId, itemId), hasCard(sql`${itemT.description}`, itemId)));
  const descriptionCopies = await db
    .select({
      id: d.entityId,
      locale: d.locale,
      title: sql<string>`coalesce(${d.content} ->> 'name', '')`,
    })
    .from(d)
    .where(
      and(
        eq(d.entityType, 'catalog_item'),
        ne(d.locale, SHARED),
        ne(d.entityId, itemId),
        hasCard(sql`${d.content} -> 'description'`, itemId),
      ),
    );
  const items = versions('item', [...descriptions, ...descriptionCopies]);

  return [
    ...pages,
    ...posts,
    ...items,
    ...(await menuUses(db, eq(schema.navItems.catalogItemId, itemId), primary)),
  ];
}

/** Where a category is used: catalog lists that show its first items, and menu items. */
export async function catalogCategoryUses(
  db: Executor,
  categoryId: string,
  primary: string,
): Promise<CatalogUse[]> {
  const pages = await pagesWhere(
    db,
    and(
      eq(b.type, 'catalog-list'),
      sql`${b.data} ->> 'mode' = 'category'`,
      sql`${b.data} ->> 'categoryId' = ${categoryId}`,
    )!,
    (block) =>
      sql`${block} ->> 'type' = 'catalog-list' and ${block} -> 'data' ->> 'mode' = 'category' and ${block} -> 'data' ->> 'categoryId' = ${categoryId}`,
  );
  return [
    ...pages,
    ...(await menuUses(db, eq(schema.navItems.catalogCategoryId, categoryId), primary)),
  ];
}

const namesType = (data: SQL, type: SQL, key: string) =>
  sql`((${type} = 'category-entry' and ${data} ->> 'catalogType' = ${key}) or (${type} = 'hero' and ${data} -> 'selector' ->> 'catalogType' = ${key}))`;

/** Where a catalog type is used: category entries and selector bars by its key, menu items. */
export async function catalogTypeUses(
  db: Executor,
  type: { id: string; key: string },
  primary: string,
): Promise<CatalogUse[]> {
  const pages = await pagesWhere(db, namesType(sql`${b.data}`, sql`${b.type}`, type.key), (block) =>
    namesType(sql`${block} -> 'data'`, sql`${block} ->> 'type'`, type.key),
  );
  return [...pages, ...(await menuUses(db, eq(schema.navItems.catalogTypeId, type.id), primary))];
}

/**
 * Of the given catalog items, those that do not exist. The existing ones are locked against
 * deletion until the transaction ends.
 */
export async function missingCatalogItems(
  db: Executor,
  ids: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Set();
  const rows = await db
    .select({ id: schema.catalogItems.id })
    .from(schema.catalogItems)
    .where(inArray(schema.catalogItems.id, wanted))
    .for('key share');
  const found = new Set(rows.map((row) => row.id));
  return new Set(wanted.filter((id) => !found.has(id)));
}

/**
 * Form fields of blocks that name a catalog item, category or type that does not exist, e.g.
 * `blocks.2.data.itemIds.0`, `blocks.0.data.selector.catalogType` or `blocks.1.data.body` for a
 * card. Existing records are locked against deletion until the transaction ends.
 */
export async function unknownCatalogReferences(
  db: Executor,
  blocks: readonly Block[],
): Promise<string[]> {
  const items: { field: string; id: string }[] = [];
  const categories: { field: string; id: string }[] = [];
  const types: { field: string; key: string }[] = [];
  blocks.forEach((block, index) => {
    const refs = blockCatalogRefs(block);
    const at = (path: string) => `blocks.${index}.data.${path}`;
    items.push(...refs.items.map((ref) => ({ field: at(ref.path), id: ref.id })));
    categories.push(...refs.categories.map((ref) => ({ field: at(ref.path), id: ref.id })));
    types.push(...refs.types.map((ref) => ({ field: at(ref.path), key: ref.key })));
  });
  const fields: string[] = [];
  const missing = await missingCatalogItems(
    db,
    items.map((ref) => ref.id),
  );
  fields.push(...items.filter((ref) => missing.has(ref.id)).map((ref) => ref.field));
  if (categories.length > 0) {
    const rows = await db
      .select({ id: schema.categories.id })
      .from(schema.categories)
      .where(inArray(schema.categories.id, [...new Set(categories.map((ref) => ref.id))]))
      .for('key share');
    const found = new Set(rows.map((row) => row.id));
    fields.push(...categories.filter((ref) => !found.has(ref.id)).map((ref) => ref.field));
  }
  if (types.length > 0) {
    const rows = await db
      .select({ key: schema.catalogTypes.key })
      .from(schema.catalogTypes)
      .where(inArray(schema.catalogTypes.key, [...new Set(types.map((ref) => ref.key))]))
      .for('key share');
    const found = new Set(rows.map((row) => row.key));
    fields.push(...types.filter((ref) => !found.has(ref.key)).map((ref) => ref.field));
  }
  return [...new Set(fields)];
}

/**
 * Keeps a change of a type's key apart from the pages that may name the type. Saving or
 * publishing a page (`use`) locks its working copy and then the types its blocks name; the key
 * change (`change`) locks the type and then rewrites the working copies that name it, so the two
 * at once would wait for each other. Taken first in both, before any row; pages do not hold
 * each other back (docs/adr/0041).
 */
export async function lockTypeKeys(tx: Executor, mode: 'use' | 'change'): Promise<void> {
  const key = sql`hashtext('bluepax:catalog:type-keys')`;
  await tx.execute(
    mode === 'use'
      ? sql`select pg_advisory_xact_lock_shared(${key})`
      : sql`select pg_advisory_xact_lock(${key})`,
  );
}

/**
 * Gives the blocks that name a catalog type by its key the new key: the category entry and the
 * Hero's selector bar, in the live blocks of pages, in their working copies and in their
 * version snapshots (so a rollback still finds the type). Returns how many live blocks changed.
 */
export async function renameTypeInBlocks(tx: Executor, from: string, to: string): Promise<number> {
  const entries = await tx
    .update(b)
    .set({ data: sql`jsonb_set(${b.data}, '{catalogType}', to_jsonb(${to}::text))` })
    .where(and(eq(b.type, 'category-entry'), sql`${b.data} ->> 'catalogType' = ${from}`))
    .returning({ id: b.id });
  const heroes = await tx
    .update(b)
    .set({ data: sql`jsonb_set(${b.data}, '{selector,catalogType}', to_jsonb(${to}::text))` })
    .where(and(eq(b.type, 'hero'), sql`${b.data} -> 'selector' ->> 'catalogType' = ${from}`))
    .returning({ id: b.id });
  // The same change on every block of a stored list of blocks.
  const renamed = (blocks: SQL) => sql`(
    select coalesce(jsonb_agg(
      case
        when block ->> 'type' = 'category-entry' and block -> 'data' ->> 'catalogType' = ${from}
          then jsonb_set(block, '{data,catalogType}', to_jsonb(${to}::text))
        when block ->> 'type' = 'hero' and block -> 'data' -> 'selector' ->> 'catalogType' = ${from}
          then jsonb_set(block, '{data,selector,catalogType}', to_jsonb(${to}::text))
        else block
      end order by position), '[]'::jsonb)
    from jsonb_array_elements(${blocks}) with ordinality as listed(block, position))`;
  const names = (blocks: SQL) =>
    inBlocks(blocks, namesType(sql`block -> 'data'`, sql`block ->> 'type'`, from));
  const copyBlocks = sql`${d.content} -> 'blocks'`;
  await tx
    .update(d)
    .set({ content: sql`jsonb_set(${d.content}, '{blocks}', ${renamed(copyBlocks)})` })
    .where(and(eq(d.entityType, 'page'), names(copyBlocks)));
  const r = schema.revisions;
  const snapshotBlocks = sql`${r.snapshot} -> 'content' -> 'blocks'`;
  await tx
    .update(r)
    .set({
      snapshot: sql`jsonb_set(${r.snapshot}, '{content,blocks}', ${renamed(snapshotBlocks)})`,
    })
    .where(and(eq(r.entityType, 'page'), names(snapshotBlocks)));
  return entries.length + heroes.length;
}
