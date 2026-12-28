// Automatic entries of the redirect table (docs/spec/README.md chapter 16, docs/adr/0023),
// written in the transaction of the change that causes them:
//
// - a live address moves (a slug at publication or on saving a category, tag or public author;
//   a change of the route templates): 301 from the old address, and the entries that led there
//   follow; content that was offline meanwhile (an author: whose public page was switched off)
//   moves from the last address it had live;
// - content goes live: entries starting at its addresses are removed (content first);
// - content or a language of it is deleted for good: 410 at the addresses it had live, the last
//   live one for a language that was published once and is offline now; entries that led there
//   become 410 too.
import { schema, type Executor } from '@bluepax/db';
import {
  isListRoute,
  LIST_ROUTE_KINDS,
  routePath,
  type ListRouteKind,
  type RouteKind,
  type RouteTemplates,
} from '@bluepax/presets';
import { and, eq, inArray } from 'drizzle-orm';
import {
  catalogAddresses,
  contentAddresses,
  currentRouting,
  listPageOf,
  listRef,
  type CatalogRoutable,
  type ContentRef,
  type RoutableType,
  type RoutingSetup,
} from '../../content/routes.ts';
import {
  forgetOfflineAddresses,
  keepOfflineAddress,
  offlineAddresses,
} from '../../content/offline-addresses.ts';
import { latestRevision } from '../../content/working-copies.ts';
import { normalizeSource, normalizeTarget } from './paths.ts';
import { RedirectPlan } from './plan.ts';
import {
  applyPlan,
  auditAuto,
  liveCheck,
  lockRedirects,
  relevantEntries,
  type RedirectActor,
  type RedirectMeta,
} from './store.ts';

/** A live address that moved. */
export interface AddressMove {
  type: RoutableType;
  id: string;
  locale: string;
  from: string;
  to: string;
}

/** An address that deleted content had live. */
export interface GoneAddress {
  type: RoutableType;
  id: string;
  locale: string;
  path: string;
}

const autoMeta = (type: string, id: string, locale: string): RedirectMeta => ({
  source: 'auto',
  contentType: type,
  // A list page is no content of its own (docs/adr/0069).
  contentId: isListRoute(type) ? null : id,
  locale,
});

/**
 * Writes the 301s of moved addresses. `setup` is the routing after the change (the new route
 * templates); old addresses that content answers at after it (another item took them in the
 * same change) get no entry, and those with an entry of their own keep it.
 */
export async function recordMoves(
  tx: Executor,
  moves: readonly AddressMove[],
  actor: RedirectActor,
  reason: 'slug_change' | 'routes_change' | 'type_key_change' | 'replay',
  options: { setup?: RoutingSetup; content?: ContentRef | null } = {},
): Promise<void> {
  const valid = moves.flatMap((move) => {
    const from = normalizeSource(move.from);
    const to = normalizeTarget(move.to);
    return from === null || to === null || from === to ? [] : [{ ...move, from, to }];
  });
  if (valid.length === 0) return;
  await lockRedirects(tx);
  const setup = options.setup ?? (await currentRouting(tx));
  const live = await liveCheck(
    tx,
    setup,
    valid.map((m) => m.from),
  );
  const plan = new RedirectPlan<RedirectMeta>(
    await relevantEntries(
      tx,
      valid.flatMap((m) => [m.from, m.to]),
    ),
  );
  for (const move of valid) {
    // An entry that already starts at the old address was written while nothing was live there
    // (offline content, a switched-off catalog type): like `gone`, the move keeps it.
    const taken = live(move.from) || plan.get(move.from) !== undefined;
    plan.move(move.from, move.to, autoMeta(move.type, move.id, move.locale), taken);
  }
  const { changes } = await applyPlan(tx, plan, actor);
  await auditAuto(tx, actor, reason, changes, options.content ?? null);
}

/** The template content uses: its type's, or `home` for the home page. */
async function routeOf(tx: Executor, ref: ContentRef): Promise<RouteKind> {
  if (ref.type !== 'page') return ref.type;
  const [page] = await tx
    .select({ isHome: schema.pages.isHome })
    .from(schema.pages)
    .where(eq(schema.pages.id, ref.id));
  return page?.isHome ? 'home' : 'page';
}

/**
 * The 301 of a slug change of a live address: from the address with the old slug to the one
 * with the new slug (none for the home page, whose address has no slug). For content
 * without a publication (categories, tags); pages, posts and catalog items compare their
 * addresses before and after one (`recordPublication`), authors theirs before and after a save
 * (`recordAuthorSave`), as do catalog types and categories (`recordMoves` with
 * `movedAddresses`).
 */
