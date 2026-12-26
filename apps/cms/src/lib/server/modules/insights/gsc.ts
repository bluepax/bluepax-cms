// Google Search Console as a data source of the dashboards (docs/spec/README.md chapter 14,
// "看板"; docs/adr/0058, 0064): what an admin sets up on the settings tab — the connection test
// that lists the properties the authorized Google account can read, the property to read —
// and the state of the sync for the settings page and the system status. The authorization
// itself, shared with GA4, is in google-auth.ts. The sync
// itself is in gsc-sync.ts, what the panels show in gsc-report.ts.
import { schema, type Database, type Executor } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { eq, sql } from 'drizzle-orm';
import { GSC_LIMITS } from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import type { Actor } from '../site/settings.ts';
import { listSites, type GscSite } from './gsc-api.ts';
import {
  googleConnected,
  googleContext,
  googleCredential,
  type GoogleEndpoints,
  type GoogleError,
  type GoogleResult,
} from './google.ts';
import type { DataSource } from './sources.ts';

export const GSC_KEY = 'insights.gsc';
export const GSC_SOURCE = 'gsc';
/** The singleton key of the sync job: one waits, one runs. */
export const GSC_SYNC = 'sync';
/** The daily sync (chapter 14): 05:15 UTC, after the daily clean-up at 04:30. */
export const GSC_SCHEDULE = { key: 'daily', cron: '15 5 * * *', tz: 'UTC' } as const;
/** The days of Search Console are days of this time zone. */
export const GSC_TIME_ZONE = 'America/Los_Angeles';
/** A sync without progress for this long is shown as not running. */
export const GSC_SYNC_STALE_MS = 10 * 60_000;

const SETTINGS_LOCK = 'insights.google';

export interface StoredGsc {
  /** The property to read, as Search Console writes it; null until one is chosen. */
  property: string | null;
  /** What the latest test that worked listed, without the unverified ones. */
  properties: GscSite[];
  /** When the current authorization last passed the test; null after it changed. */
  testedAt: string | null;
  /** Why the latest test failed; null when it worked or none ran. */
  testError: GoogleError | null;
}

const EMPTY: StoredGsc = { property: null, properties: [], testedAt: null, testError: null };

export async function storedGsc(db: Executor): Promise<StoredGsc> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, GSC_KEY));
  return { ...EMPTY, ...(row?.value as Partial<StoredGsc> | undefined) };
}

async function writeGsc(db: Executor, value: StoredGsc): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: GSC_KEY, value })
    .onConflictDoUpdate({
      target: schema.settings.key,
      set: { value, updatedAt: sql`now()` },
    });
}

