// The webhook outbox (docs/spec/README.md chapter 6, "Webhook 事件"; docs/adr/0022). An event is a
// row of `webhook_deliveries`, written in the transaction of the change it reports, next to its
// audit entry: it commits or rolls back with the change, so nothing is announced that did not
// happen, and nothing that happened is lost when the process stops after the commit. The worker
// hands pending rows to the `webhook` queue (relay.ts). Nothing is written while no webhook URL
// and secret are set.
import type { WebhookContentType, WebhookEvent, WebhookPayload } from '@bluepax/cms-client';
import { schema, type Executor } from '@bluepax/db';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { catalogAddresses, currentRouting, type ContentRef } from '../content/routes.ts';
import {
  catalogShownOn,
  pagesWithBlocks,
  pathUnion,
  SERVICE_NETWORK_BLOCK,
  snapshotPaths,
  USAGE_CONTENT,
  type PathSnapshot,
} from './paths.ts';

/** More affected paths than this become `allPaths` (refresh everything). */
export const MAX_PATHS = 500;

export interface WebhookFields {
  contentType: WebhookContentType | null;
  contentId: string | null;
  locale: string | null;
  paths: readonly string[];
  allPaths: boolean;
  pathChange: { from: string; to: string } | null;
}

const SITE_FIELDS: WebhookFields = {
  contentType: null,
  contentId: null,
  locale: null,
  paths: [],
  allPaths: true,
  pathChange: null,
};

/** Whether deliveries are written: a webhook URL and a secret are set. */
export async function webhooksEnabled(db: Executor): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.frontends.id })
    .from(schema.frontends)
    .where(and(isNotNull(schema.frontends.webhookUrl), isNotNull(schema.frontends.webhookSecret)));
  return row !== undefined;
}

/** The body of an event, as sent. Too many paths become `allPaths`. */
export function webhookPayload(
  event: WebhookEvent,
  fields: WebhookFields,
  occurredAt: Date = new Date(),
): WebhookPayload {
  const paths = [...new Set(fields.paths)].sort();
  const all = fields.allPaths || paths.length > MAX_PATHS;
  return {
    event,
    occurredAt: occurredAt.toISOString(),
    contentType: fields.contentType,
    contentId: fields.contentId,
    locale: fields.locale,
    paths: all ? [] : paths,
    allPaths: all,
    pathChange: fields.pathChange,
  };
}

/** Writes a delivery whatever the configuration; callers check it (or are admins who did). */
export async function writeDelivery(
  tx: Executor,
  payload: WebhookPayload,
  options: { createdBy?: string | null; resendOf?: string | null } = {},
): Promise<string> {
  const [row] = await tx
    .insert(schema.webhookDeliveries)
    .values({
      event: payload.event,
      payload: payload as unknown as Record<string, unknown>,
      createdBy: options.createdBy ?? null,
      resendOf: options.resendOf ?? null,
    })
    .returning({ id: schema.webhookDeliveries.id });
  return row!.id;
}

/** Writes an event when webhooks are on; returns the delivery ID, or null. */
export async function emitWebhook(
  tx: Executor,
  event: WebhookEvent,
  fields: WebhookFields,
): Promise<string | null> {
  if (!(await webhooksEnabled(tx))) return null;
  return writeDelivery(tx, webhookPayload(event, fields));
}

/**
 * `site.updated`: what `GET /site` returns changed (settings, menus, footer, publisher…), so
 * every page may look different. Written once per transaction: `now()` is the transaction's
 * start, which every row it inserts carries as `created_at`.
 */
export async function emitSiteUpdated(tx: Executor): Promise<void> {
  if (!(await webhooksEnabled(tx))) return;
  const d = schema.webhookDeliveries;
  const [already] = await tx
    .select({ id: d.id })
    .from(d)
    .where(and(eq(d.event, 'site.updated'), eq(d.createdAt, sql`now()`)));
  if (already) return;
  await writeDelivery(tx, webhookPayload('site.updated', SITE_FIELDS));
}

/**
 * `redirects.updated`: entries of the redirect table changed (docs/adr/0023); `paths` are their
 * sources. Written once per transaction like `site.updated`: a second change in the same
 * transaction adds its sources to the first event (past MAX_PATHS it becomes `allPaths`).
 */
