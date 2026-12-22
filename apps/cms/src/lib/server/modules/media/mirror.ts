// Mirroring media to Cloudflare R2 (docs/spec/README.md chapter 10, "模式", "写入", "接入 R2" and
// "存储状态"; docs/adr/0029). The local copy stays the primary one: uploads, replacements and
// deletions only change the database, and the worker brings R2 in line afterwards.
//
// - Every local object has a twin row with driver `r2` once mirroring runs: `pending` until it is
//   uploaded, then `synced` (with the `Cache-Control` it carries on R2), `failed` after the last
//   retry. The worker's hand-over adds the missing twins (new uploads, derived files, the backfill
//   of older files) and sends one `mirror` job per object key.
// - A twin that goes away (replacement, deletion, the cascade of its media item) leaves a row in
//   `media_deletions`, written by a trigger in the same transaction; its job deletes the object.
// - A job reconciles one key with whatever the rows say when it runs: upload, rewrite the headers
//   after the cache lifetime changed, or delete. Uploads and deletions of the same key never run
//   at once (the key is the job's singleton key).
// - Mirroring runs while the mode is `mirror` and the current R2 settings passed a test; while
//   they have not (keys or domain changed), it is paused and nothing is lost.
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { allQueries, schema, type Database, type Executor } from '@bluepax/db';
import { MIRROR_RETRY_LIMIT, type Jobs } from '@bluepax/jobs';
import { StorageError, type StorageDriver } from '@bluepax/storage';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { updateInstanceConfig } from '../../instance.ts';
import { log } from '../../log.ts';
import { MediaError } from './errors.ts';
import type { Actor } from './library.ts';
import { R2_SETTINGS_KEY, r2Readiness, type R2Target } from './r2.ts';
import { mediaCacheControl, readStorageConfig, writeMediaOrigin } from './storage.ts';

export const MIRROR_SETTINGS_KEY = 'storage.mirror';
/** The driver name of the mirror rows. */
export const MIRROR_DRIVER = 'r2';
/** The driver name of the primary copy (the trigger of media migration 0002 uses it too). */
export const LOCAL_DRIVER = 'local';

/** How often the worker hands work to the `mirror` queue (as the image and webhook hand-overs). */
export const MIRROR_RELAY_INTERVAL_MS = 2_000;
/** Mirror jobs a worker runs side by side: uploads wait on the network, not the CPU. */
export const MIRROR_CONCURRENCY = 4;
/** Rows handed over per round; more wait for the next one. */
const BATCH = 100;
/** Missing twins added per round. */
const SCAN_BATCH = 500;
/** After a round that found nothing to add or relabel, the next look is this much later. */
const SCAN_IDLE_MS = 10_000;
/** A row handed over this long ago without a result lost its job; it is handed over again. */
export const MIRROR_REQUEUE_MS = 6 * 60 * 60_000;
/** Files up to this size are read whole, checked and sent signed; larger ones are streamed. */
const STREAM_ABOVE = 32 * 1024 * 1024;
/** Failures that retrying does not cure; the daily round leaves them alone. */
const HOPELESS = ['missing_local', 'checksum_mismatch'];

interface StoredMirror {
  /** The bucket the rows refer to; enabling with another one starts over. */
  target: R2Target;
  enabledAt: string;
  backfillCompletedAt: string | null;
  /** When failed objects were last put back, by hand or by the daily round. */
  retriedAt: string | null;
}

export interface MirrorState {
  /** The mode is `mirror`. */
  enabled: boolean;
  /** Enabled, but the current R2 settings have not passed a test (or are gone). */
  paused: boolean;
  /** Enabled and not paused: the worker syncs. */
  active: boolean;
  target: R2Target | null;
  enabledAt: Date | null;
  /** Set once every local object that existed when mirroring was enabled is on R2. */
  backfillCompletedAt: Date | null;
  retriedAt: Date | null;
  /** When the current R2 settings passed their test. */
  testedAt: Date | null;
}

const date = (value: string | null | undefined) => (value ? new Date(value) : null);