const lock = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SETTINGS_LOCK}))`);

/**
 * The lock every change of the Google settings takes. A sync takes it around each of its
 * writes and looks at the property again under it, so what it writes never lands after
 * another property was chosen (docs/adr/0062).
 */
export const holdGoogleSettings = (tx: Executor) => lock(tx);

export type GscProblem =
  | 'not_connected'
  | 'credentials_unreadable'
  | 'not_tested'
  | 'unknown_property'
  | 'not_configured'
  | 'sync_pending';

/** A request the settings page turns into a message. */
export class GscError extends Error {
  override name = 'GscError';
  readonly code: GscProblem;
  constructor(code: GscProblem) {
    super(code);
    this.code = code;
  }
}

/**
 * After the Google authorization changed or went (called by google-auth.ts inside its
 * transaction): the connection has to pass the test again, and until then nothing is synced.
 * With `removed` the source also leaves the system status. What was brought back stays.
 */
export async function forgetGscTest(tx: Executor, removed: boolean): Promise<void> {
  const before = await storedGsc(tx);
  await writeGsc(tx, { ...before, properties: [], testedAt: null, testError: null });
  if (removed) {
    await tx.delete(schema.dataSourceSyncs).where(eq(schema.dataSourceSyncs.key, GSC_SOURCE));
  }
}

export interface GscServices {
  encryptionKey: Buffer;
  endpoints: GoogleEndpoints;
  fetch?: typeof fetch;
}

export type GscTest =
  { ok: true; properties: GscSite[]; propertyLost: boolean } | { ok: false; error: GoogleError };

/**
 * "Test connection": asks Google for the properties the authorized account can read, and
 * stores the list for the choice. A property chosen before that the account can no longer
 * read is dropped, which stops the sync.
 */
export async function testGsc(db: Database, services: GscServices): Promise<GscTest> {
  const stored = await googleCredential(db, services.encryptionKey);
  if (!stored.ok && stored.error !== 'grant_revoked') throw new GscError(stored.error);
  const sites: GoogleResult<GscSite[]> = stored.ok
    ? await listSites(googleContext(db, stored.credential, services))
    : { ok: false, error: 'grant_revoked' };
  return db.transaction(async (tx) => {
    await lock(tx);
    const before = await storedGsc(tx);
    if (!sites.ok) {
      await writeGsc(tx, { ...before, testError: sites.error });
      return { ok: false as const, error: sites.error };
    }
    const properties = sites.data
      .filter((site) => site.permissionLevel !== 'siteUnverifiedUser')
      .sort((a, b) => (a.siteUrl < b.siteUrl ? -1 : a.siteUrl > b.siteUrl ? 1 : 0));
    const propertyLost =
      before.property !== null && !properties.some((site) => site.siteUrl === before.property);
    await writeGsc(tx, {
      property: propertyLost ? null : before.property,
      properties,
      testedAt: new Date().toISOString(),
      testError: null,
    });
    if (propertyLost) {
      await tx.delete(schema.dataSourceSyncs).where(eq(schema.dataSourceSyncs.key, GSC_SOURCE));
    } else if (before.property !== null) {
      // The property is still the one to read — after a new authorization, say: the source is
      // back in the system status, with what it had brought back.
      await tx.insert(schema.dataSourceSyncs).values({ key: GSC_SOURCE }).onConflictDoNothing();
    }
    return { ok: true as const, properties, propertyLost };
  });
}

/** Everything Search Console brought back: gone when another property is chosen. */
export async function clearGscData(tx: Executor): Promise<void> {
  await tx.delete(schema.gscDaily);
  await tx.delete(schema.gscQueriesDaily);
  await tx.delete(schema.gscPagesDaily);
  await tx.delete(schema.gscQueryPages);
  await tx.delete(schema.gscSitemaps);
  await tx.delete(schema.gscInspections);
}

/**
 * Chooses the property to read, one of those the latest test listed. Another property than
 * before clears what was brought back: it is another site's data. Returns whether a sync
 * should start now.
 */
export async function chooseGscProperty(
  db: Database,
  siteUrl: string,
  actor: Actor,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lock(tx);
    if (!(await googleConnected(tx))) throw new GscError('not_connected');
    const before = await storedGsc(tx);
    if (before.testedAt === null) throw new GscError('not_tested');
    if (!before.properties.some((site) => site.siteUrl === siteUrl)) {
      throw new GscError('unknown_property');
    }
    const s = schema.dataSourceSyncs;
    const [state] = await tx.select({ key: s.key }).from(s).where(eq(s.key, GSC_SOURCE));
    if (before.property === siteUrl && state) return false;
    if (before.property !== siteUrl) await clearGscData(tx);
    await writeGsc(tx, { ...before, property: siteUrl });
    await tx
      .insert(s)
      .values({ key: GSC_SOURCE })
      .onConflictDoUpdate({
        target: s.key,
        set: {
          status: 'idle',
          configuredAt: sql`now()`,
          lastAttemptAt: null,
          lastSuccessAt: null,
          error: null,
          details: {},
          updatedAt: sql`now()`,
        },
      });
    await audit(tx, {
      action: 'insights.gsc_property',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GSC_KEY,
      details: { property: siteUrl, before: before.property },
      ip: actor.ip,
    });
    return true;
  });
}

/** The property to sync, or null while Search Console is not set up completely. */
export async function gscProperty(db: Executor): Promise<string | null> {
  if (!(await googleConnected(db))) return null;
  const gsc = await storedGsc(db);
  return gsc.testedAt !== null ? gsc.property : null;
}

/** What a sync job carries: `backfill` asks for the full 90 days again. */
export interface SyncJobData {
  backfill?: boolean;
}

/** Hands a sync to the queue; false when one waits already. */
export async function sendGscSync(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  data: SyncJobData = {},
): Promise<boolean> {
  const sent = (await jobs.send('gsc-sync', { ...data }, { singletonKey: GSC_SYNC })) !== null;
  if (sent) {
    const s = schema.dataSourceSyncs;
    await db
      .update(s)
      .set({ status: 'queued', updatedAt: sql`now()` })
      .where(sql`${s.key} = ${GSC_SOURCE} and ${s.status} = 'idle'`);
  }
  return sent;
}

/** "Sync now" of the settings page: audited; refused while a sync waits. */
export async function requestGscSync(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<void> {
  const property = await gscProperty(db);
  if (!property) throw new GscError('not_configured');
  if (!(await sendGscSync(db, jobs))) throw new GscError('sync_pending');
  await audit(db, {
    action: 'insights.gsc_sync',
    actorId: actor.id,
    targetType: 'settings',
    targetId: GSC_KEY,
    details: { property },
    ip: actor.ip,
  });
}

/**
 * "Fetch the latest 90 days again" of the settings page (docs/adr/0062): a sync that asks for
 * the whole backfill, for days an earlier sync left out. Audited; refused while a sync waits.
 */
export async function requestGscBackfill(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<void> {
  const property = await gscProperty(db);
  if (!property) throw new GscError('not_configured');
  if (!(await sendGscSync(db, jobs, { backfill: true }))) throw new GscError('sync_pending');
  await audit(db, {
    action: 'insights.gsc_backfill',
    actorId: actor.id,
    targetType: 'settings',
    targetId: GSC_KEY,
    details: { property, days: GSC_LIMITS.backfillDays },
    ip: actor.ip,
  });
}

/** What the latest successful sync covered (`data_source_syncs.details`). */
export interface GscSyncDetails {
  property?: string;
  /** The default country the query and page rows were also stored for; empty for none. */
  country?: string;
  /** The latest day Google had final data for, `YYYY-MM-DD` in Pacific time. */
  dataThrough?: string | null;
  /** The Pacific day this sync ran on: the next one asks for the days since. */
  syncedDay?: string;
  /** Days whose rows this sync wrote. */
  days?: number;
  sitemaps?: number;
  inspected?: number;
  /** How the inspections went: `ok`, `quota`, `outside_property`, `failed` or `none`. */
  inspection?: string;
}

export interface GscSyncState {
  status: 'idle' | 'queued' | 'running';
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  error: string | null;
  details: GscSyncDetails;
}

export async function gscSyncState(db: Executor, now = new Date()): Promise<GscSyncState | null> {
  const s = schema.dataSourceSyncs;
  const [row] = await db.select().from(s).where(eq(s.key, GSC_SOURCE));
  if (!row) return null;
  const stale = now.getTime() - row.updatedAt.getTime() > GSC_SYNC_STALE_MS;
  return {
    status: stale ? 'idle' : row.status,
    lastAttemptAt: row.lastAttemptAt,
    lastSuccessAt: row.lastSuccessAt,
    error: row.error,
    details: row.details as GscSyncDetails,
  };
}

export interface GscSettings {
  property: string | null;
  properties: GscSite[];
  testedAt: string | null;
  testError: GoogleError | null;
  sync: GscSyncState | null;
}

/** Everything the settings page shows about Google and Search Console; no secret in it. */
export async function gscSettings(db: Database, now = new Date()): Promise<GscSettings> {
  const [gsc, sync] = await Promise.all([storedGsc(db), gscSyncState(db, now)]);
  return { ...gsc, sync };
}

/** Search Console in the system status ("数据源同步"): listed once it is set up completely. */
export const gscSource: DataSource = {
  key: GSC_SOURCE,
  lateAfterMs: GSC_LIMITS.lateAfterHours * 3600_000,
  async state(db) {
    if (!(await gscProperty(db))) return null;
    const s = schema.dataSourceSyncs;
    const [row] = await db.select().from(s).where(eq(s.key, GSC_SOURCE));
    if (!row) return null;
    return {
      configuredAt: row.configuredAt,
      lastSuccessAt: row.lastSuccessAt,
      lastAttemptAt: row.lastAttemptAt,
      error: row.error,
    };
  },
};