export async function recordSlugMove(
  tx: Executor,
  part: {
    type: Exclude<RoutableType, CatalogRoutable | ListRouteKind | 'page' | 'post' | 'author'>;
    id: string;
    locale: string;
  },
  slugs: { from: string; to: string },
  actor: RedirectActor,
): Promise<void> {
  const setup = await currentRouting(tx);
  const template = setup.templates[part.type];
  const from = routePath(template, { locale: part.locale, slug: slugs.from });
  const to = routePath(template, { locale: part.locale, slug: slugs.to });
  if (from === to) return;
  await recordMoves(tx, [{ ...part, from, to }], actor, 'slug_change', {
    setup,
    content: { type: part.type, id: part.id },
  });
}

/**
 * Content went live (published, saved, made public): entries starting at its addresses are
 * removed, since content comes first. The first post or category of a language brings the page
 * that lists them along. Cheap when there are none, which is the usual case.
 */
export async function claimAddresses(
  tx: Executor,
  ref: ContentRef,
  actor: RedirectActor,
): Promise<void> {
  const setup = await currentRouting(tx);
  const list = listPageOf(ref.type);
  const addresses = [
    await contentAddresses(tx, setup, ref),
    list ? await contentAddresses(tx, setup, listRef(list)) : {},
  ].flatMap((byLocale) => Object.values(byLocale));
  await claimPaths(tx, addresses, actor, ref);
}

/**
 * The same for the list pages whose template was empty until now (docs/adr/0069). `setup` is the
 * routing after the change.
 */
export async function claimListPages(
  tx: Executor,
  setup: RoutingSetup,
  before: RouteTemplates,
  actor: RedirectActor,
): Promise<void> {
  for (const type of LIST_ROUTE_KINDS) {
    if (before[type] !== '') continue;
    const addresses = await contentAddresses(tx, setup, listRef(type));
    await claimPaths(tx, Object.values(addresses), actor, null);
  }
}

/**
 * The same for the catalog once a switched-off type (by key) or the module is on again: what was
 * entered at its addresses meanwhile goes. Nothing while the module is off.
 */
export async function claimCatalog(
  tx: Executor,
  actor: RedirectActor,
  scope: { typeKey?: string } = {},
): Promise<void> {
  const addresses = await catalogAddresses(tx, await currentRouting(tx), scope);
  await claimPaths(
    tx,
    addresses.map((address) => address.path),
    actor,
    null,
  );
}

async function claimPaths(
  tx: Executor,
  addresses: readonly string[],
  actor: RedirectActor,
  ref: ContentRef | null,
): Promise<void> {
  const sources = addresses.flatMap((path) => normalizeSource(path) ?? []);
  if (sources.length === 0) return;
  const r = schema.redirects;
  const rows = await tx.select({ path: r.fromPath }).from(r).where(inArray(r.fromPath, sources));
  const paths = rows.map((row) => row.path);
  if (paths.length === 0) return;
  await lockRedirects(tx);
  const plan = new RedirectPlan<RedirectMeta>(await relevantEntries(tx, paths));
  for (const path of paths) plan.remove(path);
  const { changes } = await applyPlan(tx, plan, actor);
  await auditAuto(tx, actor, 'publish', changes, ref);
}

/** Content published per language: what goes offline keeps its address (docs/adr/0041). */
const COPY_TYPES = { page: 'page', post: 'post', catalogItem: 'catalog_item' } as const;
type PublishedRef = ContentRef & { type: keyof typeof COPY_TYPES };

/** Keeps the address of a published language that is going offline; call it before. */
export async function keepAddress(tx: Executor, ref: PublishedRef, locale: string): Promise<void> {
  const addresses = await contentAddresses(tx, await currentRouting(tx), ref, { hidden: true });
  const path = addresses[locale];
  if (path !== undefined) {
    await keepOfflineAddress(tx, COPY_TYPES[ref.type], ref.id, locale, path);
  }
}

/**
 * The last address an offline language had live: the one kept when it was taken offline. For a
 * language that went offline before addresses were kept, the slug of its newest version snapshot
 * at today's other parts (`fallback`). Never the home address, unless the content is the home
 * page: that address belongs to whichever page is.
 */
async function lastAddress(
  tx: Executor,
  setup: RoutingSetup,
  ref: PublishedRef,
  locale: string,
  route: RouteKind,
  kept: ReadonlyMap<string, string>,
  fallback: (slug: string) => string | null,
): Promise<string | null> {
  let path = kept.get(locale) ?? null;
  if (path === null) {
    const previous = await latestRevision(tx, COPY_TYPES[ref.type], ref.id, locale);
    path = previous?.slug ? fallback(previous.slug) : null;
  }
  return route !== 'home' && path === routePath(setup.templates.home, { locale }) ? null : path;
}

