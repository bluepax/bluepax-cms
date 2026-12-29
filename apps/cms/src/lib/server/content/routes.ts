// Addresses of routable content (docs/spec/README.md chapter 16, "路由模板"; docs/adr/0011).
// Every frontend address comes from the route templates of the instance configuration: the
// addresses of a content item per language, all published addresses (sitemap, 301s when a
// template changes) and the resolution of a path, which `GET /routes/resolve` of the Delivery
// API returns: content first, then the redirect table of `seo` (301 / 410, docs/adr/0023). A
// language that is not published has no address and never falls back.
import { isSlug } from '@bluepax/core';
import { allQueries, schema, type Executor } from '@bluepax/db';
import {
  isCatalogKey,
  isListRoute,
  LIST_ROUTE_KINDS,
  type ListRouteKind,
  matchRoute,
  ROUTE_KINDS,
  type RouteMatch,
  routePath,
  type InstanceConfig,
  type RouteKind,
  type RouteTemplates,
} from '@bluepax/presets';
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { instanceSettings } from '../instance.ts';
import { locationOf, normalizeSource } from '../modules/seo/paths.ts';

/**
 * Content types with an address; the home page is a page with its own template. Pages and
 * posts have an address in a language once published there; categories and tags have no
 * status, so a translation is enough; authors need a public author page too (chapter 7).
 *
 * The catalog (chapter 16, "路由模板"; docs/adr/0039), while its module is active and the catalog
 * type is enabled: a category has an address in the languages it has a version in; an item
 * where it is published and its category has a version; a type where it has a category.
 *
 * The two list pages (chapter 16; docs/adr/0069) are no content of their own: all posts, in the
 * languages with a published post, and all post categories, in those with a category version —
 * unless their template is empty. Their ID here is their type; it is null everywhere outside
 * (the APIs, the redirect table).
 */
export type RoutableType =
  | 'page'
  | 'post'
  | 'postCategory'
  | 'tag'
  | 'author'
  | 'catalogType'
  | 'catalogCategory'
  | 'catalogItem'
  | ListRouteKind;

export const CATALOG_TYPES = ['catalogType', 'catalogCategory', 'catalogItem'] as const;
export type CatalogRoutable = (typeof CATALOG_TYPES)[number];

export function isCatalogRoutable(type: string): type is CatalogRoutable {
  return (CATALOG_TYPES as readonly string[]).includes(type);
}

export interface ContentRef {
  type: RoutableType;
  /** For the list pages: their type (`listRef`). */
  id: string;
}

/** A list page, where a content item is expected. */
export const listRef = (type: ListRouteKind): ContentRef & { type: ListRouteKind } => ({
  type,
  id: type,
});

/** The list page that shows content of a type, if any: its languages follow that content. */
export function listPageOf(type: RoutableType): ListRouteKind | null {
  return type === 'post' ? 'postList' : type === 'postCategory' ? 'postCategoryList' : null;
}

/** One language of a content item that has an address. */
export interface RouteEntry extends ContentRef {
  /** The template it uses: `home` for the home page, else the same as its type. */
  route: RouteKind;
  locale: string;
  /** The slug of the language; a catalog type's key; empty for a list page. */
  slug: string;
  /** Catalog content: the key of its catalog type, for `{type}`. */
  typeKey?: string;
  /** Catalog categories and items: the category's slug in this language, for `{category}`. */
  category?: string;
}

export interface ContentAddress extends RouteEntry {
  path: string;
}

/** What the routing needs from the configuration. */
export interface RoutingSetup {
  templates: RouteTemplates;
  /** Content language codes in configuration order, e.g. `zh-CN`. */
  languages: string[];
  primary: string;
  /** Whether the catalog module is switched on: its content has addresses only then. */
  catalog: boolean;
}

export function routingSetup(
  config: Pick<InstanceConfig, 'frontend' | 'languages' | 'modules'>,
): RoutingSetup {
  return {
    templates: config.frontend.routes,
    languages: config.languages.content.map((l) => l.code),
    primary: config.languages.primary,
    catalog: config.modules.enabled.includes('catalog'),
  };
}

export async function currentRouting(db: Executor): Promise<RoutingSetup> {
  return routingSetup(await instanceSettings(db));
}

