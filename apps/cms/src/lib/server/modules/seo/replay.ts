// The one replay of the audit log (docs/adr/0023): before the redirect table existed, moved
// live addresses were only logged — `pages.slug_change` and `posts.slug_change` at publication,
// `posts.{category,tag,author}_slug_change` on saving, `site.routes_change` with every moved
// address. At the first startup with the table, these entries become its 301s, oldest first, so
// a later move of the same content collapses the chain. Slug changes are placed in the route
// templates of their time (the current ones with the later template changes undone). A marker
// in the settings (`seo.replay`) makes it run once; the table's lock makes concurrent startups
// wait for the first.
import { schema, type Database } from '@bluepax/db';
import { routePath, type RouteKind, type RouteTemplates } from '@bluepax/presets';
import { asc, eq, inArray } from 'drizzle-orm';
import { contentPaths, currentRouting, type RoutableType } from '../../content/routes.ts';
import { normalizeSource, normalizeTarget } from './paths.ts';
import { RedirectPlan } from './plan.ts';
import {
  allEntries,
  applyPlan,
  auditAuto,
  lockRedirects,
  type RedirectActor,
  type RedirectMeta,
} from './store.ts';

export const REPLAY_KEY = 'seo.replay';

const SLUG_ACTIONS: Readonly<Record<string, RoutableType>> = {
  'pages.slug_change': 'page',
  'posts.slug_change': 'post',
  'posts.category_slug_change': 'postCategory',
  'posts.tag_slug_change': 'tag',
  'posts.author_slug_change': 'author',
};
const ROUTES_ACTION = 'site.routes_change';

interface SlugDetails {
  locale?: unknown;
  from?: unknown;
  to?: unknown;
  /** Pages and posts: false for a change of an address that was not live (before M2). */
  published?: unknown;
  /** Authors: whether the author page was public. */
  public?: unknown;
}

interface RoutesDetails {
  before?: Partial<Record<RouteKind, string>>;
  addresses?: { type?: unknown; id?: unknown; locale?: unknown; from?: unknown; to?: unknown }[];
}

const SYSTEM: RedirectActor = { id: null, ip: null };

/** Runs the replay unless it ran before; returns the number of entries it wrote, or null. */
export async function replayRedirectHistory(db: Database): Promise<number | null> {
  return db.transaction(async (tx) => {
    await lockRedirects(tx);
    const [done] = await tx
      .select({ key: schema.settings.key })
      .from(schema.settings)
      .where(eq(schema.settings.key, REPLAY_KEY));
    if (done) return null;

    const a = schema.auditLog;
    const log = await tx
      .select({ id: a.id, action: a.action, targetId: a.targetId, details: a.details })
      .from(a)
      .where(inArray(a.action, [...Object.keys(SLUG_ACTIONS), ROUTES_ACTION]))
      .orderBy(asc(a.id));
    const markDone = (written: number) =>
      tx.insert(schema.settings).values({
        key: REPLAY_KEY,
        value: { at: new Date().toISOString(), entries: log.length, written },
      });
    // A new instance (not even initialised yet) has no history to replay.
    if (log.length === 0) {
      await markDone(0);
      return 0;
    }

    const setup = await currentRouting(tx);
    // The templates each entry was written under, newest first: undo the template changes.
    const templatesAt: RouteTemplates[] = new Array(log.length);
    let templates: RouteTemplates = setup.templates;
    for (let i = log.length - 1; i >= 0; i--) {
      templatesAt[i] = templates;
      const entry = log[i]!;
      if (entry.action === ROUTES_ACTION) {
        const before = (entry.details as RoutesDetails).before ?? {};
        templates = { ...templates, ...before };
      }
    }

    const homes = new Set(
      (
        await tx
          .select({ id: schema.pages.id })
          .from(schema.pages)
          .where(eq(schema.pages.isHome, true))
      ).map((p) => p.id),
    );
    const live = await contentPaths(tx, setup);
    const plan = new RedirectPlan<RedirectMeta>(await allEntries(tx));
    const move = (type: RoutableType, id: string, locale: string, from: string, to: string) => {
      const source = normalizeSource(from);
      const target = normalizeTarget(to);
      if (source === null || target === null || source === target) return;
      plan.move(
        source,
        target,
        { source: 'auto', contentType: type, contentId: id, locale },
        live.has(source),
      );
    };

    log.forEach((entry, i) => {
      if (entry.action === ROUTES_ACTION) {
        for (const address of (entry.details as RoutesDetails).addresses ?? []) {
          const { type, id, locale, from, to } = address;
          if (
            typeof type === 'string' &&
            typeof id === 'string' &&
            typeof locale === 'string' &&
            typeof from === 'string' &&
            typeof to === 'string'
          ) {
            move(type as RoutableType, id, locale, from, to);
          }
        }
        return;
      }
      const type = SLUG_ACTIONS[entry.action]!;
      const details = entry.details as SlugDetails;
      const { locale, from, to } = details;
      if (typeof locale !== 'string' || typeof from !== 'string' || typeof to !== 'string') return;
      if (details.published === false || (type === 'author' && details.public !== true)) return;
      if (!entry.targetId) return;
      const route: RouteKind = type === 'page' && homes.has(entry.targetId) ? 'home' : type;
      const template = templatesAt[i]![route];
      move(
        type,
        entry.targetId,
        locale,
        routePath(template, { locale, slug: from }),
        routePath(template, { locale, slug: to }),
      );
    });

    const { changes } = await applyPlan(tx, plan, SYSTEM);
    await auditAuto(tx, SYSTEM, 'replay', changes, null);
    await markDone(changes.written.length);
    return changes.written.length;
  });
}