/**
 * The addresses a publication of one language may move, by language: those that are live and,
 * when the language is offline, the last one it had live. Call it before anything is written,
 * and `recordPublication` after.
 */
export async function addressesBefore(
  tx: Executor,
  ref: PublishedRef,
  locale: string,
): Promise<Record<string, string>> {
  const setup = await currentRouting(tx);
  const addresses = await contentAddresses(tx, setup, ref, { hidden: true });
  if (addresses[locale] === undefined) {
    const [last] = await goneAddresses(tx, ref, [locale]);
    if (last) addresses[locale] = last.path;
  }
  return addresses;
}

/**
 * After a publication: a 301 from every address it moved — a new slug that of its language, a
 * new category of a catalog item those of every published language, a language that was offline
 * the one it had then — and content first: no entry starts at a live address.
 */
export async function recordPublication(
  tx: Executor,
  ref: PublishedRef,
  locale: string,
  before: Readonly<Record<string, string>>,
  actor: RedirectActor,
): Promise<void> {
  const setup = await currentRouting(tx);
  const now = await contentAddresses(tx, setup, ref, { hidden: true });
  const moves = Object.entries(before).flatMap(([code, from]) => {
    const to = now[code];
    return to === undefined || to === from ? [] : [{ ...ref, locale: code, from, to }];
  });
  await recordMoves(tx, moves, actor, 'slug_change', { setup, content: ref });
  await claimAddresses(tx, ref, actor);
  await forgetOfflineAddresses(tx, COPY_TYPES[ref.type], ref.id, locale);
}

/**
 * The addresses saving an author may move, by language: the live ones while the author page is
 * public, else the ones kept when it was switched off (docs/adr/0042). Call it before anything is
 * written, and `recordAuthorSave` after.
 */
export async function authorAddressesBefore(
  tx: Executor,
  id: string,
): Promise<Record<string, string>> {
  const kept = await offlineAddresses(tx, 'author', id);
  const live = await contentAddresses(tx, await currentRouting(tx), { type: 'author', id });
  return { ...Object.fromEntries(kept), ...live };
}

/**
 * After saving an author. While the author page is public: a 301 from every address that moved —
 * a new slug that of its language, a page that was switched on again those of every language —
 * and content first. While it is not: the addresses it had live are kept for that.
 */
export async function recordAuthorSave(
  tx: Executor,
  id: string,
  before: Readonly<Record<string, string>>,
  publicPage: boolean,
  actor: RedirectActor,
): Promise<void> {
  if (!publicPage) {
    for (const [locale, path] of Object.entries(before)) {
      await keepOfflineAddress(tx, 'author', id, locale, path);
    }
    return;
  }
  const ref = { type: 'author', id } as const;
  const setup = await currentRouting(tx);
  const now = await contentAddresses(tx, setup, ref);
  const moves = Object.entries(before).flatMap(([locale, from]) => {
    const to = now[locale];
    return to === undefined || to === from ? [] : [{ ...ref, locale, from, to }];
  });
  await recordMoves(tx, moves, actor, 'slug_change', { setup, content: ref });
  await claimAddresses(tx, ref, actor);
  await forgetOfflineAddresses(tx, 'author', id);
}

/**
 * The addresses deleted content leaves behind; call it before deleting. Pages, posts and catalog
 * items: the address of a published language, and of one that is offline now the last address it
 * had live (`lastAddress`). Categories and tags: every language (saved is live). Authors: every
 * language while the author page is public, else the addresses kept when it was switched off.
 * Catalog categories: every language. Catalog content
 * leaves its addresses behind while its type or the module is switched off too (docs/adr/0041).
 * A catalog type has none: it is deleted without categories, so its page was gone before. Nor do
 * the list pages: they answer 404 without content and come back with it (docs/adr/0069).
 * `locales` limits it to the languages being deleted.
 */
