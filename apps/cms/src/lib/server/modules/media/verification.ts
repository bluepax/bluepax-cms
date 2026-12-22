// Full verification of local storage against R2 (docs/spec/README.md chapter 10, "存储状态";
// docs/adr/0030). An admin starts a run; the worker's `verify` queue lists R2's keys, compares
// every local object with its copy there (size and SHA-256 on both sides) and repairs what it can:
// a bad copy on R2 is handed back to the mirror, a bad local file is fetched back from R2. What is
// bad on both sides is listed for the admin. Objects on R2 the library does not know are counted,
// never deleted.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  allQueries,
  schema,
  type Database,
  type Executor,
  type VerificationProblem,
  type VerificationResult,
} from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { StorageError, type StorageDriver } from '@bluepax/storage';
import { and, count, desc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { log } from '../../log.ts';
import { MediaError } from './errors.ts';
import type { Actor } from './library.ts';
import { LOCAL_DRIVER, MIRROR_DRIVER, mirrorState } from './mirror.ts';

/** A queued or running verification without progress for this long counts as interrupted. */
export const VERIFY_STALE_MS = 10 * 60_000;
/** Local objects compared per page, in key order. */
const PAGE = 200;
/** Objects compared side by side. */
const CONCURRENCY = 4;
/** Progress is written at least this often while a run works. */
const HEARTBEAT_MS = 15_000;
/** Runs kept; older ones are removed when a new one starts. */
const KEEP = 20;
/** Files larger than this are fetched back as streams; smaller ones are read whole. */
const STREAM_ABOVE = 32 * 1024 * 1024;
/** Keys listed in the result where only a count matters. */
const LISTED_KEYS = 50;
/** Repaired keys the audit entry names; the run's row keeps all of them. */
const AUDITED_KEYS = 100;
/** Keys under this prefix belong to the connection test, not to the library. */
const TEST_PREFIX = '_bluepax/';
/** Mirror failures that came from the local file; fixed once it is fetched back. */
const LOCAL_FAILURES = ['missing_local', 'checksum_mismatch'];

const VERIFY_LOCK = 'media.verify';

export type VerificationStatus = 'queued' | 'running' | 'done' | 'failed' | 'interrupted';

export interface VerificationView {
  id: string;
  /** `interrupted`: queued or running, but without progress for VERIFY_STALE_MS. */
  status: VerificationStatus;
  phase: 'listing' | 'checking' | null;
  total: number | null;
  checked: number;
  result: VerificationResult | null;
  /** Why a run failed: `interrupted`, `timeout`, `unavailable`, a storage error code or `error`. */
  error: string | null;
  requestedBy: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

type Row = typeof schema.mediaVerifications.$inferSelect;

function viewOf(row: Row, now = Date.now()): VerificationView {
  const active = row.status === 'queued' || row.status === 'running';
  return {
    id: row.id,
    status:
      active && now - row.updatedAt.getTime() > VERIFY_STALE_MS
        ? 'interrupted'
        : (row.status as VerificationStatus),
    phase: active ? (row.phase as VerificationView['phase']) : null,
    total: row.total,
    checked: row.checked,
    result: row.result ?? null,
    error: row.error,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

export interface Verifications {
  /** The latest run, whatever its state; null when there was none. */
  latest: VerificationView | null;
  /** The latest run that finished (done or failed). */
  finished: VerificationView | null;
  /** The latest run that got to the end: its problems stand until a later one finds none. */
  done: VerificationView | null;
}

export async function verifications(db: Executor): Promise<Verifications> {
  const v = schema.mediaVerifications;
  const [[latest], [finished], [done]] = await allQueries(db, [
    () => db.select().from(v).orderBy(desc(v.createdAt)).limit(1),
    () => db.select().from(v).where(isNotNull(v.finishedAt)).orderBy(desc(v.finishedAt)).limit(1),
    () => db.select().from(v).where(eq(v.status, 'done')).orderBy(desc(v.finishedAt)).limit(1),
  ]);
  return {
    latest: latest ? viewOf(latest) : null,
    finished: finished ? viewOf(finished) : null,
    done: done ? viewOf(done) : null,
  };
}

/**
 * Starts a full verification: needs the mirror on and not paused, and no other run queued or
 * running. Runs left behind without progress are recorded as interrupted. Returns the run's ID.
 */
export async function requestVerification(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<string> {
  const v = schema.mediaVerifications;
  const runId = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${VERIFY_LOCK}))`);
    if (!(await mirrorState(tx)).active) throw new MediaError('verify_unavailable');
    const active = inArray(v.status, ['queued', 'running']);
    const fresh = gt(v.updatedAt, sql`now() - make_interval(secs => ${VERIFY_STALE_MS / 1000})`);
    const [running] = await tx.select({ id: v.id }).from(v).where(and(active, fresh)).limit(1);
    if (running) throw new MediaError('verify_running');
    await tx
      .update(v)
      .set({
        status: 'failed',
        error: 'interrupted',
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(active);
    const [row] = await tx.insert(v).values({ requestedBy: actor.id }).returning({ id: v.id });
    await tx.execute(sql`
      delete from media_verifications
       where id not in (select id from media_verifications order by created_at desc limit ${KEEP})`);
    await audit(tx, {
      action: 'media.verify',
      actorId: actor.id,
      targetType: 'media_verification',
      targetId: row!.id,
      ip: actor.ip,
    });
    return row!.id;
  });
  // After the commit, so the job finds its row. Should this fail, the row is interrupted after
  // VERIFY_STALE_MS and a new run can start.
  await jobs.send('verify', { runId });
  return runId;
}

// ---------------------------------------------------------------------------------------------
// The job

export interface VerifyContext {
  db: Database;
  /** The primary (local) storage. */
  storage: StorageDriver;
  /** A driver for the saved R2 settings, or null when there are none. */
  r2: () => Promise<StorageDriver | null>;
  /** Files larger than this are fetched back as streams (default 32 MB); tests lower it. */
  streamAbove?: number;
}

/** The part of a pg-boss job the handler reads. */
export interface VerifyJob {
  data: { runId: string };
  signal?: AbortSignal;
}

export type VerifyOutcome = 'done' | 'failed' | 'superseded' | 'skipped';

/** Ends a run early; `code` goes into its `error`. */
class Stop extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Another run took over (this one was recorded as interrupted): stop quietly. */
class Superseded extends Error {}

type LocalState = 'ok' | 'missing' | 'corrupt';
type R2State = 'ok' | 'missing' | 'mismatch';

interface Target {
  id: string;
  mediaId: string;
  key: string;
  contentType: string;
  size: number;
  sha256: string;
  twinId: string | null;
  twinStatus: string | null;
  twinError: string | null;
}

/** Hashes a stream to its end. */
async function sha256Of(
  stream: ReadableStream<Uint8Array>,
): Promise<{ hash: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0])) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { hash: hash.digest('hex'), size };
}

async function checkLocal(storage: StorageDriver, target: Target): Promise<LocalState> {
  const info = await storage.stat(target.key);
  if (!info) return 'missing';
  if (info.size !== target.size) return 'corrupt';
  const stream = await storage.get(target.key);
  if (!stream) return 'missing';
  const { hash } = await sha256Of(stream);
  return hash === target.sha256 ? 'ok' : 'corrupt';
}

async function checkR2(
  r2: StorageDriver,
  listed: ReadonlyMap<string, number>,
  target: Target,
): Promise<R2State> {
  const size = listed.get(target.key);
  if (size === undefined) return 'missing';
  if (size !== target.size) return 'mismatch';
  // R2 checked the content against the signed SHA-256 when it was uploaded (docs/adr/0027);
  // the metadata was written then.
  const info = await r2.stat(target.key);
  if (!info) return 'missing';
  return info.size === target.size && info.sha256 === target.sha256 ? 'ok' : 'mismatch';
}

/**
 * Copies a file back from R2 after checking its SHA-256; false when R2's bytes do not match
 * after all. Small files are read whole; larger ones are checked in one pass and written in
 * another, and the written file is checked again.
 */
async function fetchBack(ctx: VerifyContext, r2: StorageDriver, target: Target): Promise<boolean> {
  const options = { contentType: target.contentType };
  if (target.size <= (ctx.streamAbove ?? STREAM_ABOVE)) {
    const stream = await r2.get(target.key);
    if (!stream) return false;
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    if (createHash('sha256').update(data).digest('hex') !== target.sha256) return false;
    await ctx.storage.put(target.key, data, options);
    return true;
  }
  const first = await r2.get(target.key);
  if (!first || (await sha256Of(first)).hash !== target.sha256) return false;
  const second = await r2.get(target.key);
  if (!second) return false;
  await ctx.storage.put(
    target.key,
    Readable.fromWeb(second as Parameters<typeof Readable.fromWeb>[0]),
    { ...options, size: target.size },
  );
  return (await checkLocal(ctx.storage, target)) === 'ok';
}

interface Tally {
  checked: number;
  ok: number;
  reuploaded: string[];
  fetched: string[];
  notSynced: string[];
  unrecoverable: VerificationProblem[];
}

async function stillThere(db: Executor, id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.mediaObjects.id })
    .from(schema.mediaObjects)
    .where(eq(schema.mediaObjects.id, id));
  return !!row;
}

/** Compares one local object with R2 and repairs what it can. */
async function verifyObject(
  ctx: VerifyContext,
  r2: StorageDriver,
  listed: ReadonlyMap<string, number>,
  target: Target,
  tally: Tally,
): Promise<void> {
  const o = schema.mediaObjects;
  const [local, remote] = await Promise.all([
    checkLocal(ctx.storage, target),
    checkR2(r2, listed, target),
  ]);
  tally.checked += 1;
  if (local === 'ok' && remote === 'ok') {
    tally.ok += 1;
    return;
  }
  // Replaced or deleted while the run worked: not a problem of the library.
  if (!(await stillThere(ctx.db, target.id))) return;
  if (local === 'ok') {
    if (target.twinStatus !== 'synced') {
      tally.notSynced.push(target.key);
      return;
    }
    const handed = await ctx.db
      .update(o)
      .set({
        status: 'pending',
        attempts: 0,
        lastError: null,
        queuedAt: null,
        updatedAt: sql`now()`,
      })
      .where(and(eq(o.id, target.twinId!), eq(o.status, 'synced')))
      .returning({ id: o.id });
    if (handed.length > 0) tally.reuploaded.push(target.key);
    else tally.notSynced.push(target.key);
    return;
  }
  if (remote === 'ok' && (await fetchBack(ctx, r2, target))) {
    tally.fetched.push(target.key);
    if (
      target.twinId &&
      target.twinStatus === 'failed' &&
      LOCAL_FAILURES.includes(target.twinError ?? '')
    ) {
      await ctx.db
        .update(o)
        .set({
          status: 'pending',
          attempts: 0,
          lastError: null,
          queuedAt: null,
          updatedAt: sql`now()`,
        })
        .where(and(eq(o.id, target.twinId), eq(o.status, 'failed')));
    }
    return;
  }
  tally.unrecoverable.push({
    key: target.key,
    mediaId: target.mediaId,
    local,
    // R2's copy looked fine, but its bytes did not match when fetched back.
    r2: remote === 'ok' ? 'mismatch' : remote,
  });
}

/** Runs `task` on every item, at most `limit` at once. */
export async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await task(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

async function page(db: Executor, after: string): Promise<Target[]> {
  const result = await db.execute<{
    id: string;
    media_id: string;
    key: string;
    content_type: string;
    size: string | number;
    sha256: string;
    twin_id: string | null;
    twin_status: string | null;
    twin_error: string | null;
  }>(sql`
    select l.id, l.media_id, l.key, l.content_type, l.size, l.sha256,
           r.id as twin_id, r.status as twin_status, r.last_error as twin_error
      from media_objects l
      left join media_objects r on r.driver = ${MIRROR_DRIVER} and r.key = l.key
     where l.driver = ${LOCAL_DRIVER} and l.status = 'synced' and l.key > ${after}
     order by l.key
     limit ${PAGE}`);
  return result.rows.map((r) => ({
    id: r.id,
    mediaId: r.media_id,
    key: r.key,
    contentType: r.content_type,
    size: Number(r.size),
    sha256: r.sha256,
    twinId: r.twin_id,
    twinStatus: r.twin_status,
    twinError: r.twin_error,
  }));
}

/** Listed keys that neither a media object nor a pending deletion accounts for. */
async function orphansOf(db: Executor, keys: readonly string[]): Promise<string[]> {
  const known = new Set<string>();
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    const [objects, deletions] = await allQueries(db, [
      () =>
        db
          .selectDistinct({ key: schema.mediaObjects.key })
          .from(schema.mediaObjects)
          .where(inArray(schema.mediaObjects.key, chunk)),
      () =>
        db
          .select({ key: schema.mediaDeletions.key })
          .from(schema.mediaDeletions)
          .where(
            and(
              eq(schema.mediaDeletions.driver, MIRROR_DRIVER),
              inArray(schema.mediaDeletions.key, chunk),
            ),
          ),
    ]);
    for (const { key } of [...objects, ...deletions]) known.add(key);
  }
  return keys.filter((key) => !known.has(key));
}

const errorCode = (error: unknown) =>
  error instanceof Stop || error instanceof StorageError ? error.code : 'error';

/** Handler of the `verify` queue. */
export async function runVerification(ctx: VerifyContext, job: VerifyJob): Promise<VerifyOutcome> {
  const { db } = ctx;
  const v = schema.mediaVerifications;
  const runId = job.data.runId;
  const [run] = await db
    .update(v)
    .set({ status: 'running', phase: 'listing', startedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(v.id, runId), eq(v.status, 'queued')))
    .returning();
  if (!run) return 'skipped';

  let lastBeat = Date.now();
  /** Writes progress; throws Superseded when another run took over. */
  const beat = async (values: Partial<typeof v.$inferInsert> = {}) => {
    const done = await db
      .update(v)
      .set({ ...values, updatedAt: sql`now()` })
      .where(and(eq(v.id, runId), eq(v.status, 'running')))
      .returning({ id: v.id });
    if (done.length === 0) throw new Superseded();
    lastBeat = Date.now();
  };
  const checkpoint = async (values: Partial<typeof v.$inferInsert> = {}) => {
    if (job.signal?.aborted) throw new Stop('timeout');
    if (Date.now() - lastBeat >= HEARTBEAT_MS) await beat(values);
  };

  try {
    const r2 = (await mirrorState(db)).active ? await ctx.r2() : null;
    if (!r2) throw new Stop('unavailable');

    // 1. R2's keys and sizes.
    const listed = new Map<string, number>();
    for await (const info of r2.list()) {
      if (info.key.startsWith(TEST_PREFIX)) continue;
      listed.set(info.key, info.size);
      if (listed.size % 1000 === 0) await checkpoint();
    }

    // 2. Every local object, page by page in key order.
    const [totalRow] = await db
      .select({ n: count() })
      .from(schema.mediaObjects)
      .where(
        and(eq(schema.mediaObjects.driver, LOCAL_DRIVER), eq(schema.mediaObjects.status, 'synced')),
      );
    await beat({ phase: 'checking', total: totalRow?.n ?? 0 });
    const tally: Tally = {
      checked: 0,
      ok: 0,
      reuploaded: [],
      fetched: [],
      notSynced: [],
      unrecoverable: [],
    };
    const seen = new Set<string>();
    let after = '';
    for (;;) {
      const targets = await page(db, after);
      if (targets.length === 0) break;
      if (!(await mirrorState(db)).active) throw new Stop('unavailable');
      await eachLimited(targets, CONCURRENCY, async (target) => {
        seen.add(target.key);
        await verifyObject(ctx, r2, listed, target, tally);
        await checkpoint({ checked: tally.checked });
      });
      after = targets.at(-1)!.key;
      await beat({ checked: tally.checked });
    }

    // 3. What R2 has besides.
    const orphans = await orphansOf(
      db,
      [...listed.keys()].filter((key) => !seen.has(key)),
    );
    const result: VerificationResult = {
      checked: tally.checked,
      ok: tally.ok,
      reuploaded: tally.reuploaded.sort(),
      fetched: tally.fetched.sort(),
      notSynced: {
        count: tally.notSynced.length,
        keys: tally.notSynced.sort().slice(0, LISTED_KEYS),
      },
      unrecoverable: tally.unrecoverable.sort((a, b) => a.key.localeCompare(b.key)),
      orphans: { count: orphans.length, keys: orphans.slice(0, LISTED_KEYS) },
    };
    await db.transaction(async (tx) => {
      const finished = await tx
        .update(v)
        .set({
          status: 'done',
          phase: null,
          checked: tally.checked,
          result,
          finishedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(v.id, runId), eq(v.status, 'running')))
        .returning({ id: v.id });
      if (finished.length === 0) throw new Superseded();
      await audit(tx, {
        action: 'media.verify_complete',
        actorId: run.requestedBy,
        targetType: 'media_verification',
        targetId: runId,
        details: {
          checked: result.checked,
          ok: result.ok,
          reuploaded: result.reuploaded.length,
          fetched: result.fetched.length,
          notSynced: result.notSynced.count,
          unrecoverable: result.unrecoverable.length,
          orphans: result.orphans.count,
          reuploadedKeys: result.reuploaded.slice(0, AUDITED_KEYS),
          fetchedKeys: result.fetched.slice(0, AUDITED_KEYS),
        },
        ip: null,
      });
    });
    log('info', 'media verification completed', {
      runId,
      checked: result.checked,
      reuploaded: result.reuploaded.length,
      fetched: result.fetched.length,
      unrecoverable: result.unrecoverable.length,
      orphans: result.orphans.count,
    });
    return 'done';
  } catch (error) {
    if (error instanceof Superseded) {
      log('info', 'media verification superseded', { runId });
      return 'superseded';
    }
    const code = errorCode(error);
    await db
      .update(v)
      .set({
        status: 'failed',
        phase: null,
        error: code,
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(v.id, runId), eq(v.status, 'running')));
    log('warn', 'media verification failed', {
      runId,
      reason: code,
      ...(code === 'error'
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
    });
    return 'failed';
  }
}