const sameTarget = (a: R2Target, b: R2Target) =>
  a.accountId === b.accountId && a.jurisdiction === b.jurisdiction && a.bucket === b.bucket;

async function storedMirror(db: Executor): Promise<StoredMirror | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, MIRROR_SETTINGS_KEY));
  return (row?.value as StoredMirror | undefined) ?? null;
}

async function writeMirror(db: Executor, value: StoredMirror): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: MIRROR_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

export async function mirrorState(db: Executor): Promise<MirrorState> {
  const [config, mirror, r2] = await allQueries(db, [
    () => readStorageConfig(db),
    () => storedMirror(db),
    () => r2Readiness(db),
  ]);
  const enabled = config.mode === 'mirror' && mirror !== null;
  const ready = !!r2?.tested && !!mirror && sameTarget(r2.target, mirror.target);
  return {
    enabled,
    paused: enabled && !ready,
    active: enabled && ready,
    target: mirror?.target ?? null,
    enabledAt: enabled ? date(mirror?.enabledAt) : null,
    backfillCompletedAt: enabled ? date(mirror?.backfillCompletedAt) : null,
    retriedAt: date(mirror?.retriedAt),
    testedAt: r2?.tested ? r2.testedAt : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Switching

/**
 * Switches mirroring on. Needs R2 settings whose current revision passed a test. With the same
 * bucket as last time, what is already there stays; with another one, every object is uploaded
 * again and the old bucket is left to its owner.
 */
export async function enableMirror(db: Database, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    // The R2 settings' lock: they cannot change while this runs (r2.ts takes it too).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${R2_SETTINGS_KEY}))`);
    const r2 = await r2Readiness(tx);
    if (!r2?.tested) throw new MediaError('mirror_untested');
    if ((await readStorageConfig(tx)).mode === 'mirror') return;
    const before = await storedMirror(tx);
    const reset = before !== null && !sameTarget(before.target, r2.target);
    const o = schema.mediaObjects;
    const d = schema.mediaDeletions;
    if (reset) {
      // The rows describe the old bucket. Deleting them fires the deletion trigger, so its rows
      // go after them.
      await tx.delete(o).where(eq(o.driver, MIRROR_DRIVER));
      await tx.delete(d).where(eq(d.driver, MIRROR_DRIVER));
    } else {
      // Hand everything over again: jobs that ran while mirroring was off left their rows.
      await tx
        .update(o)
        .set({ queuedAt: null })
        .where(and(eq(o.driver, MIRROR_DRIVER), ne(o.status, 'failed')));
      await tx
        .update(d)
        .set({ queuedAt: null })
        .where(and(eq(d.driver, MIRROR_DRIVER), eq(d.status, 'pending')));
    }
    await updateInstanceConfig(tx, (c) => ({ ...c, storage: { ...c.storage, mode: 'mirror' } }));
    await writeMirror(tx, {
      target: r2.target,
      enabledAt: new Date().toISOString(),
      backfillCompletedAt: null,
      retriedAt: before?.retriedAt ?? null,
    });
    await audit(tx, {
      action: 'media.mirror_enable',
      actorId: actor.id,
      targetType: 'settings',
      targetId: 'storage',
      details: { bucket: r2.target.bucket, startedOver: reset },
      ip: actor.ip,
    });
  });
}

/**
 * Switches mirroring off. Files on R2 and the rows stay; uploads continue locally. With R2 as the
 * distribution origin, the origin goes back to local first (chapter 10; docs/adr/0030).
 */
