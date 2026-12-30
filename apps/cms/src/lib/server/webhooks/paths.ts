// Affected paths of webhook events (docs/spec/README.md chapter 16: "Webhook 的受影响路径" come
// from the route templates; docs/adr/0022). A snapshot holds the addresses of a content item in
// every language and the pages that show it — taken before and after a change, their union is
// what the frontend refreshes, so old and new addresses are both in it.
import { schema, type Executor } from '@bluepax/db';
import type { ListRouteKind } from '@bluepax/presets';
import { and, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { hasCard } from '../modules/catalog/references.ts';
import {
  addressesOf,
  contentAddresses,
  listRef,
  type ContentRef,
  type RoutableType,
  type RoutingSetup,
} from '../content/routes.ts';

/** The addresses of a content item and of the pages that show it, at one moment. */
export interface PathSnapshot {
  /** The item's own address per language that has one. */
  own: Record<string, string>;
  /** Addresses of pages that list or show it (category pages, post lists…). */
  related: string[];
}

/** Blocks whose pages list posts, so they change with any post (docs/adr/0022). */
export const POST_LIST_BLOCKS = ['featured-posts', 'latest-posts'] as const;

const values = (map: Map<string, Record<string, string>>) =>
  [...map.values()].flatMap((byLocale) => Object.values(byLocale));

/** Block whose pages show regions and offices (docs/adr/0036). */
export const SERVICE_NETWORK_BLOCK = 'service-network';

/** Blocks whose pages list categories or items of the catalog (docs/adr/0040). */
export const CATALOG_BLOCKS = ['category-entry', 'catalog-list'] as const;

/** Addresses of the published page languages that have one of the blocks. */
export function pagesWithBlocks(
  db: Executor,
  setup: RoutingSetup,
  types: readonly string[],
): Promise<string[]> {
  return pagesWhere(db, setup, inArray(schema.pageBlocks.type, [...types]));
}

/** Addresses of the published page languages that have a block matching the condition. */
async function pagesWhere(db: Executor, setup: RoutingSetup, blocks: SQL): Promise<string[]> {
  const t = schema.pagesTranslations;
  const rows = await db
    .selectDistinct({ id: t.entityId, locale: t.locale })
    .from(schema.pageBlocks)
    .innerJoin(t, eq(t.id, schema.pageBlocks.translationId))
    .where(and(blocks, eq(t.status, 'published')));
  if (rows.length === 0) return [];
  const addresses = await addressesOf(
    db,
    setup,
    'page',
    rows.map((r) => r.id),
  );
  return rows.flatMap((r) => {
    const path = addresses.get(r.id)?.[r.locale];
    return path ? [path] : [];
  });
}

/** Published pages with a post list, in the languages they are published in. */
const postListPages = (db: Executor, setup: RoutingSetup) =>
  pagesWithBlocks(db, setup, POST_LIST_BLOCKS);

/** The addresses of the page of all posts or of all categories, in every language that has it. */
const listAddresses = async (db: Executor, setup: RoutingSetup, type: ListRouteKind) =>
  Object.values(await contentAddresses(db, setup, listRef(type)));

/** IDs linked to a post: its categories, tags and authors. */
async function linksOfPost(db: Executor, postId: string) {
  const categories = await db
    .select({ id: schema.postCategoryLinks.categoryId })
    .from(schema.postCategoryLinks)
    .where(eq(schema.postCategoryLinks.postId, postId));
  const tags = await db
    .select({ id: schema.postTagLinks.tagId })
    .from(schema.postTagLinks)
    .where(eq(schema.postTagLinks.postId, postId));
  const authors = await db
    .select({ id: schema.postAuthorLinks.authorId })
    .from(schema.postAuthorLinks)
    .where(eq(schema.postAuthorLinks.postId, postId));
  return {
    postCategory: categories.map((r) => r.id),
    tag: tags.map((r) => r.id),
    author: authors.map((r) => r.id),
  };
}

/**
 * Addresses that show a catalog item besides its own (docs/adr/0039): its category's and its
 * type's pages, which list it, and the items that name it as a related item.
 */
async function catalogItemRelated(
  db: Executor,
  setup: RoutingSetup,
  itemId: string,
): Promise<string[]> {
  const [item] = await db
    .select({
      typeId: schema.catalogItems.catalogTypeId,
      categoryId: schema.catalogItems.categoryId,
    })
    .from(schema.catalogItems)
    .where(eq(schema.catalogItems.id, itemId));
  if (!item) return [];
  const relating = await db
    .select({ id: schema.catalogItemRelations.itemId })
    .from(schema.catalogItemRelations)
    .where(eq(schema.catalogItemRelations.relatedId, itemId));
  return [
    ...values(await addressesOf(db, setup, 'catalogType', [item.typeId])),
    ...values(await addressesOf(db, setup, 'catalogCategory', [item.categoryId])),
    ...values(
      await addressesOf(
        db,
        setup,
        'catalogItem',
        relating.map((r) => r.id),
      ),
    ),
  ];
}

/**
 * Addresses outside the catalog that show it (docs/adr/0040): published pages with a catalog
 * block, a Hero with the selector bar or a catalog item card in their rich text, posts that
 * relate to catalog items or show a card, and catalog items whose description shows a card.
 * With `itemId` the cards and related items are those of that item only; the catalog blocks
 * count in any case, since a list by category or the item counts of a category entry change
 * with any item.
 */
export async function catalogShownOn(
  db: Executor,
  setup: RoutingSetup,
  itemId?: string,
): Promise<string[]> {
  if (!setup.catalog) return [];
  const b = schema.pageBlocks;
  const pages = await pagesWhere(
    db,
    setup,
    or(
      inArray(b.type, [...CATALOG_BLOCKS]),
      and(eq(b.type, 'hero'), sql`jsonb_typeof(${b.data} -> 'selector') = 'object'`),
      and(inArray(b.type, ['text-media', 'rich-text']), hasCard(sql`${b.data} -> 'body'`, itemId)),
    )!,
  );
  const link = schema.postCatalogItems;
  const pt = schema.postsTranslations;
  const relating = await db
    .selectDistinct({ id: link.postId })
    .from(link)
    .where(itemId === undefined ? undefined : eq(link.itemId, itemId));
  const showing = await db
    .selectDistinct({ id: pt.entityId })
    .from(pt)
    .where(hasCard(sql`${pt.body}`, itemId));
  const it = schema.catalogItemsTranslations;
  const describing = await db
    .selectDistinct({ id: it.entityId })
    .from(it)
    .where(
      and(
        hasCard(sql`${it.description}`, itemId),
        itemId === undefined ? undefined : ne(it.entityId, itemId),
      ),
    );
  const ids = (rows: { id: string }[]) => [...new Set(rows.map((row) => row.id))];
  return [
    ...pages,
    ...values(await addressesOf(db, setup, 'post', ids([...relating, ...showing]))),
    ...values(await addressesOf(db, setup, 'catalogItem', ids(describing))),
  ];
}

/** Posts linked to a category, tag or author. */
async function postsOf(
  db: Executor,
  ref: { type: 'postCategory' | 'tag' | 'author'; id: string },
): Promise<string[]> {
  const rows =
    ref.type === 'postCategory'
      ? await db
          .select({ id: schema.postCategoryLinks.postId })
          .from(schema.postCategoryLinks)
          .where(eq(schema.postCategoryLinks.categoryId, ref.id))
      : ref.type === 'tag'
        ? await db
            .select({ id: schema.postTagLinks.postId })
            .from(schema.postTagLinks)
            .where(eq(schema.postTagLinks.tagId, ref.id))
        : await db
            .select({ id: schema.postAuthorLinks.postId })
            .from(schema.postAuthorLinks)
            .where(eq(schema.postAuthorLinks.authorId, ref.id));
  return rows.map((r) => r.id);
}

/**
 * The addresses a change of `ref` may affect, as they are now: its own in every language, and
 * for posts the category, tag and author pages, the page of all posts and the pages with post
 * lists; for categories, tags and authors the posts that name them, the same lists (their cards
 * name them) and, for categories, the page of all categories; for catalog items
 * the pages of their category and type, the items related to them and the pages, posts and
 * items that show them outside the catalog (`catalogShownOn`). Pages show nothing of each
 * other (menus are `site.updated`); catalog types and categories send `catalog.updated`.
 */
export async function snapshotPaths(
  db: Executor,
  setup: RoutingSetup,
  ref: ContentRef,
): Promise<PathSnapshot> {
  const own = await contentAddresses(db, setup, ref);
  const related: string[] = [];
  if (ref.type === 'post') {
    const links = await linksOfPost(db, ref.id);
    for (const type of ['postCategory', 'tag', 'author'] as const) {
      related.push(...values(await addressesOf(db, setup, type, links[type])));
    }
    related.push(...(await listAddresses(db, setup, 'postList')));
    related.push(...(await postListPages(db, setup)));
  } else if (ref.type === 'catalogItem') {
    if (setup.catalog) {
      related.push(...(await catalogItemRelated(db, setup, ref.id)));
      related.push(...(await catalogShownOn(db, setup, ref.id)));
    }
  } else if (ref.type === 'catalogCategory') {
    // The type's page lists its categories with their covers, and so do the category entries of
    // pages (`catalogShownOn` names every page with a catalog block).
    const [category] = await db
      .select({ typeId: schema.categories.catalogTypeId })
      .from(schema.categories)
      .where(eq(schema.categories.id, ref.id));
    if (category) {
      related.push(...values(await addressesOf(db, setup, 'catalogType', [category.typeId])));
      related.push(...(await catalogShownOn(db, setup)));
    }
  } else if (ref.type === 'postCategory' || ref.type === 'tag' || ref.type === 'author') {
    const posts = await postsOf(db, { type: ref.type, id: ref.id });
    related.push(...values(await addressesOf(db, setup, 'post', posts)));
    related.push(...(await listAddresses(db, setup, 'postList')));
    if (ref.type === 'postCategory') {
      related.push(...(await listAddresses(db, setup, 'postCategoryList')));
    }
    related.push(...(await postListPages(db, setup)));
  }
  return { own, related };
}

/** Sorted, without duplicates. */
export function pathUnion(...snapshots: (PathSnapshot | undefined)[]): string[] {
  const all = new Set<string>();
  for (const snapshot of snapshots) {
    if (!snapshot) continue;
    for (const path of Object.values(snapshot.own)) all.add(path);
    for (const path of snapshot.related) all.add(path);
  }
  return [...all].sort();
}

/** Media usage targets (module/targetType) and the content they belong to. */
export const USAGE_CONTENT: Readonly<Record<string, RoutableType>> = {
  'pages/page': 'page',
  'posts/post': 'post',
  'posts/category': 'postCategory',
  'posts/tag': 'tag',
  'posts/author': 'author',
  'catalog/catalog_item': 'catalogItem',
  'catalog/catalog_category': 'catalogCategory',
};