export async function emitRedirectsUpdated(
  tx: Executor,
  sources: readonly string[],
): Promise<void> {
  if (!(await webhooksEnabled(tx))) return;
  const d = schema.webhookDeliveries;
  const [already] = await tx
    .select({ id: d.id, payload: d.payload })
    .from(d)
    .where(and(eq(d.event, 'redirects.updated'), eq(d.createdAt, sql`now()`)));
  const fields = (paths: readonly string[], allPaths: boolean): WebhookFields => ({
    contentType: null,
    contentId: null,
    locale: null,
    paths,
    allPaths,
    pathChange: null,
  });
  if (!already) {
    await writeDelivery(tx, webhookPayload('redirects.updated', fields(sources, false)));
    return;
  }
  const before = already.payload as unknown as WebhookPayload;
  const payload = webhookPayload(
    'redirects.updated',
    fields([...before.paths, ...sources], before.allPaths),
    new Date(before.occurredAt),
  );
  await tx
    .update(d)
    .set({ payload: payload as unknown as Record<string, unknown> })
    .where(eq(d.id, already.id));
}

/**
 * `regions.updated` (docs/adr/0036): regions, offices or relation types changed. `paths` are the
 * published pages with the service network block; a frontend with a page of its own for the
 * network refreshes that one by the event's name. Written once per transaction.
 */
export async function emitRegionsUpdated(tx: Executor): Promise<void> {
  if (!(await webhooksEnabled(tx))) return;
  const d = schema.webhookDeliveries;
  const [already] = await tx
    .select({ id: d.id })
    .from(d)
    .where(and(eq(d.event, 'regions.updated'), eq(d.createdAt, sql`now()`)));
  if (already) return;
  const paths = await pagesWithBlocks(tx, await currentRouting(tx), [SERVICE_NETWORK_BLOCK]);
  await writeDelivery(
    tx,
    webhookPayload('regions.updated', {
      contentType: null,
      contentId: null,
      locale: null,
      paths,
      allPaths: false,
      pathChange: null,
    }),
  );
}

/**
 * `catalog.updated` (docs/adr/0039): catalog types, categories, specs, options or brands changed.
 * They are live once saved and show on many addresses, so one event names the addresses of the
 * `scope` — a catalog type (by key), what a category shows on, or the whole catalog — and
 * `extra` ones, such as addresses that existed before the change — and the addresses outside
 * the catalog that show it (docs/adr/0040). A change of a category that a menu links to sends
 * `site.updated` as well. Catalog items send `content.*` events instead. Written once per transaction: a second change adds its paths to the first
 * event (past MAX_PATHS it becomes `allPaths`).
 */
export async function emitCatalogUpdated(
  tx: Executor,
  scope: { typeKey?: string; categoryId?: string } = {},
  extra: readonly string[] = [],
): Promise<void> {
  if (!(await webhooksEnabled(tx))) return;
  // A menu item that links to the category has its address from it: the menus change too.
  if (scope.categoryId) {
    const [linked] = await tx
      .select({ id: schema.navItems.id })
      .from(schema.navItems)
      .where(eq(schema.navItems.catalogCategoryId, scope.categoryId))
      .limit(1);
    if (linked) await emitSiteUpdated(tx);
  }
  const routing = await currentRouting(tx);
  const addresses = await catalogAddresses(tx, routing, scope);
  // Pages and posts that show the catalog in blocks, cards or related items change with it.
  const paths = [...addresses.map((a) => a.path), ...(await catalogShownOn(tx, routing)), ...extra];
  const d = schema.webhookDeliveries;
  const [already] = await tx
    .select({ id: d.id, payload: d.payload })
    .from(d)
    .where(and(eq(d.event, 'catalog.updated'), eq(d.createdAt, sql`now()`)));
  const fields = (all: readonly string[], allPaths: boolean): WebhookFields => ({
    contentType: null,
    contentId: null,
    locale: null,
    paths: all,
    allPaths,
    pathChange: null,
  });
  if (!already) {
    await writeDelivery(tx, webhookPayload('catalog.updated', fields(paths, false)));
    return;
  }
  const before = already.payload as unknown as WebhookPayload;
  const payload = webhookPayload(
    'catalog.updated',
    fields([...before.paths, ...paths], before.allPaths),
    new Date(before.occurredAt),
  );
  await tx
    .update(d)
    .set({ payload: payload as unknown as Record<string, unknown> })
    .where(eq(d.id, already.id));
}

/** Content events a tracker writes. */
export type ContentEvent = 'content.published' | 'content.unpublished' | 'content.deleted';

/** Records a content item's addresses before a change and writes its events after it. */
export interface ContentTracker {
  /**
   * Writes `event` with the paths before and after the change. With `slugChange`, a moved
   * address of that language adds `content.slug_changed`; when the item's addresses changed
   * and a menu links to it, `site.updated` follows (the menus of `GET /site` changed).
   */
  emit(event: ContentEvent, options: { locale: string | null; slugChange?: string }): Promise<void>;
}

