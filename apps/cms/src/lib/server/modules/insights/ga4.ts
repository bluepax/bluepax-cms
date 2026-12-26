// GA4 as a data source of the dashboards (docs/spec/README.md chapter 14, "看板";
// docs/adr/0059): what an admin sets up on the settings tab — the property ID, the connection
// test — and the state of the sync for the settings page and the system status. The Google
// authorization is the one Search Console uses (google.ts, google-auth.ts; docs/adr/0064). The sync itself is in
// ga4-sync.ts, what the panels show in ga4-report.ts.
import { schema, type Database, type Executor } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { eq, sql } from 'drizzle-orm';
import { GA4_LIMITS } from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import { daysBefore, zonedDay } from '../../dashboard.ts';
import type { Actor } from '../site/settings.ts';
import { ga4PropertyId, runReport } from './ga4-api.ts';
import {
  googleConnected,
  googleContext,
  googleCredential,
  type GoogleEndpoints,
  type GoogleError,
} from './google.ts';
import type { DataSource } from './sources.ts';

export const GA4_KEY = 'insights.ga4';
export const GA4_SOURCE = 'ga4';
/** The singleton key of the sync job: one waits, one runs. */
export const GA4_SYNC = 'sync';
/** The daily sync (chapter 14): 06:15 UTC, an hour after Search Console's. */
export const GA4_SCHEDULE = { key: 'daily', cron: '15 6 * * *', tz: 'UTC' } as const;
/** A sync without progress for this long is shown as not running. */
export const GA4_SYNC_STALE_MS = 10 * 60_000;

/** The lock every change of the Google settings takes: the authorization, Search Console and GA4. */
export const GOOGLE_SETTINGS_LOCK = 'insights.google';

export interface StoredGa4 {
  /** The property to read, its numeric ID; null until one is entered. */
  propertyId: string | null;
  /** When the current authorization last read this property in a test; null after either changed. */
  testedAt: string | null;
  /** Why the latest test failed; null when it worked or none ran. */
  testError: GoogleError | null;
  /** The property's reporting time zone as the latest answer named it. */
  timeZone: string | null;
  /**
   * The property the stored data came from. It outlives the removal of the property, so that
   * entering the same one again keeps the data and entering another clears it.
   */
  dataOf: string | null;
}

const EMPTY: StoredGa4 = {
  propertyId: null,
  testedAt: null,
  testError: null,
  timeZone: null,
  dataOf: null,
};

export async function storedGa4(db: Executor): Promise<StoredGa4> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, GA4_KEY));
  return { ...EMPTY, ...(row?.value as Partial<StoredGa4> | undefined) };
}

export async function writeGa4(db: Executor, value: StoredGa4): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: GA4_KEY, value })
    .onConflictDoUpdate({
      target: schema.settings.key,
      set: { value, updatedAt: sql`now()` },
    });
}