export async function disableMirror(db: Database, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${R2_SETTINGS_KEY}))`);
    if ((await readStorageConfig(tx)).mode !== 'mirror') return;
    await writeMediaOrigin(tx, 'local', actor, 'mirror_disabled');
    await updateInstanceConfig(tx, (c) => ({ ...c, storage: { ...c.storage, mode: 'local' } }));
    await audit(tx, {
      action: 'media.mirror_disable',
      actorId: actor.id,
      targetType: 'settings',
      targetId: 'storage',
      ip: actor.ip,
    });
  });
}

/**
 * Puts failed objects and deletions back in line. By hand every one is tried again; the daily
 * round (`daily`) skips the ones retrying cannot cure, such as a missing local file.
 */
export async function retryMirrorFailures(
  db: Database,
  options: { actor?: Actor; daily?: boolean } = {},
): Promise<{ objects: number; deletions: number }> {
  return db.transaction(async (tx) => {
    const o = schema.mediaObjects;
    const d = schema.mediaDeletions;
    const again = { status: 'pending', attempts: 0, lastError: null, queuedAt: null };
    const objects = await tx
      .update(o)
      .set({ ...again, updatedAt: sql`now()` })
      .where(
        and(
          eq(o.driver, MIRROR_DRIVER),
          eq(o.status, 'failed'),
          options.daily ? or(isNull(o.lastError), notInArray(o.lastError, HOPELESS)) : undefined,
        ),
      )
      .returning({ id: o.id });
    const deletions = await tx
      .update(d)
      .set({ ...again, updatedAt: sql`now()` })
      .where(and(eq(d.driver, MIRROR_DRIVER), eq(d.status, 'failed')))
      .returning({ id: d.id });
    const result = { objects: objects.length, deletions: deletions.length };
    if (result.objects + result.deletions > 0) {
      const mirror = await storedMirror(tx);
      if (mirror) await writeMirror(tx, { ...mirror, retriedAt: new Date().toISOString() });
    }
    if (options.actor) {
      await audit(tx, {
        action: 'media.mirror_retry',
        actorId: options.actor.id,
        targetType: 'settings',
        targetId: 'storage',
        details: result,
        ip: options.actor.ip,
      });
    }
    return result;
  });
}

// ---------------------------------------------------------------------------------------------
// Hand-over (worker)

/**
 * Adds a `pending` mirror twin for local objects that have none, oldest first; returns how many.
 * Items being deleted right now are skipped (their lock), so the insert never meets a vanished
 * media item; the next round sees them gone.
 */
async function addMissingTwins(db: Database): Promise<number> {
  const result = await db.execute<{ key: string }>(sql`
    insert into media_objects
      (media_id, variant, key, driver, status, content_type, width, height, size, sha256)
    select l.media_id, l.variant, l.key, ${MIRROR_DRIVER}, 'pending', l.content_type,
           l.width, l.height, l.size, l.sha256
      from media_objects l
      join media m on m.id = l.media_id
     where l.driver = ${LOCAL_DRIVER}
       and l.status = 'synced'
       and not exists (
         select 1 from media_objects r where r.driver = ${MIRROR_DRIVER} and r.key = l.key)
     order by l.created_at
     limit ${SCAN_BATCH}
       for key share of m skip locked
    on conflict (driver, key) do nothing
    returning key`);
  return result.rows.length;
}

const requeueBefore = () => new Date(Date.now() - MIRROR_REQUEUE_MS);

/** Sends one job per row and records when; rows are locked so two workers never both send. */
async function handOver(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  table: 'objects' | 'deletions',
  where: (t: typeof schema.mediaObjects | typeof schema.mediaDeletions) => SQL | undefined,
): Promise<number> {
  return db.transaction(async (tx) => {
    const t = table === 'objects' ? schema.mediaObjects : schema.mediaDeletions;
    const rows: { id: string; key: string }[] = await tx
      .select({ id: t.id, key: t.key })
      .from(t as typeof schema.mediaObjects)
      .where(where(t))
      .orderBy(asc(t.updatedAt))
      .limit(BATCH)
      .for('no key update', { skipLocked: true });
    if (rows.length === 0) return 0;
    for (const row of rows) {
      await jobs.send('mirror', { key: row.key }, { singletonKey: row.key });
    }
    await tx
      .update(t as typeof schema.mediaObjects)
      .set({ queuedAt: sql`now()` })
      .where(
        inArray(
          t.id,
          rows.map((r) => r.id),
        ),
      );
    return rows.length;
  });
}

/** Not handed over yet, or so long ago that the job must have been lost. */
const notQueued = (
  column: typeof schema.mediaObjects.queuedAt | typeof schema.mediaDeletions.queuedAt,
) => sql`(${column} is null or ${column} < ${requeueBefore().toISOString()})`;

/** Twins whose upload is due, deletions that are due. */
const duePending = (t: typeof schema.mediaObjects | typeof schema.mediaDeletions) =>
  and(eq(t.driver, MIRROR_DRIVER), eq(t.status, 'pending'), notQueued(t.queuedAt));

/** Records the end of the backfill once everything from before `enabledAt` is on R2. */
async function completeBackfill(db: Database, state: MirrorState): Promise<boolean> {
  if (!state.enabledAt || state.backfillCompletedAt) return false;
  const progress = await backfillProgress(db, state.enabledAt);
  if (progress.synced < progress.total) return false;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${R2_SETTINGS_KEY}))`);
    const mirror = await storedMirror(tx);
    // Switched off, or on again (a new start) meanwhile: not this backfill's business any more.
    if (!mirror || mirror.enabledAt !== state.enabledAt!.toISOString()) return false;
    if (mirror.backfillCompletedAt) return false;
    await writeMirror(tx, { ...mirror, backfillCompletedAt: new Date().toISOString() });
    log('info', 'media mirror backfill completed', { objects: progress.total });
    return true;
  });
}

