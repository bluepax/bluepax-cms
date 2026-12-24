// The sync of Google Search Console (docs/spec/README.md chapter 14, "看板"; docs/adr/0058):
// once a day and whenever an admin asks. It brings back Google's final web search data — the
// latest 10 days every time, 90 days after a change of the property or the default country —
// then the submitted sitemaps, then the index status of up to 200 addresses of the sitemap.
// Everything lands in local tables; the pages never ask Google. Each step replaces what it
// wrote before, so a retry does no harm.
import type { ModuleRegistry } from '@bluepax/core';
import { schema, type Database } from '@bluepax/db';
import type { StorageDriver } from '@bluepax/storage';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { GSC_LIMITS } from '#lib/insights.ts';
import { daysBefore, zonedDay } from '../../dashboard.ts';
import { deliveryContext } from '../../delivery/context.ts';
import { sitemapAddresses, type SitemapAddress } from '../../delivery/seo-data.ts';
import { instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import { googleCountry, storedCountry } from './countries.ts';
import {
  inProperty,
  inspectUrl,
  listSitemaps,
  querySearchAnalytics,
  type SearchAnalyticsRow,
} from './gsc-api.ts';
import { GSC_SOURCE, GSC_TIME_ZONE, gscProperty, type GscSyncDetails } from './gsc.ts';
import {
  serviceAccountKey,
  type GoogleContext,
  type GoogleEndpoints,
  type GoogleError,
  type GoogleResult,
} from './google.ts';

/** Rows of one insert. */
const INSERT_SLICE = 500;
/** Inspections that fail in a row before the rest is left for the next sync. */
const INSPECTION_FAILURES = 3;

export type GscSyncError = GoogleError | 'credentials_unreadable';

/** Errors another attempt an hour later cannot fix: the job is not retried for them. */
const FINAL_ERRORS: ReadonlySet<GscSyncError> = new Set([
  'auth_failed',
  'permission_denied',
  'not_found',
  'credentials_unreadable',
]);

/** Thrown so the queue tries again later; the failure is recorded already. */
export class GscSyncFailed extends Error {
  override name = 'GscSyncFailed';
  readonly code: GscSyncError;
  constructor(code: GscSyncError) {
    super(`the Search Console sync failed: ${code}`);
    this.code = code;
  }
}

class Stop extends Error {
  readonly code: GscSyncError;
  constructor(code: GscSyncError) {
    super(code);
    this.code = code;
  }
}

export interface GscSyncContext {
  db: Database;
  encryptionKey: Buffer;
  endpoints: GoogleEndpoints;
  /** For the sitemap's addresses, read the way the Delivery API lists them. */
  registry: ModuleRegistry;
  storage: StorageDriver;
  /** ORIGIN; only media addresses would use it, and the sitemap has none. */
  origin: string | undefined;
  fetch?: typeof fetch;
  now?: Date;
}

export type GscSyncResult =
  | { status: 'done'; details: GscSyncDetails }
  | { status: 'failed'; error: GscSyncError }
  | { status: 'skipped' };

const s = schema.dataSourceSyncs;

function unwrap<T>(result: GoogleResult<T>): T {
  if (!result.ok) throw new Stop(result.error);
  return result.data;
}

async function slices<T>(rows: T[], insert: (slice: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_SLICE) await insert(rows.slice(i, i + INSERT_SLICE));
}

const metrics = (row: SearchAnalyticsRow) => ({
  clicks: row.clicks,
  impressions: row.impressions,
  positionSum: row.position * row.impressions,
});

/** A page address without what does not tell pages apart for the sitemap. */
const bare = (url: string) => url.replace(/[?#].*$/, '').replace(/\/+$/, '');

/** The search data of the days Google has final data for, within the window. */
async function syncSearchData(
  ctx: GscSyncContext,
  google: GoogleContext,
  property: string,
  country: string,
  window: { first: string; last: string },
  locales: Map<string, string>,
  touch: () => Promise<void>,
): Promise<string[]> {
  const { db } = ctx;
  const days = unwrap(
    await querySearchAnalytics(google, property, {
      startDate: window.first,
      endDate: window.last,
      dimensions: ['date'],
      rowLimit: GSC_LIMITS.backfillDays + 10,
    }),
  )
    .map((row) => row.keys[0]!)
    .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= window.first && day <= window.last)
    .sort();
  // '' is "all countries"; the default country gets rows of its own.
  const scopes = country ? ['', country] : [''];
  const filterOf = (scope: string) => (scope ? (googleCountry(scope) ?? undefined) : undefined);
  for (const day of days) {
    const ask = (dimensions: ('query' | 'page' | 'country' | 'device')[], scope = '') =>
      querySearchAnalytics(google, property, {
        startDate: day,
        endDate: day,
        dimensions,
        rowLimit: GSC_LIMITS.rowsPerDay,
        ...(filterOf(scope) && { country: filterOf(scope)! }),
      });
    const totals = new Map<
      string,
      ReturnType<typeof metrics> & { country: string; device: string }
    >();
    for (const row of unwrap(await ask(['country', 'device']))) {
      const key = { country: storedCountry(row.keys[0]!), device: row.keys[1]!.toLowerCase() };
      const id = `${key.country} ${key.device}`;
      const sum = totals.get(id);
      const add = metrics(row);
      if (sum) {
        sum.clicks += add.clicks;
        sum.impressions += add.impressions;
        sum.positionSum += add.positionSum;
      } else totals.set(id, { ...key, ...add });
    }
    const queries: (typeof schema.gscQueriesDaily.$inferInsert)[] = [];
    const pages: (typeof schema.gscPagesDaily.$inferInsert)[] = [];
    for (const scope of scopes) {
      // A default country Google has no code for has no rows of its own.
      if (scope && !filterOf(scope)) continue;
      for (const row of unwrap(await ask(['query'], scope))) {
        queries.push({ day, country: scope, query: row.keys[0]!, ...metrics(row) });
      }
      for (const row of unwrap(await ask(['page'], scope))) {
        const page = row.keys[0]!;
        pages.push({
          day,
          country: scope,
          page,
          locale: locales.get(bare(page)) ?? null,
          ...metrics(row),
        });
      }
    }
    await db.transaction(async (tx) => {
      await tx.delete(schema.gscDaily).where(eq(schema.gscDaily.day, day));
      await tx.delete(schema.gscQueriesDaily).where(eq(schema.gscQueriesDaily.day, day));
      await tx.delete(schema.gscPagesDaily).where(eq(schema.gscPagesDaily.day, day));
      await slices(
        [...totals.values()].map((row) => ({ day, ...row })),
        (slice) => tx.insert(schema.gscDaily).values(slice),
      );
      await slices(queries, (slice) =>
        tx.insert(schema.gscQueriesDaily).values(slice).onConflictDoNothing(),
      );
      await slices(pages, (slice) =>
        tx.insert(schema.gscPagesDaily).values(slice).onConflictDoNothing(),
      );
    });
    await touch();
  }
  return days;
}

/** Queries with their pages over the latest 28 days of final data: replaced as a whole. */
async function syncQueryPages(
  ctx: GscSyncContext,
  google: GoogleContext,
  property: string,
  country: string,
  dataThrough: string,
): Promise<void> {
  const rows: (typeof schema.gscQueryPages.$inferInsert)[] = [];
  for (const scope of country ? ['', country] : ['']) {
    const filter = scope ? googleCountry(scope) : null;
    if (scope && !filter) continue;
    const found = unwrap(
      await querySearchAnalytics(google, property, {
        startDate: daysBefore(dataThrough, GSC_LIMITS.snapshotDays - 1),
        endDate: dataThrough,
        dimensions: ['query', 'page'],
        rowLimit: GSC_LIMITS.snapshotRows,
        ...(filter && { country: filter }),
      }),
    );
    for (const row of found) {
      rows.push({
        country: scope,
        query: row.keys[0]!,
        page: row.keys[1]!,
        clicks: row.clicks,
        impressions: row.impressions,
      });
    }
  }
  await ctx.db.transaction(async (tx) => {
    await tx.delete(schema.gscQueryPages);
    await slices(rows, (slice) =>
      tx.insert(schema.gscQueryPages).values(slice).onConflictDoNothing(),
    );
  });
}

async function syncSitemaps(
  ctx: GscSyncContext,
  google: GoogleContext,
  property: string,
): Promise<number> {
  const sitemaps = unwrap(await listSitemaps(google, property));
  await ctx.db.transaction(async (tx) => {
    await tx.delete(schema.gscSitemaps);
    await slices(sitemaps, (slice) =>
      tx.insert(schema.gscSitemaps).values(slice).onConflictDoNothing(),
    );
  });
  return sitemaps.length;
}

/**
 * The order addresses get their turn in: home pages first (every day), then those never
 * inspected, the most recently changed first, then those inspected longest ago.
 */
export function inspectionOrder<
  T extends { url: string; home: boolean; inspectedAt: Date | null; modifiedAt: Date | null },
>(rows: T[]): T[] {
  const time = (date: Date | null) => date?.getTime() ?? 0;
  return [...rows].sort((a, b) => {
    if (a.home !== b.home) return a.home ? -1 : 1;
    if ((a.inspectedAt === null) !== (b.inspectedAt === null))
      return a.inspectedAt === null ? -1 : 1;
    const order =
      a.inspectedAt === null
        ? time(b.modifiedAt) - time(a.modifiedAt)
        : time(a.inspectedAt) - time(b.inspectedAt);
    return order !== 0 ? order : a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });
}

/**
 * Keeps one row per address of the sitemap and inspects those whose turn it is. Trouble with
 * single addresses or with the quota ends the round, not the sync.
 */
async function syncInspections(
  ctx: GscSyncContext,
  google: GoogleContext,
  property: string,
  addresses: SitemapAddress[],
  touch: () => Promise<void>,
): Promise<{ inspected: number; inspection: string }> {
  const { db } = ctx;
  const t = schema.gscInspections;
  const listed = new Map(addresses.map((address) => [address.url, address]));
  await db.transaction(async (tx) => {
    const known = await tx.select({ url: t.url }).from(t);
    const gone = known.filter((row) => !listed.has(row.url)).map((row) => row.url);
    await slices(gone, (slice) => tx.delete(t).where(inArray(t.url, slice)));
    await slices([...listed.values()], (slice) =>
      tx
        .insert(t)
        .values(
          slice.map((address) => ({
            url: address.url,
            path: address.path,
            locale: address.locale,
            home: address.home,
            modifiedAt: address.lastModified,
          })),
        )
        .onConflictDoUpdate({
          target: t.url,
          set: {
            path: sql`excluded.path`,
            locale: sql`excluded.locale`,
            home: sql`excluded.home`,
            modifiedAt: sql`excluded.modified_at`,
          },
        }),
    );
  });
  if (listed.size === 0) return { inspected: 0, inspection: 'none' };
  const rows = await db
    .select({ url: t.url, home: t.home, inspectedAt: t.inspectedAt, modifiedAt: t.modifiedAt })
    .from(t);
  const mine = rows.filter((row) => inProperty(property, row.url));
  if (mine.length === 0) return { inspected: 0, inspection: 'outside_property' };
  let inspected = 0;
  let failures = 0;
  for (const row of inspectionOrder(mine).slice(0, GSC_LIMITS.inspectionsPerSync)) {
    const result = await inspectUrl(google, property, row.url);
    if (result.ok) {
      failures = 0;
      inspected += 1;
      await db
        .update(t)
        .set({ ...result.data, inspectedAt: sql`now()`, error: null })
        .where(eq(t.url, row.url));
    } else if (result.error === 'quota_exceeded') {
      return { inspected, inspection: 'quota' };
    } else {
      failures += 1;
      // It had its turn: the next round starts with others.
      await db
        .update(t)
        .set({ inspectedAt: sql`now()`, error: result.error })
        .where(eq(t.url, row.url));
      if (failures >= INSPECTION_FAILURES || result.error === 'auth_failed') {
        return { inspected, inspection: 'failed' };
      }
    }
    if ((inspected + failures) % 20 === 0) await touch();
  }
  return { inspected, inspection: 'ok' };
}

/**
 * Runs one sync. `skipped` while Search Console is not set up completely. A failure is
 * recorded for the system status; one that a later attempt may get past is thrown as
 * GscSyncFailed, so the queue retries.
 */
export async function runGscSync(ctx: GscSyncContext): Promise<GscSyncResult> {
  const { db } = ctx;
  const now = ctx.now ?? new Date();
  const property = await gscProperty(db);
  if (!property) return { status: 'skipped' };
  const [before] = await db
    .insert(s)
    .values({ key: GSC_SOURCE, status: 'running' })
    .onConflictDoUpdate({ target: s.key, set: { status: 'running', updatedAt: sql`now()` } })
    .returning({ details: s.details });
  const previous = (before?.details ?? {}) as GscSyncDetails;
  const touch = async () => {
    await db
      .update(s)
      .set({ updatedAt: sql`now()` })
      .where(eq(s.key, GSC_SOURCE));
  };
  try {
    const key = await serviceAccountKey(db, ctx.encryptionKey);
    if (!key) throw new Stop('credentials_unreadable');
    const google: GoogleContext = {
      key,
      endpoints: ctx.endpoints,
      fetch: ctx.fetch,
      now: () => new Date(),
    };
    const settings = await instanceSettings(db);
    const country = settings.insights.defaultCountry;
    const addresses = await sitemapAddresses(
      await deliveryContext({
        db,
        storage: ctx.storage,
        origin: ctx.origin ?? settings.frontend.baseUrl,
        registry: ctx.registry,
        now,
      }),
    );
    const locales = new Map(addresses.map((address) => [bare(address.url), address.locale]));

    const today = zonedDay(now, GSC_TIME_ZONE);
    const caughtUp = previous.property === property && (previous.country ?? '') === country;
    const span = caughtUp ? GSC_LIMITS.refreshDays : GSC_LIMITS.backfillDays;
    const days = await syncSearchData(
      ctx,
      google,
      property,
      country,
      { first: daysBefore(today, span - 1), last: today },
      locales,
      touch,
    );
    const dataThrough = days.at(-1) ?? (caughtUp ? (previous.dataThrough ?? null) : null);
    if (dataThrough) await syncQueryPages(ctx, google, property, country, dataThrough);
    await touch();
    const sitemaps = await syncSitemaps(ctx, google, property);
    const inspections = await syncInspections(ctx, google, property, addresses, touch);

    const details: GscSyncDetails = {
      property,
      country,
      dataThrough,
      days: days.length,
      sitemaps,
      ...inspections,
    };
    await db
      .update(s)
      .set({
        status: 'idle',
        lastAttemptAt: sql`now()`,
        lastSuccessAt: sql`now()`,
        error: null,
        details: { ...details },
        updatedAt: sql`now()`,
      })
      .where(eq(s.key, GSC_SOURCE));
    log('info', 'search console synced', { ...details });
    return { status: 'done', details };
  } catch (error) {
    const code = error instanceof Stop ? error.code : null;
    await db
      .update(s)
      .set({
        status: 'idle',
        lastAttemptAt: sql`now()`,
        error: code ?? 'unexpected',
        updatedAt: sql`now()`,
      })
      .where(eq(s.key, GSC_SOURCE));
    if (!code) throw error;
    log('warn', 'search console sync failed', { error: code });
    if (FINAL_ERRORS.has(code)) return { status: 'failed', error: code };
    throw new GscSyncFailed(code);
  }
}

/** The daily clean-up: daily rows older than 16 months go, also while the module is off. */
export async function cleanupGscData(db: Database, now = new Date()): Promise<{ gscDays: number }> {
  const before = daysBefore(zonedDay(now, GSC_TIME_ZONE), GSC_LIMITS.keepDays);
  const removed = await db
    .delete(schema.gscDaily)
    .where(lt(schema.gscDaily.day, before))
    .returning({ day: schema.gscDaily.day });
  await db.delete(schema.gscQueriesDaily).where(lt(schema.gscQueriesDaily.day, before));
  await db.delete(schema.gscPagesDaily).where(and(lt(schema.gscPagesDaily.day, before)));
  return { gscDays: new Set(removed.map((row) => row.day)).size };
}