/** Menu items link to pages, posts, post categories and catalog records (`nav_items`). */
async function linkedFromMenu(tx: Executor, ref: ContentRef): Promise<boolean> {
  const n = schema.navItems;
  const column =
    ref.type === 'page'
      ? n.pageId
      : ref.type === 'post'
        ? n.postId
        : ref.type === 'postCategory'
          ? n.postCategoryId
          : ref.type === 'catalogItem'
            ? n.catalogItemId
            : ref.type === 'catalogCategory'
              ? n.catalogCategoryId
              : undefined;
  if (!column) return false;
  const [row] = await tx.select({ id: n.id }).from(n).where(eq(column, ref.id)).limit(1);
  return row !== undefined;
}

const sameAddresses = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([locale, path]) => b[locale] === path);

/**
 * Starts tracking a content item for its webhook events; call it after locking the item and
 * before changing it. Null while webhooks are off, so nothing is computed then.
 */
export async function trackContent(
  tx: Executor,
  ref: { type: Exclude<WebhookContentType, 'media'>; id: string },
): Promise<ContentTracker | null> {
  if (!(await webhooksEnabled(tx))) return null;
  const setup = await currentRouting(tx);
  const before = await snapshotPaths(tx, setup, ref);
  return {
    async emit(event, options) {
      const after = await snapshotPaths(tx, setup, ref);
      const fields: WebhookFields = {
        contentType: ref.type,
        contentId: ref.id,
        locale: options.locale,
        paths: pathUnion(before, after),
        allPaths: false,
        pathChange: null,
      };
      await writeDelivery(tx, webhookPayload(event, fields));
      if (options.slugChange !== undefined) {
        const from = before.own[options.slugChange];
        const to = after.own[options.slugChange];
        if (from && to && from !== to) {
          await writeDelivery(
            tx,
            webhookPayload('content.slug_changed', {
              ...fields,
              locale: options.slugChange,
              pathChange: { from, to },
            }),
          );
        }
      }
      if (!sameAddresses(before.own, after.own) && (await linkedFromMenu(tx, ref))) {
        await emitSiteUpdated(tx);
      }
    },
  };
}

/**
 * `media.origin_changed` (docs/adr/0030): every media URL the APIs return may have changed, so the
 * frontend refreshes everything. Written in the transaction that switches the origin.
 */
export async function emitMediaOriginChanged(tx: Executor): Promise<void> {
  await emitWebhook(tx, 'media.origin_changed', SITE_FIELDS);
}

/**
 * `media.replaced`: the pages of every record that uses the media item, live or in a working
 * copy; a use by the site settings (logo, icon, publisher) or the SEO defaults (the default
 * share image) affects every page.
 */
export async function emitMediaReplaced(tx: Executor, mediaId: string): Promise<void> {
  if (!(await webhooksEnabled(tx))) return;
  await writeDelivery(tx, webhookPayload('media.replaced', await mediaFields(tx, mediaId)));
}

/**
 * `media.processed` (docs/adr/0028): the worker made new derived files of a media item, so the
 * pages that use it can now offer them. Same paths as `media.replaced`; an item used nowhere
 * sends nothing.
 */
export async function emitMediaProcessed(tx: Executor, mediaId: string): Promise<void> {
  if (!(await webhooksEnabled(tx))) return;
  const fields = await mediaFields(tx, mediaId);
  if (fields.usages === 0) return;
  await writeDelivery(tx, webhookPayload('media.processed', fields));
}

/** The payload fields of a media event: the paths of every record that uses the item. */
async function mediaFields(tx: Executor, mediaId: string) {
  const u = schema.mediaUsages;
  const usages = await tx
    .selectDistinct({ module: u.module, targetType: u.targetType, targetId: u.targetId })
    .from(u)
    .where(eq(u.mediaId, mediaId));
  const all = usages.some((usage) => usage.module === 'site' || usage.module === 'seo');
  const snapshots: PathSnapshot[] = [];
  if (!all) {
    const setup = await currentRouting(tx);
    for (const usage of usages) {
      const type = USAGE_CONTENT[`${usage.module}/${usage.targetType}`];
      if (type) snapshots.push(await snapshotPaths(tx, setup, { type, id: usage.targetId }));
    }
    // An office's logo shows on the pages with the service network block (docs/adr/0036).
    if (usages.some((usage) => usage.module === 'regions')) {
      snapshots.push({
        own: {},
        related: await pagesWithBlocks(tx, setup, [SERVICE_NETWORK_BLOCK]),
      });
    }
    // A brand's logo shows on the items of the brand and on the lists with them; the event
    // names every catalog address rather than look for them (docs/adr/0039).
    if (usages.some((usage) => usage.module === 'catalog' && usage.targetType === 'brand')) {
      snapshots.push({
        own: {},
        related: (await catalogAddresses(tx, setup)).map((a) => a.path),
      });
    }
  }
  return {
    usages: usages.length,
    contentType: 'media' as const,
    contentId: mediaId,
    locale: null,
    paths: all ? [] : pathUnion(...snapshots),
    allPaths: all,
    pathChange: null,
  };
}