export interface MirrorRelayRound {
  /** Missing twins added. */
  added: number;
  /** Jobs sent: uploads, header rewrites and deletions. */
  sent: number;
}

/**
 * The worker's hand-over, run every MIRROR_RELAY_INTERVAL_MS. Adding missing twins and finding
 * objects whose headers are out of date read every row, so after a round that found nothing they
 * wait SCAN_IDLE_MS; pending rows are cheap to find and are handed over every round.
 */
export function mirrorRelay(db: Database, jobs: Pick<Jobs, 'send'>) {
  let scanAfter = 0;
  return async (): Promise<MirrorRelayRound> => {
    const state = await mirrorState(db);
    if (!state.active) {
      scanAfter = 0;
      return { added: 0, sent: 0 };
    }
    const o = schema.mediaObjects;
    let added = 0;
    let sent = 0;
    if (Date.now() >= scanAfter) {
      added = await addMissingTwins(db);
      const cacheControl = mediaCacheControl((await readStorageConfig(db)).cacheDays);
      // Synced objects whose headers predate a change of the cache lifetime.
      sent += await handOver(db, jobs, 'objects', () =>
        and(
          eq(o.driver, MIRROR_DRIVER),
          eq(o.status, 'synced'),
          sql`${o.cacheControl} is distinct from ${cacheControl}`,
          notQueued(o.queuedAt),
        ),
      );
      await completeBackfill(db, state);
      scanAfter = added + sent === 0 ? Date.now() + SCAN_IDLE_MS : 0;
    }
    sent += await handOver(db, jobs, 'objects', duePending);
    sent += await handOver(db, jobs, 'deletions', duePending);
    return { added, sent };
  };
}

// ---------------------------------------------------------------------------------------------
// The job

export interface MirrorContext {
  db: Database;
  /** The primary (local) storage the files are read from. */
  storage: StorageDriver;
  /** A driver for the saved R2 settings, or null when there are none. */
  r2: () => Promise<StorageDriver | null>;
  /** Files larger than this are streamed (default 32 MB); tests lower it. */
  streamAbove?: number;
}

export type MirrorOutcome =
  /** Mirroring is off or paused: the rows are handed over again once it runs. */
  | 'paused'
  /** Nothing to do for the key. */
  | 'skipped'
  | 'uploaded'
  | 'relabelled'
  | 'deleted'
  /** Recorded as failed without retrying. */
  | 'failed';

/** A failure that trying again does not cure. */
class Unsyncable extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Headers of a mirrored object. SVG files are downloaded, never shown, from R2's domain. */
function headersOf(contentType: string, cacheControl: string) {
  return {
    contentType,
    cacheControl,
    ...(contentType === 'image/svg+xml' ? { contentDisposition: 'attachment' } : {}),
  };
}