export function entryPath(templates: RouteTemplates, entry: RouteEntry): string {
  return routePath(templates[entry.route], {
    locale: entry.locale,
    slug: entry.slug,
    type: entry.typeKey,
    category: entry.category,
  });
}

// ---------------------------------------------------------------------------------------------
// Lookups

interface EntryFilter {
  id?: string;
  /** Any of these IDs (never empty). */
  ids?: readonly string[];
  locale?: string;
  slug?: string;
  /** Pages only: just the home page. */
  home?: boolean;
  /** Catalog content: of the catalog type with this key. */
  typeKey?: string;
  /** Catalog items: in the category with this slug (in the item's language). */
  category?: string;
  /** Catalog items: in this category. */
  categoryId?: string;
  /** Catalog content of switched-off types too (`AddressScope.hidden`). */
  hidden?: boolean;
}

/** Which addresses to give. */
export interface AddressScope {
  /**
   * With the catalog addresses that answer 404 for now because their type or the module is
   * switched off: they come back with the switch, so a move or a deletion meanwhile leaves the
   * same 301s and 410s as any other time (docs/adr/0041).
   */
  hidden?: boolean;
}

interface TranslationColumns {
  entityId: AnyPgColumn;
  locale: AnyPgColumn;
  slug: AnyPgColumn;
}

function conditions(t: TranslationColumns, filter: EntryFilter, ...more: SQL[]): SQL | undefined {
  return and(
    filter.id === undefined ? undefined : eq(t.entityId, filter.id),
    filter.ids === undefined ? undefined : inArray(t.entityId, [...filter.ids]),
    filter.locale === undefined ? undefined : eq(t.locale, filter.locale),
    filter.slug === undefined ? undefined : eq(t.slug, filter.slug),
    ...more,
  );
}

