// The sync of GA4 (docs/spec/README.md chapter 14, "看板"; docs/adr/0059): once a day and
// whenever an admin asks. It brings back the days up to yesterday of the property's own time
// zone — the latest 3 every time, 90 after another property — with two calls per day: a batch
// of five reports (the site's totals, the channels, the session sources, the landing pages,
// the page paths) and the key events. Everything lands in local tables; the pages never ask
// Google. A day is replaced as a whole, so a retry does no harm.
import type { ModuleRegistry } from '@bluepax/core';
import { schema, type Database } from '@bluepax/db';
import type { StorageDriver } from '@bluepax/storage';
import { eq, lt, sql } from 'drizzle-orm';
import { GA4_LIMITS } from '#lib/insights.ts';
import { daysBefore, zonedDay } from '../../dashboard.ts';
import { deliveryContext } from '../../delivery/context.ts';
import { sitemapAddresses } from '../../delivery/seo-data.ts';
import { instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import { batchRunReports, type Ga4Report } from './ga4-api.ts';
import { GA4_SOURCE, ga4Property, storedGa4, writeGa4, type Ga4SyncDetails } from './ga4.ts';
import {
  serviceAccountKey,
  type GoogleContext,
  type GoogleEndpoints,
  type GoogleError,
} from './google.ts';

/** Rows of one insert. */
const INSERT_SLICE = 500;

export type Ga4SyncError = GoogleError | 'credentials_unreadable';

/** Errors another attempt an hour later cannot fix: the job is not retried for them. */
const FINAL_ERRORS: ReadonlySet<Ga4SyncError> = new Set([
  'auth_failed',
  'permission_denied',
  'not_found',
  'credentials_unreadable',
]);

/** Thrown so the queue tries again later; the failure is recorded already. */
export class Ga4SyncFailed extends Error {
  override name = 'Ga4SyncFailed';
  readonly code: Ga4SyncError;
  constructor(code: Ga4SyncError) {
    super(`the GA4 sync failed: ${code}`);
    this.code = code;
  }
}

class Stop extends Error {
  readonly code: Ga4SyncError;
  constructor(code: Ga4SyncError) {
    super(code);
    this.code = code;
  }
}

export interface Ga4SyncContext {
  db: Database;
  encryptionKey: Buffer;
  endpoints: GoogleEndpoints;
  /** For the addresses of the live posts, read the way the sitemap lists them. */
  registry: ModuleRegistry;
  storage: StorageDriver;
  /** ORIGIN; only media addresses would use it, and the sitemap has none. */
  origin: string | undefined;
  fetch?: typeof fetch;
  now?: Date;
}

export type Ga4SyncResult =
  | { status: 'done'; details: Ga4SyncDetails }
  | { status: 'failed'; error: Ga4SyncError }
  | { status: 'skipped' };

const s = schema.dataSourceSyncs;

async function slices<T>(rows: T[], insert: (slice: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_SLICE) await insert(rows.slice(i, i + INSERT_SLICE));
}

/** Whether `Intl` knows the time zone Google named. */
function knownZone(timeZone: string | null): timeZone is string {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** A path the way post addresses are compared: without a trailing slash, never empty. */
export const barePath = (path: string) => path.replace(/[?#].*$/, '').replace(/\/+$/, '') || '/';

/** The five reports of one day, in the order `storeDay` reads their answers. */
export function reportsOf(day: string): Ga4Report[] {
  const range = { startDate: day, endDate: day };
  return [
    {
      ...range,
      dimensions: [],
      metrics: ['sessions', 'engagedSessions', 'totalUsers', 'screenPageViews', 'keyEvents'],
    },
    {
      ...range,
      dimensions: ['sessionDefaultChannelGroup'],
      metrics: ['sessions', 'engagedSessions', 'totalUsers', 'screenPageViews', 'keyEvents'],
      orderBy: 'sessions',
      limit: 100,
    },
    {
      ...range,
      dimensions: ['sessionSource'],
      metrics: ['sessions', 'engagedSessions', 'keyEvents'],
      orderBy: 'sessions',
      limit: GA4_LIMITS.sourcesPerDay,
    },
    {
      ...range,
      dimensions: ['landingPage'],
      metrics: ['sessions', 'engagedSessions', 'keyEvents'],
      orderBy: 'sessions',
      limit: GA4_LIMITS.landingPagesPerDay,
    },
    {
      ...range,
      dimensions: ['pagePath'],
      metrics: ['screenPageViews', 'totalUsers'],
      orderBy: 'screenPageViews',
      limit: GA4_LIMITS.pagesPerDay,
    },
  ];
}

/** The key events of one day: a call of its own, a batch takes five reports. */
const eventsOf = (day: string): Ga4Report => ({
  startDate: day,
  endDate: day,
  dimensions: ['eventName'],
  metrics: ['keyEvents'],
  orderBy: 'keyEvents',
  limit: 200,
});

/**
 * Runs one sync. `skipped` while GA4 is not set up completely. A failure is recorded for the
 * system status; one that a later attempt may get past is thrown as Ga4SyncFailed, so the
 * queue retries.
 */
export async function runGa4Sync(ctx: Ga4SyncContext): Promise<Ga4SyncResult> {
  const { db } = ctx;
  const now = ctx.now ?? new Date();
  const property = await ga4Property(db);
  if (!property) return { status: 'skipped' };
  const [before] = await db
    .insert(s)
    .values({ key: GA4_SOURCE, status: 'running' })
    .onConflictDoUpdate({ target: s.key, set: { status: 'running', updatedAt: sql`now()` } })
    .returning({ details: s.details });
  const previous = (before?.details ?? {}) as Ga4SyncDetails;
  const touch = async () => {
    await db
      .update(s)
      .set({ updatedAt: sql`now()` })
      .where(eq(s.key, GA4_SOURCE));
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
    const addresses = await sitemapAddresses(
      await deliveryContext({
        db,
        storage: ctx.storage,
        origin: ctx.origin ?? settings.frontend.baseUrl,
        registry: ctx.registry,
        now,
      }),
    );
    const posts = new Map(
      addresses
        .filter((address) => address.type === 'post')
        .map((address) => [barePath(address.path), address]),
    );

    let timeZone = (await storedGa4(db)).timeZone ?? 'UTC';
    const caughtUp = previous.property === property && previous.dataThrough != null;
    const span = caughtUp ? GA4_LIMITS.refreshDays : GA4_LIMITS.backfillDays;
    // The newest day first: its answer names the time zone the older days are counted in.
    let last = daysBefore(zonedDay(now, timeZone), 1);
    let written = 0;
    for (let back = 0; back < span; back += 1) {
      const day = daysBefore(last, back);
      const batch = await batchRunReports(google, property, reportsOf(day));
      if (!batch.ok) throw new Stop(batch.error);
      const [totals, channels, sources, landings, pages] = batch.data as [
        (typeof batch.data)[number],
        (typeof batch.data)[number],
        (typeof batch.data)[number],
        (typeof batch.data)[number],
        (typeof batch.data)[number],
      ];
      const zone = totals.timeZone;
      if (back === 0 && knownZone(zone) && zone !== timeZone) {
        // The property's zone is another than assumed: start over from its yesterday.
        timeZone = zone;
        const stored = await storedGa4(db);
        if (stored.propertyId === property) await writeGa4(db, { ...stored, timeZone });
        const right = daysBefore(zonedDay(now, timeZone), 1);
        if (right !== last) {
          last = right;
          back = -1;
          continue;
        }
      }
      const events = await batchRunReports(google, property, [eventsOf(day)]);
      if (!events.ok) throw new Stop(events.error);

      const whole = totals.rows[0]?.metrics ?? [0, 0, 0, 0, 0];
      const daily: (typeof schema.ga4Daily.$inferInsert)[] = [
        {
          day,
          channel: '',
          sessions: whole[0]!,
          engagedSessions: whole[1]!,
          users: whole[2]!,
          views: whole[3]!,
          keyEvents: whole[4]!,
        },
        ...channels.rows
          .filter((row) => row.dimensions[0] !== '')
          .map((row) => ({
            day,
            channel: row.dimensions[0]!,
            sessions: row.metrics[0]!,
            engagedSessions: row.metrics[1]!,
            users: row.metrics[2]!,
            views: row.metrics[3]!,
            keyEvents: row.metrics[4]!,
          })),
      ];
      await db.transaction(async (tx) => {
        await tx.delete(schema.ga4Daily).where(eq(schema.ga4Daily.day, day));
        await tx.delete(schema.ga4SourcesDaily).where(eq(schema.ga4SourcesDaily.day, day));
        await tx
          .delete(schema.ga4LandingPagesDaily)
          .where(eq(schema.ga4LandingPagesDaily.day, day));
        await tx.delete(schema.ga4PagesDaily).where(eq(schema.ga4PagesDaily.day, day));
        await tx.delete(schema.ga4EventsDaily).where(eq(schema.ga4EventsDaily.day, day));
        await slices(daily, (slice) =>
          tx.insert(schema.ga4Daily).values(slice).onConflictDoNothing(),
        );
        await slices(
          sources.rows.map((row) => ({
            day,
            source: row.dimensions[0]!.toLowerCase(),
            sessions: row.metrics[0]!,
            engagedSessions: row.metrics[1]!,
            keyEvents: row.metrics[2]!,
          })),
          (slice) => tx.insert(schema.ga4SourcesDaily).values(slice).onConflictDoNothing(),
        );
        await slices(
          landings.rows.map((row) => ({
            day,
            page: row.dimensions[0]!,
            sessions: row.metrics[0]!,
            engagedSessions: row.metrics[1]!,
            keyEvents: row.metrics[2]!,
          })),
          (slice) => tx.insert(schema.ga4LandingPagesDaily).values(slice).onConflictDoNothing(),
        );
        await slices(
          pages.rows.map((row) => {
            const post = posts.get(barePath(row.dimensions[0]!));
            return {
              day,
              page: row.dimensions[0]!,
              postId: post?.id ?? null,
              locale: post?.locale ?? null,
              views: row.metrics[0]!,
              users: row.metrics[1]!,
            };
          }),
          (slice) => tx.insert(schema.ga4PagesDaily).values(slice).onConflictDoNothing(),
        );
        await slices(
          events.data[0]!.rows.filter((row) => row.metrics[0]! > 0).map((row) => ({
            day,
            event: row.dimensions[0]!,
            keyEvents: row.metrics[0]!,
          })),
          (slice) => tx.insert(schema.ga4EventsDaily).values(slice).onConflictDoNothing(),
        );
      });
      written += 1;
      await touch();
    }

    const details: Ga4SyncDetails = { property, timeZone, dataThrough: last, days: written };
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
      .where(eq(s.key, GA4_SOURCE));
    log('info', 'ga4 synced', { ...details });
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
      .where(eq(s.key, GA4_SOURCE));
    if (!code) throw error;
    log('warn', 'ga4 sync failed', { error: code });
    if (FINAL_ERRORS.has(code)) return { status: 'failed', error: code };
    throw new Ga4SyncFailed(code);
  }
}

/** The daily clean-up: daily rows older than 16 months go, also while the module is off. */
export async function cleanupGa4Data(db: Database, now = new Date()): Promise<{ ga4Days: number }> {
  // The property's zone is at most a day away from UTC; a day more or less does not matter here.
  const before = daysBefore(zonedDay(now, 'UTC'), GA4_LIMITS.keepDays);
  const removed = await db
    .delete(schema.ga4Daily)
    .where(lt(schema.ga4Daily.day, before))
    .returning({ day: schema.ga4Daily.day });
  await db.delete(schema.ga4SourcesDaily).where(lt(schema.ga4SourcesDaily.day, before));
  await db.delete(schema.ga4LandingPagesDaily).where(lt(schema.ga4LandingPagesDaily.day, before));
  await db.delete(schema.ga4PagesDaily).where(lt(schema.ga4PagesDaily.day, before));
  await db.delete(schema.ga4EventsDaily).where(lt(schema.ga4EventsDaily.day, before));
  return { ga4Days: new Set(removed.map((row) => row.day)).size };
}