const lock = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${GOOGLE_SETTINGS_LOCK}))`);

const s = schema.dataSourceSyncs;

export type Ga4Problem =
  | 'not_connected'
  | 'credentials_unreadable'
  | 'invalid_property'
  | 'no_property'
  | 'not_configured'
  | 'sync_pending';

/** A request the settings page turns into a message. */
export class Ga4Error extends Error {
  override name = 'Ga4Error';
  readonly code: Ga4Problem;
  constructor(code: Ga4Problem) {
    super(code);
    this.code = code;
  }
}

/**
 * After the Google authorization changed or went (called by google-auth.ts inside its
 * transaction): the property has to pass the test again, and until then nothing is synced.
 * With `removed` the source also leaves the system status. What was brought back stays.
 */
export async function forgetGa4Test(tx: Executor, removed: boolean): Promise<void> {
  const before = await storedGa4(tx);
  if (before.propertyId === null && before.testError === null) return;
  await writeGa4(tx, { ...before, testedAt: null, testError: null });
  if (removed) await tx.delete(s).where(eq(s.key, GA4_SOURCE));
}

/** Everything GA4 brought back: gone when another property is entered. */
export async function clearGa4Data(tx: Executor): Promise<void> {
  await tx.delete(schema.ga4Daily);
  await tx.delete(schema.ga4SourcesDaily);
  await tx.delete(schema.ga4LandingPagesDaily);
  await tx.delete(schema.ga4PagesDaily);
  await tx.delete(schema.ga4EventsDaily);
}

/**
 * Saves the property ID. Another property than the one the stored data came from clears that
 * data — it is another site's — and any property has to pass the test before it is synced. Returns whether
 * the property changed.
 */
export async function saveGa4Property(db: Database, input: string, actor: Actor): Promise<boolean> {
  const propertyId = ga4PropertyId(input);
  if (propertyId === null) throw new Ga4Error('invalid_property');
  return db.transaction(async (tx) => {
    await lock(tx);
    if (!(await googleConnected(tx))) throw new Ga4Error('not_connected');
    const before = await storedGa4(tx);
    if (before.propertyId === propertyId) return false;
    // After a removal the data still belongs to the property it came from.
    const kept = before.propertyId === null && before.dataOf === propertyId;
    if (!kept) await clearGa4Data(tx);
    await tx.delete(s).where(eq(s.key, GA4_SOURCE));
    await writeGa4(tx, {
      ...EMPTY,
      propertyId,
      dataOf: propertyId,
      timeZone: kept ? before.timeZone : null,
    });
    await audit(tx, {
      action: 'insights.ga4_property',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GA4_KEY,
      details: { property: propertyId, before: before.propertyId },
      ip: actor.ip,
    });
    return true;
  });
}

/** Takes GA4 out: nothing is synced any more; what was brought back stays. */
export async function removeGa4Property(db: Database, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    const before = await storedGa4(tx);
    if (before.propertyId === null) return;
    // The time zone stays with the data: its days are days of that zone.
    await writeGa4(tx, {
      ...EMPTY,
      dataOf: before.dataOf ?? before.propertyId,
      timeZone: before.timeZone,
    });
    await tx.delete(s).where(eq(s.key, GA4_SOURCE));
    await audit(tx, {
      action: 'insights.ga4_remove',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GA4_KEY,
      details: { property: before.propertyId },
      ip: actor.ip,
    });
  });
}

export interface Ga4Services {
  encryptionKey: Buffer;
  endpoints: GoogleEndpoints;
  fetch?: typeof fetch;
  now?: Date;
}

export type Ga4Test =
  { ok: true; timeZone: string | null; started: boolean } | { ok: false; error: GoogleError };

/**
 * "Test connection": asks Google for yesterday's sessions of the property, the same call the
 * sync makes. When it works the source counts as set up; `started` tells that this was the
 * first test with this authorization and property, so a sync should start now.
 */
export async function testGa4(db: Database, services: Ga4Services): Promise<Ga4Test> {
  const stored = await googleCredential(db, services.encryptionKey);
  if (!stored.ok && stored.error !== 'grant_revoked') throw new Ga4Error(stored.error);
  const { propertyId, timeZone: knownZone } = await storedGa4(db);
  if (propertyId === null) throw new Ga4Error('no_property');
  const yesterday = daysBefore(zonedDay(services.now ?? new Date(), knownZone ?? 'UTC'), 1);
  const answer = stored.ok
    ? await runReport(googleContext(db, stored.credential, services), propertyId, {
        startDate: yesterday,
        endDate: yesterday,
        dimensions: [],
        metrics: ['sessions'],
      })
    : { ok: false as const, error: 'grant_revoked' as const };
  return db.transaction(async (tx) => {
    await lock(tx);
    const before = await storedGa4(tx);
    // Someone entered another property while Google was asked: this answer is not about it.
    if (before.propertyId !== propertyId) throw new Ga4Error('no_property');
    if (!answer.ok) {
      await writeGa4(tx, { ...before, testError: answer.error });
      return { ok: false as const, error: answer.error };
    }
    const timeZone = answer.data.timeZone ?? before.timeZone;
    await writeGa4(tx, {
      ...before,
      propertyId,
      testedAt: new Date().toISOString(),
      testError: null,
      timeZone,
    });
    // The first test that works with this authorization and property sets the source up; what an
    // earlier sync covered stays, so a new authorization does not fetch 90 days again.
    const started = before.testedAt === null;
    if (started) {
      await tx
        .insert(s)
        .values({ key: GA4_SOURCE })
        .onConflictDoUpdate({
          target: s.key,
          set: {
            status: 'idle',
            configuredAt: sql`now()`,
            lastAttemptAt: null,
            error: null,
            updatedAt: sql`now()`,
          },
        });
    }
    return { ok: true as const, timeZone, started };
  });
}

/** The property to sync, or null while GA4 is not set up completely. */
export async function ga4Property(db: Executor): Promise<string | null> {
  if (!(await googleConnected(db))) return null;
  const ga4 = await storedGa4(db);
  return ga4.testedAt !== null ? ga4.propertyId : null;
}

/** Hands a sync to the queue; false when one waits already. `backfill` asks for 90 days. */
export async function sendGa4Sync(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  data: { backfill?: boolean } = {},
): Promise<boolean> {
  const sent = (await jobs.send('ga4-sync', { ...data }, { singletonKey: GA4_SYNC })) !== null;
  if (sent) {
    await db
      .update(s)
      .set({ status: 'queued', updatedAt: sql`now()` })
      .where(sql`${s.key} = ${GA4_SOURCE} and ${s.status} = 'idle'`);
  }
  return sent;
}

/** "Sync now" of the settings page: audited; refused while a sync waits. */
export async function requestGa4Sync(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<void> {
  const property = await ga4Property(db);
  if (!property) throw new Ga4Error('not_configured');
  if (!(await sendGa4Sync(db, jobs))) throw new Ga4Error('sync_pending');
  await audit(db, {
    action: 'insights.ga4_sync',
    actorId: actor.id,
    targetType: 'settings',
    targetId: GA4_KEY,
    details: { property },
    ip: actor.ip,
  });
}

/**
 * "Fetch the latest 90 days again" of the settings page (docs/adr/0062): a sync that asks for
 * the whole backfill, for days an earlier sync left out. Audited; refused while a sync waits.
 */
export async function requestGa4Backfill(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<void> {
  const property = await ga4Property(db);
  if (!property) throw new Ga4Error('not_configured');
  if (!(await sendGa4Sync(db, jobs, { backfill: true }))) throw new Ga4Error('sync_pending');
  await audit(db, {
    action: 'insights.ga4_backfill',
    actorId: actor.id,
    targetType: 'settings',
    targetId: GA4_KEY,
    details: { property, days: GA4_LIMITS.backfillDays },
    ip: actor.ip,
  });
}

/** Takes the lock of the Google settings: a sync writes under it (docs/adr/0062). */
export const holdGa4Settings = (tx: Executor) => lock(tx);

/** What the latest successful sync covered (`data_source_syncs.details`). */
export interface Ga4SyncDetails {
  property?: string;
  /** The property's reporting time zone: the days are days of it. */
  timeZone?: string;
  /** The latest day the sync brought back, `YYYY-MM-DD`: the day before the sync. */
  dataThrough?: string | null;
  /** Days whose rows this sync wrote. */
  days?: number;
}

export interface Ga4SyncState {
  status: 'idle' | 'queued' | 'running';
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  error: string | null;
  details: Ga4SyncDetails;
}

export async function ga4SyncState(db: Executor, now = new Date()): Promise<Ga4SyncState | null> {
  const [row] = await db.select().from(s).where(eq(s.key, GA4_SOURCE));
  if (!row) return null;
  const stale = now.getTime() - row.updatedAt.getTime() > GA4_SYNC_STALE_MS;
  return {
    status: stale ? 'idle' : row.status,
    lastAttemptAt: row.lastAttemptAt,
    lastSuccessAt: row.lastSuccessAt,
    error: row.error,
    details: row.details as Ga4SyncDetails,
  };
}

export interface Ga4Settings extends StoredGa4 {
  sync: Ga4SyncState | null;
}

/** Everything the settings page shows about GA4; no secret in it. */
export async function ga4Settings(db: Database, now = new Date()): Promise<Ga4Settings> {
  const [ga4, sync] = await Promise.all([storedGa4(db), ga4SyncState(db, now)]);
  return { ...ga4, sync };
}

/** GA4 in the system status ("数据源同步"): listed once it is set up completely. */
export const ga4Source: DataSource = {
  key: GA4_SOURCE,
  lateAfterMs: GA4_LIMITS.lateAfterHours * 3600_000,
  async state(db) {
    if (!(await ga4Property(db))) return null;
    const [row] = await db.select().from(s).where(eq(s.key, GA4_SOURCE));
    if (!row) return null;
    return {
      configuredAt: row.configuredAt,
      lastSuccessAt: row.lastSuccessAt,
      lastAttemptAt: row.lastAttemptAt,
      error: row.error,
    };
  },
};