/** The languages of content of one type that have an address. */
async function entriesOf(
  db: Executor,
  type: RoutableType,
  filter: EntryFilter = {},
): Promise<RouteEntry[]> {
  switch (type) {
    case 'page': {
      const t = schema.pagesTranslations;
      const rows = await db
        .select({ id: t.entityId, locale: t.locale, slug: t.slug, isHome: schema.pages.isHome })
        .from(t)
        .innerJoin(schema.pages, eq(schema.pages.id, t.entityId))
        .where(
          conditions(
            t,
            filter,
            eq(t.status, 'published'),
            ...(filter.home ? [eq(schema.pages.isHome, true)] : []),
          ),
        );
      return rows.map((r) => ({
        type,
        route: r.isHome ? 'home' : 'page',
        id: r.id,
        locale: r.locale,
        slug: r.slug,
      }));
    }
    case 'post': {
      const t = schema.postsTranslations;
      const rows = await db
        .select({ id: t.entityId, locale: t.locale, slug: t.slug })
        .from(t)
        .where(conditions(t, filter, eq(t.status, 'published')));
      return rows.map((r) => ({ type, route: type, ...r }));
    }
    case 'postCategory':
    case 'tag': {
      const t = type === 'tag' ? schema.tagsTranslations : schema.postCategoriesTranslations;
      const rows = await db
        .select({ id: t.entityId, locale: t.locale, slug: t.slug })
        .from(t)
        .where(conditions(t, filter));
      return rows.map((r) => ({ type, route: type, ...r }));
    }
    case 'author': {
      const t = schema.authorsTranslations;
      const rows = await db
        .select({ id: t.entityId, locale: t.locale, slug: t.slug })
        .from(t)
        .innerJoin(schema.authors, eq(schema.authors.id, t.entityId))
        .where(conditions(t, filter, eq(schema.authors.publicPage, true)));
      return rows.map((r) => ({ type, route: type, ...r }));
    }
    case 'postList':
    case 'postCategoryList': {
      // One entry per language with something to list.
      if (filter.id !== undefined && filter.id !== type) return [];
      if (filter.ids !== undefined && !filter.ids.includes(type)) return [];
      const posts = schema.postsTranslations;
      const categories = schema.postCategoriesTranslations;
      const rows =
        type === 'postList'
          ? await db
              .selectDistinct({ locale: posts.locale })
              .from(posts)
              .where(
                and(
                  eq(posts.status, 'published'),
                  filter.locale === undefined ? undefined : eq(posts.locale, filter.locale),
                ),
              )
          : await db
              .selectDistinct({ locale: categories.locale })
              .from(categories)
              .where(
                filter.locale === undefined ? undefined : eq(categories.locale, filter.locale),
              );
      return rows.map((r) => ({ ...listRef(type), route: type, locale: r.locale, slug: '' }));
    }
    case 'catalogType': {
      // One entry per language the type has a category in.
      const types = schema.catalogTypes;
      const c = schema.categories;
      const ct = schema.categoriesTranslations;
      const rows = await db
        .selectDistinct({ id: types.id, key: types.key, locale: ct.locale })
        .from(types)
        .innerJoin(c, eq(c.catalogTypeId, types.id))
        .innerJoin(ct, eq(ct.entityId, c.id))
        .where(
          and(
            filter.hidden ? undefined : eq(types.enabled, true),
            filter.id === undefined ? undefined : eq(types.id, filter.id),
            filter.ids === undefined ? undefined : inArray(types.id, [...filter.ids]),
            filter.locale === undefined ? undefined : eq(ct.locale, filter.locale),
            filter.slug === undefined ? undefined : eq(types.key, filter.slug),
            filter.typeKey === undefined ? undefined : eq(types.key, filter.typeKey),
          ),
        );
      return rows.map((r) => ({
        type,
        route: type,
        id: r.id,
        locale: r.locale,
        slug: r.key,
        typeKey: r.key,
      }));
    }
    case 'catalogCategory': {
      const types = schema.catalogTypes;
      const c = schema.categories;
      const t = schema.categoriesTranslations;
      const rows = await db
        .select({ id: t.entityId, locale: t.locale, slug: t.slug, key: types.key })
        .from(t)
        .innerJoin(c, eq(c.id, t.entityId))
        .innerJoin(types, eq(types.id, c.catalogTypeId))
        .where(
          conditions(
            t,
            filter,
            ...(filter.hidden ? [] : [eq(types.enabled, true)]),
            ...(filter.typeKey === undefined ? [] : [eq(types.key, filter.typeKey)]),
          ),
        );
      return rows.map((r) => ({
        type,
        route: type,
        id: r.id,
        locale: r.locale,
        slug: r.slug,
        typeKey: r.key,
        category: r.slug,
      }));
    }
    case 'catalogItem': {
      // The category must have a version in the item's language (docs/adr/0038): items that
      // went live before that rule have no address in a language their category lacks.
      const types = schema.catalogTypes;
      const items = schema.catalogItems;
      const t = schema.catalogItemsTranslations;
      const ct = schema.categoriesTranslations;
      const rows = await db
        .select({
          id: t.entityId,
          locale: t.locale,
          slug: t.slug,
          key: types.key,
          category: ct.slug,
        })
        .from(t)
        .innerJoin(items, eq(items.id, t.entityId))
        .innerJoin(ct, and(eq(ct.entityId, items.categoryId), eq(ct.locale, t.locale)))
        .innerJoin(types, eq(types.id, items.catalogTypeId))
        .where(
          conditions(
            t,
            filter,
            eq(t.status, 'published'),
            ...(filter.hidden ? [] : [eq(types.enabled, true)]),
            ...(filter.typeKey === undefined ? [] : [eq(types.key, filter.typeKey)]),
            ...(filter.category === undefined ? [] : [eq(ct.slug, filter.category)]),
            ...(filter.categoryId === undefined ? [] : [eq(items.categoryId, filter.categoryId)]),
          ),
        );
      return rows.map((r) => ({
        type,
        route: type,
        id: r.id,
        locale: r.locale,
        slug: r.slug,
        typeKey: r.key,
        category: r.category,
      }));
    }
  }
}

const TYPES: readonly RoutableType[] = [
  'page',
  'post',
  'postCategory',
  'tag',
  'author',
  ...LIST_ROUTE_KINDS,
  ...CATALOG_TYPES,
];

/** Whether the frontend has pages of this route: only a list page's template may be empty. */
const offered = (templates: RouteTemplates, route: RouteKind) => templates[route] !== '';

/** The keys of every catalog type, enabled or not: reserved as slugs of pages and posts. */
export async function catalogTypeKeys(db: Executor): Promise<string[]> {
  const rows = await db.select({ key: schema.catalogTypes.key }).from(schema.catalogTypes);
  return rows.map((r) => r.key);
}