type ObjectRow = typeof schema.mediaObjects.$inferSelect;

/** Uploads a twin's file from the primary storage; false when the item went away meanwhile. */
async function upload(
  ctx: MirrorContext,
  r2: StorageDriver,
  row: ObjectRow,
  cacheControl: string,
): Promise<boolean> {
  const missing = async () => {
    // Replaced or deleted since the row was read: the cascade took the twin too.
    const [still] = await ctx.db
      .select({ id: schema.mediaObjects.id })
      .from(schema.mediaObjects)
      .where(eq(schema.mediaObjects.id, row.id));
    if (!still) return false;
    throw new Unsyncable('missing_local');
  };
  const info = await ctx.storage.stat(row.key);
  const stream = info ? await ctx.storage.get(row.key) : null;
  if (!info || !stream) return missing();
  const headers = headersOf(row.contentType, cacheControl);
  if (info.size <= (ctx.streamAbove ?? STREAM_ABOVE)) {
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    const sha256 = createHash('sha256').update(data).digest('hex');
    if (sha256 !== row.sha256) throw new Unsyncable('checksum_mismatch');
    await r2.put(row.key, data, { ...headers, sha256 });
    return true;
  }
  const hash = createHash('sha256');
  const body = Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]).pipe(
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    }),
  );
  await r2.put(row.key, body, { ...headers, size: info.size, sha256: row.sha256 });
  if (hash.digest('hex') !== row.sha256) {
    await r2.delete(row.key);
    throw new Unsyncable('checksum_mismatch');
  }
  const stored = await r2.stat(row.key);
  if (stored?.size !== info.size) {
    throw new StorageError(`r2: size of "${row.key}" does not match`, 'size_mismatch', null);
  }
  return true;
}

/**
 * Brings one key on R2 in line with the rows. `final` is the job's last attempt: a failure is
 * then recorded as `failed`; earlier attempts record the reason and throw, so the job is retried.
 */