export async function goneAddresses(
  tx: Executor,
  ref: ContentRef,
  locales?: readonly string[],
): Promise<GoneAddress[]> {
  const setup = await currentRouting(tx);
  const { templates } = setup;
  const gone = (locale: string, path: string): GoneAddress => ({
    type: ref.type,
    id: ref.id,
    locale,
    path,
  });
  const at = (route: RouteKind, locale: string, slug: string): GoneAddress =>
    gone(locale, routePath(templates[route], { locale, slug }));
  const only = <T extends { locale: string }>(rows: T[]) =>
    locales ? rows.filter((r) => locales.includes(r.locale)) : rows;
  switch (ref.type) {
    case 'page':
    case 'post': {
      const part = { type: ref.type, id: ref.id };
      const t = ref.type === 'page' ? schema.pagesTranslations : schema.postsTranslations;
      const rows = only(
        await tx
          .select({ locale: t.locale, slug: t.slug, status: t.status })
          .from(t)
          .where(eq(t.entityId, ref.id)),
      );
      const route = await routeOf(tx, ref);
      const kept = await offlineAddresses(tx, ref.type, ref.id);
      const result: GoneAddress[] = [];
      for (const { locale, slug, status } of rows) {
        const address = (own: string) => routePath(templates[route], { locale, slug: own });
        const path =
          status === 'published'
            ? address(slug)
            : await lastAddress(tx, setup, part, locale, route, kept, address);
        if (path !== null) result.push(gone(locale, path));
      }
      return result;
    }
    case 'postCategory':
    case 'tag': {
      const t = ref.type === 'tag' ? schema.tagsTranslations : schema.postCategoriesTranslations;
      const rows = await tx
        .select({ locale: t.locale, slug: t.slug })
        .from(t)
        .where(eq(t.entityId, ref.id));
      return only(rows).map((row) => at(ref.type, row.locale, row.slug));
    }
    case 'author': {
      const t = schema.authorsTranslations;
      const rows = await tx
        .select({ locale: t.locale, slug: t.slug, publicPage: schema.authors.publicPage })
        .from(t)
        .innerJoin(schema.authors, eq(schema.authors.id, t.entityId))
        .where(eq(t.entityId, ref.id));
      const kept = await offlineAddresses(tx, 'author', ref.id);
      return only(rows).flatMap(({ locale, slug, publicPage }) => {
        if (publicPage) return [at('author', locale, slug)];
        const path = kept.get(locale);
        return path === undefined ? [] : [gone(locale, path)];
      });
    }
    case 'catalogType':
    case 'postList':
    case 'postCategoryList':
      return [];
    case 'catalogCategory': {
      const t = schema.categoriesTranslations;
      const rows = await tx
        .select({ locale: t.locale, slug: t.slug, key: schema.catalogTypes.key })
        .from(t)
        .innerJoin(schema.categories, eq(schema.categories.id, t.entityId))
        .innerJoin(schema.catalogTypes, eq(schema.catalogTypes.id, schema.categories.catalogTypeId))
        .where(eq(t.entityId, ref.id));
      return only(rows).map(({ locale, slug, key }) =>
        gone(locale, routePath(templates.catalogCategory, { locale, type: key, category: slug })),
      );
    }
    case 'catalogItem': {
      const part = { type: ref.type, id: ref.id };
      const t = schema.catalogItemsTranslations;
      const ct = schema.categoriesTranslations;
      const rows = only(
        await tx
          .select({
            locale: t.locale,
            slug: t.slug,
            status: t.status,
            key: schema.catalogTypes.key,
            // Null where the category has no version (any more).
            category: ct.slug,
          })
          .from(t)
          .innerJoin(schema.catalogItems, eq(schema.catalogItems.id, t.entityId))
          .innerJoin(
            schema.catalogTypes,
            eq(schema.catalogTypes.id, schema.catalogItems.catalogTypeId),
          )
          .leftJoin(
            ct,
            and(eq(ct.entityId, schema.catalogItems.categoryId), eq(ct.locale, t.locale)),
          )
          .where(eq(t.entityId, ref.id)),
      );
      const kept = await offlineAddresses(tx, COPY_TYPES[ref.type], ref.id);
      const result: GoneAddress[] = [];
      for (const { locale, slug, status, key, category } of rows) {
        const address = (own: string) =>
          category === null
            ? null
            : routePath(templates.catalogItem, { locale, type: key, category, slug: own });
        const path =
          status === 'published'
            ? address(slug)
            : await lastAddress(tx, setup, part, locale, ref.type, kept, address);
        if (path !== null) result.push(gone(locale, path));
      }
      return result;
    }
  }
}

/** Marks the addresses of deleted content as 410; call it after deleting. */
export async function recordGone(
  tx: Executor,
  addresses: readonly GoneAddress[],
  actor: RedirectActor,
  content: ContentRef,
): Promise<void> {
  const valid = addresses.flatMap((a) => {
    const path = normalizeSource(a.path);
    return path === null ? [] : [{ ...a, path }];
  });
  if (valid.length === 0) return;
  await lockRedirects(tx);
  const setup = await currentRouting(tx);
  const live = await liveCheck(
    tx,
    setup,
    valid.map((a) => a.path),
  );
  const plan = new RedirectPlan<RedirectMeta>(
    await relevantEntries(
      tx,
      valid.map((a) => a.path),
    ),
  );
  for (const a of valid) plan.gone(a.path, autoMeta(a.type, a.id, a.locale), live(a.path));
  const { changes } = await applyPlan(tx, plan, actor);
  await auditAuto(tx, actor, 'delete', changes, content);
}