/** Every address of the frontend's content, e.g. for the sitemap. */
export async function publishedAddresses(
  db: Executor,
  templates: RouteTemplates,
  /** Only content that uses one of these templates. */
  routes: readonly RouteKind[] = ROUTE_KINDS,
  /** Whether the catalog module is on (`RoutingSetup.catalog`): its content counts only then. */
  catalog = true,
  { hidden = false }: AddressScope = {},
): Promise<ContentAddress[]> {
  const types = TYPES.filter(
    (type) =>
      (catalog || hidden || !isCatalogRoutable(type)) &&
      (type === 'page' || offered(templates, type)) &&
      routes.some((route) => route === type || (route === 'home' && type === 'page')),
  );
  // In a transaction when the templates are saved (addressChanges).
  const entries = await allQueries(
    db,
    types.map((type) => () => entriesOf(db, type, { hidden })),
  );
  return entries
    .flat()
    .filter((entry) => routes.includes(entry.route))
    .map((entry) => ({ ...entry, path: entryPath(templates, entry) }));
}

/** The address of a content item per language that has one, in configuration order. */
export async function contentAddresses(
  db: Executor,
  setup: RoutingSetup,
  ref: ContentRef,
  { hidden = false }: AddressScope = {},
): Promise<Record<string, string>> {
  if (!setup.catalog && !hidden && isCatalogRoutable(ref.type)) return {};
  if (isListRoute(ref.type) && !offered(setup.templates, ref.type)) return {};
  const entries = await entriesOf(db, ref.type, { id: ref.id, hidden });
  const result: Record<string, string> = {};
  for (const locale of setup.languages) {
    const entry = entries.find((e) => e.locale === locale);
    if (entry) result[locale] = entryPath(setup.templates, entry);
  }
  return result;
}

/** `contentAddresses` of many items of one type at once, by ID. */
export async function addressesOf(
  db: Executor,
  setup: RoutingSetup,
  type: RoutableType,
  ids: readonly string[],
): Promise<Map<string, Record<string, string>>> {
  const result = new Map<string, Record<string, string>>(ids.map((id) => [id, {}]));
  if (ids.length === 0 || (!setup.catalog && isCatalogRoutable(type))) return result;
  if (isListRoute(type) && !offered(setup.templates, type)) return result;
  const entries = await entriesOf(db, type, { ids: [...new Set(ids)] });
  for (const locale of setup.languages) {
    for (const entry of entries) {
      if (entry.locale === locale)
        result.get(entry.id)![locale] = entryPath(setup.templates, entry);
    }
  }
  return result;
}

/**
 * The catalog's addresses (none while its module is off): all of them, those of the catalog
 * type with a key, or those a category shows on — its own, its items' and its type's.
 */
export async function catalogAddresses(
  db: Executor,
  setup: RoutingSetup,
  scope: { typeKey?: string; categoryId?: string } & AddressScope = {},
): Promise<ContentAddress[]> {
  const { hidden = false } = scope;
  if (!setup.catalog && !hidden) return [];
  const withPath = (entries: RouteEntry[]) =>
    entries.map((entry) => ({ ...entry, path: entryPath(setup.templates, entry) }));
  if (scope.categoryId !== undefined) {
    const categories = await entriesOf(db, 'catalogCategory', { id: scope.categoryId, hidden });
    const typeKey = categories[0]?.typeKey;
    if (typeKey === undefined) return [];
    return withPath([
      ...(await entriesOf(db, 'catalogType', { typeKey, hidden })),
      ...categories,
      ...(await entriesOf(db, 'catalogItem', { categoryId: scope.categoryId, hidden })),
    ]);
  }
  const filter = { hidden, ...(scope.typeKey !== undefined && { typeKey: scope.typeKey }) };
  const entries = await allQueries(
    db,
    CATALOG_TYPES.map((type) => () => entriesOf(db, type, filter)),
  );
  return withPath(entries.flat());
}

// ---------------------------------------------------------------------------------------------
// Template changes

export interface AddressChange extends ContentRef {
  locale: string;
  from: string;
  to: string;
}