export async function syncMirrorKey(
  ctx: MirrorContext,
  key: string,
  options: { final: boolean },
): Promise<MirrorOutcome> {
  const o = schema.mediaObjects;
  const d = schema.mediaDeletions;
  const state = await mirrorState(ctx.db);
  const r2 = state.active ? await ctx.r2() : null;
  if (!r2) {
    // Off or paused: hand the key back, so it is sent again once mirroring runs.
    await ctx.db
      .update(o)
      .set({ queuedAt: null })
      .where(and(eq(o.driver, MIRROR_DRIVER), eq(o.key, key)));
    await ctx.db
      .update(d)
      .set({ queuedAt: null })
      .where(and(eq(d.driver, MIRROR_DRIVER), eq(d.key, key)));
    return 'paused';
  }
  const [row] = await ctx.db
    .select()
    .from(o)
    .where(and(eq(o.driver, MIRROR_DRIVER), eq(o.key, key)));
  const [deletion] = row
    ? []
    : await ctx.db
        .select()
        .from(d)
        .where(and(eq(d.driver, MIRROR_DRIVER), eq(d.key, key), eq(d.status, 'pending')));
  const cacheControl = mediaCacheControl((await readStorageConfig(ctx.db)).cacheDays);
  try {
    if (row) {
      // The object belongs on R2 (the same file was uploaded again): an older deletion is void.
      await ctx.db.delete(d).where(and(eq(d.driver, MIRROR_DRIVER), eq(d.key, key)));
      if (row.status === 'pending') {
        if (!(await upload(ctx, r2, row, cacheControl))) return 'skipped';
        await ctx.db
          .update(o)
          .set({
            status: 'synced',
            syncedAt: sql`now()`,
            cacheControl,
            attempts: row.attempts + 1,
            lastError: null,
            queuedAt: null,
            updatedAt: sql`now()`,
          })
          .where(eq(o.id, row.id));
        return 'uploaded';
      }
      if (row.status === 'synced' && row.cacheControl !== cacheControl) {
        try {
          await r2.setHeaders!(key, {
            ...headersOf(row.contentType, cacheControl),
            sha256: row.sha256,
          });
        } catch (error) {
          if (!(error instanceof StorageError && error.status === 404)) throw error;
          // Gone from the bucket (deleted there by hand): upload it again.
          await ctx.db
            .update(o)
            .set({ status: 'pending', queuedAt: null, updatedAt: sql`now()` })
            .where(eq(o.id, row.id));
          return 'skipped';
        }
        await ctx.db
          .update(o)
          .set({ cacheControl, queuedAt: null, updatedAt: sql`now()` })
          .where(eq(o.id, row.id));
        return 'relabelled';
      }
      await ctx.db.update(o).set({ queuedAt: null }).where(eq(o.id, row.id));
      return 'skipped';
    }
    if (deletion) {
      await r2.delete(key);
      await ctx.db
        .delete(d)
        .where(and(eq(d.driver, MIRROR_DRIVER), eq(d.key, key), eq(d.status, 'pending')));
      return 'deleted';
    }
    return 'skipped';
  } catch (error) {
    const hopeless = error instanceof Unsyncable;
    const code = hopeless || error instanceof StorageError ? error.code : 'error';
    const failed = hopeless || options.final;
    const recorded = {
      attempts: sql`${row ? o.attempts : d.attempts} + 1`,
      lastError: code,
      updatedAt: sql`now()`,
      ...(failed ? { status: 'failed', queuedAt: null } : {}),
    };
    if (row) await ctx.db.update(o).set(recorded).where(eq(o.id, row.id));
    else if (deletion) await ctx.db.update(d).set(recorded).where(eq(d.id, deletion.id));
    log(failed ? 'warn' : 'info', 'media mirror sync failed', {
      key,
      reason: code,
      final: failed,
      ...(code === 'error'
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
    });
    if (hopeless) return 'failed';
    throw error;
  }
}

/** The part of a pg-boss job the handler reads. */
export interface MirrorJob {
  data: { key: string };
  retryCount: number;
}

/** Handler of the `mirror` queue. */
export function runMirrorJob(ctx: MirrorContext, job: MirrorJob): Promise<MirrorOutcome> {
  return syncMirrorKey(ctx, job.data.key, { final: job.retryCount >= MIRROR_RETRY_LIMIT });
}

// ---------------------------------------------------------------------------------------------
// Storage status

export interface BackfillProgress {
  /** Local objects that existed when mirroring was enabled (and still exist). */
  total: number;
  /** Of those, the ones on R2. */
  synced: number;
}

export async function backfillProgress(db: Executor, since: Date): Promise<BackfillProgress> {
  const result = await db.execute<{ total: number; synced: number }>(sql`
    select count(*)::int as total, count(r.id) filter (where r.status = 'synced')::int as synced
      from media_objects l
      left join media_objects r on r.driver = ${MIRROR_DRIVER} and r.key = l.key
     where l.driver = ${LOCAL_DRIVER}
       and l.status = 'synced'
       and l.created_at <= ${since.toISOString()}`);
  const [row] = result.rows;
  return { total: row?.total ?? 0, synced: row?.synced ?? 0 };
}

export interface MirrorStats {
  local: { objects: number; bytes: number };
  /** Objects on R2. */
  mirrored: { objects: number; bytes: number };
  /** Uploads, header rewrites and deletions still to do. */
  pending: number;
  failed: number;
  /** When the oldest pending upload or deletion came up. */
  oldestPendingAt: Date | null;
  lastSyncedAt: Date | null;
  /** Null while mirroring is off. */
  backfill: (BackfillProgress & { completedAt: Date | null }) | null;
}

export async function mirrorStats(db: Executor, state: MirrorState): Promise<MirrorStats> {
  const o = schema.mediaObjects;
  const d = schema.mediaDeletions;
  const [objects, deletions, times, backfill] = await allQueries(db, [
    () =>
      db
        .select({
          driver: o.driver,
          status: o.status,
          n: sql<number>`count(*)::int`,
          bytes: sql<number>`coalesce(sum(${o.size}), 0)::bigint`.mapWith(Number),
        })
        .from(o)
        .groupBy(o.driver, o.status),
    () =>
      db
        .select({
          status: d.status,
          n: sql<number>`count(*)::int`,
          oldest: sql<Date | null>`min(${d.updatedAt})`.mapWith((v) => (v ? new Date(v) : null)),
        })
        .from(d)
        .where(eq(d.driver, MIRROR_DRIVER))
        .groupBy(d.status),
    () =>
      db
        .select({
          oldest:
            sql<Date | null>`min(${o.createdAt}) filter (where ${o.status} = 'pending')`.mapWith(
              (v) => (v ? new Date(v) : null),
            ),
          last: sql<Date | null>`max(${o.syncedAt})`.mapWith((v) => (v ? new Date(v) : null)),
        })
        .from(o)
        .where(eq(o.driver, MIRROR_DRIVER)),
    () => (state.enabledAt ? backfillProgress(db, state.enabledAt) : Promise.resolve(null)),
  ]);
  const of = (driver: string, status: string) =>
    objects.find((r) => r.driver === driver && r.status === status);
  const deletionsOf = (status: string) => deletions.find((r) => r.status === status);
  const pendingTimes = [times[0]?.oldest, deletionsOf('pending')?.oldest].filter(
    (t): t is Date => !!t,
  );
  return {
    local: {
      objects: of(LOCAL_DRIVER, 'synced')?.n ?? 0,
      bytes: of(LOCAL_DRIVER, 'synced')?.bytes ?? 0,
    },
    mirrored: {
      objects: of(MIRROR_DRIVER, 'synced')?.n ?? 0,
      bytes: of(MIRROR_DRIVER, 'synced')?.bytes ?? 0,
    },
    pending: (of(MIRROR_DRIVER, 'pending')?.n ?? 0) + (deletionsOf('pending')?.n ?? 0),
    failed: (of(MIRROR_DRIVER, 'failed')?.n ?? 0) + (deletionsOf('failed')?.n ?? 0),
    oldestPendingAt: pendingTimes.length
      ? new Date(Math.min(...pendingTimes.map((t) => t.getTime())))
      : null,
    lastSyncedAt: times[0]?.last ?? null,
    backfill: backfill ? { ...backfill, completedAt: state.backfillCompletedAt } : null,
  };
}

export interface MirrorFailure {
  /** `upload` (or header rewrite) of a media object, or `delete` of a removed one. */
  kind: 'upload' | 'delete';
  key: string;
  /** The media item, for uploads. */
  mediaId: string | null;
  mediaName: string | null;
  error: string | null;
  attempts: number;
  at: Date;
}

/** The latest failures, uploads first: what the storage page lists. */
export async function mirrorFailures(db: Executor, limit = 20): Promise<MirrorFailure[]> {
  const o = schema.mediaObjects;
  const d = schema.mediaDeletions;
  const [uploads, deletions] = await allQueries(db, [
    () =>
      db
        .select({
          key: o.key,
          mediaId: o.mediaId,
          mediaName: schema.media.name,
          error: o.lastError,
          attempts: o.attempts,
          at: o.updatedAt,
        })
        .from(o)
        .innerJoin(schema.media, eq(schema.media.id, o.mediaId))
        .where(and(eq(o.driver, MIRROR_DRIVER), eq(o.status, 'failed')))
        .orderBy(desc(o.updatedAt))
        .limit(limit),
    () =>
      db
        .select({ key: d.key, error: d.lastError, attempts: d.attempts, at: d.updatedAt })
        .from(d)
        .where(and(eq(d.driver, MIRROR_DRIVER), eq(d.status, 'failed')))
        .orderBy(desc(d.updatedAt))
        .limit(limit),
  ]);
  return [
    ...uploads.map((u) => ({ kind: 'upload' as const, ...u })),
    ...deletions.map((x) => ({ kind: 'delete' as const, mediaId: null, mediaName: null, ...x })),
  ].slice(0, limit);
}
