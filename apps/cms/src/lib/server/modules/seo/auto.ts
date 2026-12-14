// Automatic entries of the redirect table (docs/spec/README.md chapters 3 and 6, docs/adr/0023),
// written in the transaction of the change that causes them:
//
// - a live address moves (a slug at publication or on saving a category, tag or public author;
//   a change of the route templates): 301 from the old address, and the entries that led there
//   follow;
// - content goes live: entries starting at its addresses are removed (content first);
// - content or a language of it is deleted for good: 410 at the addresses it had live, the last
//   live one for a language that was published once and is offline now; entries that led there
//   become 410 too.
import { schema, type Executor } from '@bluepax/db';
import { routePath, type RouteKind } from '@bluepax/presets';
import { and, eq, inArray } from 'drizzle-orm';
import {
  contentAddresses,
  currentRouting,
  type CatalogRoutable,
  type ContentRef,
  type RoutableType,
  type RoutingSetup,
} from '../../content/routes.ts';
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
  contentId: id,
  locale,
});

/**
 * Writes the 301s of moved addresses. `setup` is the routing after the change (the new route
 * templates); old addresses that content answers at after it (another item took them in the
 * same change) get no entry.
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
    plan.move(move.from, move.to, autoMeta(move.type, move.id, move.locale), live(move.from));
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
 * with the new slug (none for the home page, whose address has no slug). Not for catalog
 * content, whose addresses need more than a slug: it compares its addresses before and after
 * (`recordMoves` with `movedAddresses`).
 */
export async function recordSlugMove(
  tx: Executor,
  part: { type: Exclude<RoutableType, CatalogRoutable>; id: string; locale: string },
  slugs: { from: string; to: string },
  actor: RedirectActor,
): Promise<void> {
  const setup = await currentRouting(tx);
  const template = setup.templates[await routeOf(tx, part)];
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
 * removed, since content comes first. Cheap when there are none, which is the usual case.
 */
export async function claimAddresses(
  tx: Executor,
  ref: ContentRef,
  actor: RedirectActor,
): Promise<void> {
  const setup = await currentRouting(tx);
  const paths = Object.values(await contentAddresses(tx, setup, ref)).flatMap((path) => {
    const source = normalizeSource(path);
    return source === null ? [] : [source];
  });
  if (paths.length === 0) return;
  const r = schema.redirects;
  const [taken] = await tx.select({ id: r.id }).from(r).where(inArray(r.fromPath, paths)).limit(1);
  if (!taken) return;
  await lockRedirects(tx);
  const plan = new RedirectPlan<RedirectMeta>(await relevantEntries(tx, paths));
  for (const path of paths) plan.remove(path);
  const { changes } = await applyPlan(tx, plan, actor);
  await auditAuto(tx, actor, 'publish', changes, ref);
}

/**
 * The addresses deleted content leaves behind; call it before deleting. Pages and posts: the
 * address of a published language, and of one that is offline now the last address it had
 * live (the slug of its newest version snapshot). Categories and tags: every language (saved is
 * live). Authors: every language while the author page is public. Catalog categories and items
 * (docs/adr/0039), while the catalog module is on and their type is enabled: a category in every
 * language; an item like a post, below its category's current slug in that language. A catalog
 * type has none: it is deleted without categories, so its page was gone before. `locales` limits
 * it to the languages being deleted.
 */
export async function goneAddresses(
  tx: Executor,
  ref: ContentRef,
  locales?: readonly string[],
): Promise<GoneAddress[]> {
  const setup = await currentRouting(tx);
  const { templates } = setup;
  const at = (route: RouteKind, locale: string, slug: string): GoneAddress => ({
    type: ref.type,
    id: ref.id,
    locale,
    path: routePath(templates[route], { locale, slug }),
  });
  const only = <T extends { locale: string }>(rows: T[]) =>
    locales ? rows.filter((r) => locales.includes(r.locale)) : rows;
  switch (ref.type) {
    case 'page':
    case 'post': {
      const t = ref.type === 'page' ? schema.pagesTranslations : schema.postsTranslations;
      const rows = only(
        await tx
          .select({ locale: t.locale, slug: t.slug, status: t.status })
          .from(t)
          .where(eq(t.entityId, ref.id)),
      );
      const route = await routeOf(tx, ref);
      const result: GoneAddress[] = [];
      for (const row of rows) {
        const slug =
          row.status === 'published'
            ? row.slug
            : (await latestRevision(tx, ref.type, ref.id, row.locale))?.slug;
        if (slug) result.push(at(route, row.locale, slug));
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
        .select({ locale: t.locale, slug: t.slug })
        .from(t)
        .innerJoin(schema.authors, eq(schema.authors.id, t.entityId))
        .where(and(eq(t.entityId, ref.id), eq(schema.authors.publicPage, true)));
      return only(rows).map((row) => at('author', row.locale, row.slug));
    }
    case 'catalogType':
      return [];
    case 'catalogCategory': {
      if (!setup.catalog) return [];
      const t = schema.categoriesTranslations;
      const rows = await tx
        .select({ locale: t.locale, slug: t.slug, key: schema.catalogTypes.key })
        .from(t)
        .innerJoin(schema.categories, eq(schema.categories.id, t.entityId))
        .innerJoin(schema.catalogTypes, eq(schema.catalogTypes.id, schema.categories.catalogTypeId))
        .where(and(eq(t.entityId, ref.id), eq(schema.catalogTypes.enabled, true)));
      return only(rows).map((row) => ({
        type: ref.type,
        id: ref.id,
        locale: row.locale,
        path: routePath(templates.catalogCategory, {
          locale: row.locale,
          type: row.key,
          category: row.slug,
        }),
      }));
    }
    case 'catalogItem': {
      if (!setup.catalog) return [];
      const t = schema.catalogItemsTranslations;
      const ct = schema.categoriesTranslations;
      const rows = only(
        await tx
          .select({
            locale: t.locale,
            slug: t.slug,
            status: t.status,
            key: schema.catalogTypes.key,
            category: ct.slug,
          })
          .from(t)
          .innerJoin(schema.catalogItems, eq(schema.catalogItems.id, t.entityId))
          .innerJoin(
            ct,
            and(eq(ct.entityId, schema.catalogItems.categoryId), eq(ct.locale, t.locale)),
          )
          .innerJoin(
            schema.catalogTypes,
            eq(schema.catalogTypes.id, schema.catalogItems.catalogTypeId),
          )
          .where(and(eq(t.entityId, ref.id), eq(schema.catalogTypes.enabled, true))),
      );
      const result: GoneAddress[] = [];
      for (const row of rows) {
        const slug =
          row.status === 'published'
            ? row.slug
            : (await latestRevision(tx, 'catalog_item', ref.id, row.locale))?.slug;
        if (!slug) continue;
        result.push({
          type: ref.type,
          id: ref.id,
          locale: row.locale,
          path: routePath(templates.catalogItem, {
            locale: row.locale,
            type: row.key,
            category: row.category,
            slug,
          }),
        });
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