/**
 * Published addresses that a change of the templates moves (chapter 16: they get a 301, and the
 * admin confirms their number first). The 301s themselves are written by `seo` (docs/adr/0023).
 * Catalog addresses count while their type or the module is switched off too (`hidden`). A list
 * page that is switched off moves nowhere: its old address answers 404.
 */
export async function addressChanges(
  db: Executor,
  before: RouteTemplates,
  after: RouteTemplates,
): Promise<AddressChange[]> {
  const changed = ROUTE_KINDS.filter(
    (kind) => before[kind] !== after[kind] && offered(after, kind),
  );
  if (changed.length === 0) return [];
  const addresses = await publishedAddresses(db, before, changed, true, { hidden: true });
  return addresses
    .map((a) => ({
      type: a.type,
      id: a.id,
      locale: a.locale,
      from: a.path,
      to: entryPath(after, a),
    }))
    .filter((change) => change.from !== change.to)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}

/**
 * Addresses that are in both lists (same content and language) at different paths: what a
 * change moved, e.g. a new key of a catalog type or a new slug of a category, which moves its
 * items too. Content that lost its address is not in it.
 */
export function movedAddresses(
  before: readonly ContentAddress[],
  after: readonly ContentAddress[],
): AddressChange[] {
  const key = (a: ContentAddress) => `${a.type} ${a.id} ${a.locale}`;
  const now = new Map(after.map((a) => [key(a), a.path]));
  return before
    .flatMap((a) => {
      const to = now.get(key(a));
      return to === undefined || to === a.path
        ? []
        : [{ type: a.type, id: a.id, locale: a.locale, from: a.path, to }];
    })
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}

// ---------------------------------------------------------------------------------------------
// Resolving paths

/** Longer paths are never addresses; they are not looked up. */
const MAX_PATH_LENGTH = 1000;

export type Resolution =
  | {
      status: 200;
      type: RoutableType;
      route: RouteKind;
      /** Null for the list pages. */
      id: string | null;
      /** The content language, e.g. `zh-CN`. */
      locale: string;
      /**
       * The slug of that language, e.g. for `GET /pages/{slug}`; a catalog type's key; empty for
       * a list page.
       */
      slug: string;
      /** Catalog content: the key of its type, for `GET /catalog/{type}/…`. */
      catalogType?: string;
      /** Catalog categories and items: the category's slug in this language. */
      category?: string;
      path: string;
      /** The address in every language that has one, the requested one included. */
      alternates: Record<string, string>;
    }
  /** A path or, for an entry of the redirect table, an absolute URL of another site. */
  | { status: 301; location: string }
  /** Deleted content (the redirect table, docs/adr/0023). */
  | { status: 410 }
  | { status: 404 };

const NOT_FOUND: Resolution = { status: 404 };

/** The home address of the primary language, where `/` leads. */
function rootTarget(setup: RoutingSetup): Resolution {
  return { status: 301, location: routePath(setup.templates.home, { locale: setup.primary }) };
}

/** Lowercase and without trailing slashes (chapter 16), `/` for the root. */
function canonicalPath(path: string): string {
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 0x2f) end--;
  return path.slice(0, end).toLowerCase();
}

/**
 * What the frontend answers for a path (chapter 16, `GET /routes/resolve`): the content with its
 * addresses in every language, a 301, a 410 or a 404. `/` leads to the primary language's home
 * page, the home page's own slug to the home address, and a path with capitals or a trailing
 * slash to the lowercase address without it, if that is content. A path that is no content is
 * looked up in the redirect table: content always comes first.
 */
export async function resolvePath(
  db: Executor,
  setup: RoutingSetup,
  path: string,
): Promise<Resolution> {
  if (!path.startsWith('/') || path.length > MAX_PATH_LENGTH) return NOT_FOUND;
  const canonical = canonicalPath(path);
  if (canonical === '/') return rootTarget(setup);
  const found = await lookup(db, setup, canonical);
  if (found.status === 404) return redirectAt(db, path);
  if (canonical === path || found.status !== 200) return found;
  return { status: 301, location: found.path };
}

/** The entry of the redirect table at a path, if any. */
async function redirectAt(db: Executor, path: string): Promise<Resolution> {
  const source = normalizeSource(path);
  if (source === null) return NOT_FOUND;
  const r = schema.redirects;
  const [entry] = await db
    .select({ to: r.toPath, status: r.status })
    .from(r)
    .where(eq(r.fromPath, source));
  if (!entry) return NOT_FOUND;
  if (entry.status === 410 || entry.to === null) return { status: 410 };
  return { status: 301, location: locationOf(entry.to) };
}

/**
 * Whether content answers at a path (200, or the 301 of the home page's own slug or of a
 * non-canonical spelling): such a path takes no entry of the redirect table.
 */
export async function contentAt(db: Executor, setup: RoutingSetup, path: string): Promise<boolean> {
  if (!path.startsWith('/') || path.length > MAX_PATH_LENGTH) return false;
  const canonical = canonicalPath(path);
  if (canonical === '/') return true;
  return (await lookup(db, setup, canonical)).status !== 404;
}

/**
 * Every path content answers at, for checks of many paths at once (`contentAt` of each): the
 * published addresses, and the page addresses of the home pages, which lead to the home address.
 */
export async function contentPaths(db: Executor, setup: RoutingSetup): Promise<Set<string>> {
  const addresses = await publishedAddresses(db, setup.templates, ROUTE_KINDS, setup.catalog);
  const paths = new Set(addresses.map((a) => a.path.toLowerCase()));
  for (const a of addresses) {
    if (a.route === 'home') paths.add(entryPath(setup.templates, { ...a, route: 'page' }));
  }
  return paths;
}

async function lookup(db: Executor, setup: RoutingSetup, path: string): Promise<Resolution> {
  const languages = new Map(setup.languages.map((code) => [code.toLowerCase(), code]));
  // Templates never share an address (routeTemplateIssues), so at most one finds content.
  for (const route of ROUTE_KINDS) {
    // An empty template (a list page that is switched off) fits no path.
    const match = matchRoute(setup.templates[route], path);
    const locale = match?.locale === undefined ? undefined : languages.get(match.locale);
    if (!match || !locale) continue;
    if (route === 'home') {
      const [home] = await entriesOf(db, 'page', { locale, home: true });
      if (home) return found(db, setup, home);
      continue;
    }
    if (isListRoute(route)) {
      const [entry] = await entriesOf(db, route, { locale });
      if (entry) return found(db, setup, entry);
      continue;
    }
    if (isCatalogRoutable(route)) {
      if (!setup.catalog) continue;
      const entry = await catalogEntry(db, route, locale, match);
      if (entry) return found(db, setup, entry);
      continue;
    }
    if (!match.slug || !isSlug(match.slug)) continue;
    const [entry] = await entriesOf(db, route, { locale, slug: match.slug });
    if (!entry) continue;
    // The home page also has a slug; its address is the home template's.
    if (entry.route !== route) {
      return { status: 301, location: entryPath(setup.templates, entry) };
    }
    return found(db, setup, entry);
  }
  return NOT_FOUND;
}

/** The catalog content at the placeholder values of a catalog template, if any. */
async function catalogEntry(
  db: Executor,
  route: CatalogRoutable,
  locale: string,
  match: RouteMatch,
): Promise<RouteEntry | undefined> {
  const { type: typeKey, category, slug } = match;
  if (!typeKey || !isCatalogKey(typeKey)) return undefined;
  if (route === 'catalogType') {
    return (await entriesOf(db, route, { locale, typeKey }))[0];
  }
  if (!category || !isSlug(category)) return undefined;
  if (route === 'catalogCategory') {
    return (await entriesOf(db, route, { locale, typeKey, slug: category }))[0];
  }
  if (!slug || !isSlug(slug)) return undefined;
  return (await entriesOf(db, route, { locale, typeKey, category, slug }))[0];
}

async function found(db: Executor, setup: RoutingSetup, entry: RouteEntry): Promise<Resolution> {
  return {
    status: 200,
    type: entry.type,
    route: entry.route,
    id: isListRoute(entry.type) ? null : entry.id,
    locale: entry.locale,
    slug: entry.slug,
    ...(entry.typeKey !== undefined && { catalogType: entry.typeKey }),
    ...(entry.category !== undefined && { category: entry.category }),
    path: entryPath(setup.templates, entry),
    alternates: await contentAddresses(db, setup, entry),
  };
}
