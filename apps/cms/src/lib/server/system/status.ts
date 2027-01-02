// The system status (docs/spec/README.md chapter 19, "健康检查"; docs/adr/0025): what
// `GET /api/manage/v1/system/status` answers and the admins' "关于" page shows. Every check is
// worked out afresh from small, indexed reads; each has a state, the reasons for it (codes the
// admin UI translates) and its values. The overall state is the worst check. Checks for features
// that are not there are left out: data-source sync (docs/adr/0055) is listed while the
// insights module is on, the AI providers (docs/adr/0074) while the ai module is;
// the origin check of the frontend (docs/adr/0031) and the off-site sync (docs/adr/0032) joined in M3,
// mail (docs/adr/0043) in M4.
import { stat, statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  worseStatus,
  type AiProvidersCheck,
  type BackupsCheck,
  type DataSourcesCheck,
  type CheckStatus,
  type DatabaseCheck,
  type DiskCheck,
  type DiskVolume,
  type MailCheck,
  type ModulesCheck,
  type OffsiteCheck,
  type OriginCheckCheck,
  type QueuesCheck,
  type StorageSyncCheck,
  type SystemStatus,
  type WebhooksCheck,
  type WorkerCheck,
} from '@bluepax/cms-client/manage';
import type { ClientAddress } from '@bluepax/cms-client';
import type { ModuleRegistry } from '@bluepax/core';
import { schema, type Database } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { and, asc, desc, eq, gte, notInArray, sql } from 'drizzle-orm';
import { readBackupSettings } from '../backups.ts';
import { clientAddressCheck } from '../client-address.ts';
import { activeModules } from '../instance.ts';
import { mailCounts } from '../mail/log.ts';
import { mailEnabled } from '../mail/outbox.ts';
import { inactiveModules } from '../module-switches.ts';
import { aiProvidersCheck } from '../modules/ai/usage.ts';
import { webhookState } from '../modules/api/webhooks.ts';
import { failedInquiryDeliveries, pushCounts } from '../modules/inquiries/webhooks/addresses.ts';
import { dataSourcesCheck } from '../modules/insights/sources.ts';
import { mirrorState, mirrorStats } from '../modules/media/mirror.ts';
import { checkRunning, latestFinishedCheck } from '../modules/media/origin-check.ts';
import { mediaDistribution } from '../modules/media/origin.ts';
import { verifications } from '../modules/media/verification.ts';
import { offsiteReadiness, type OffsiteRunDetails } from '../offsite.ts';
import { PUBLISHERS } from '../scheduled-publishing.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;

/** The limits of each check (docs/adr/0025). */
export const STATUS_LIMITS = {
  /** A worker's heartbeat older than this is late (`warn`); pg-boss beats every 30 s or so. */
  heartbeatWarnMs: 2 * MINUTE,
  /** Without a heartbeat for this long a worker counts as gone (`fail`). */
  heartbeatFailMs: 10 * MINUTE,
  /** A due job still waiting after this long is `warn`… */
  queueWarnMs: 5 * MINUTE,
  /** …and after this long `fail`. */
  queueFailMs: 30 * MINUTE,
  /** Failed jobs, scheduled publications, webhook deliveries and mails count for this long. */
  recentMs: 24 * HOUR,
  /** The latest successful daily backup is late (`warn`) after this long… */
  backupWarnMs: 26 * HOUR,
  /** …and missing (`fail`) after this long; the same limits hold for the newest off-site copy. */
  backupFailMs: 50 * HOUR,
  /** Free space below either is `warn`. */
  diskWarnRatio: 0.1,
  diskWarnBytes: 2 * GB,
  /** Free space below either is `fail`. */
  diskFailRatio: 0.05,
  diskFailBytes: 1 * GB,
  /**
   * With R2 work waiting, nothing synced for this long is `warn` (docs/adr/0029); counted from the
   * latest of: the last upload, the oldest waiting item, enabling, a retry, the passed test…
   */
  storageSyncWarnMs: 30 * MINUTE,
  /** …and for this long `fail`. */
  storageSyncFailMs: 6 * HOUR,
} as const;

export interface DiskSpace {
  /** Identifies the volume, so two folders on it are listed once. */
  device: bigint;
  free: number;
  total: number;
}

export interface StatusDeps {
  db: Database;
  jobs: Pick<Jobs, 'instances' | 'queueHealth'>;
  registry: ModuleRegistry;
  /** The local media folder. */
  uploadsDir: string;
  /** The backups folder; undefined when this process has none. */
  backupsDir: string | undefined;
  build: { version: string; build: number; commit: string };
  /** How the request that asks arrived (docs/adr/0052); left out when nobody's request asks. */
  visitor?: ClientAddress | null;
  now?: Date;
  /** Space of the volume holding a path; tests pass their own. */
  diskSpace?: (path: string) => Promise<DiskSpace>;
}

/** Builds a check: the worst state of its findings and their reasons, in order. */
class Findings<R extends string> {
  status: CheckStatus = 'ok';
  readonly reasons: R[] = [];

  add(status: CheckStatus, reason: R): void {
    this.status = worseStatus(this.status, status);
    if (!this.reasons.includes(reason)) this.reasons.push(reason);
  }
}

async function databaseCheck(db: Database): Promise<DatabaseCheck> {
  const started = performance.now();
  await db.execute(sql`select 1`);
  const latencyMs = Math.round((performance.now() - started) * 10) / 10;
  return { status: 'ok', reasons: [], latencyMs };
}

type Instance = Awaited<ReturnType<StatusDeps['jobs']['instances']>>[number];

/** Running worker processes, newest heartbeat first, and every worker row that has not stopped. */
async function workerProcesses(
  jobs: StatusDeps['jobs'],
  now: Date,
): Promise<{ instances: Instance[]; alive: Instance[] }> {
  // pg-boss keeps the rows of crashed processes (they never stop) for days: only a recent
  // heartbeat makes a worker.
  const instances = (await jobs.instances()).filter((i) => i.worker && !i.stoppedAt);
  const age = (at: Date) => Math.max(0, now.getTime() - at.getTime());
  const alive = instances.filter((i) => age(i.heartbeatAt) <= STATUS_LIMITS.heartbeatFailMs);
  return { instances, alive };
}

function workerCheck(
  { instances, alive }: { instances: Instance[]; alive: Instance[] },
  now: Date,
): WorkerCheck {
  const age = (at: Date) => Math.max(0, now.getTime() - at.getTime());
  const findings = new Findings<WorkerCheck['reasons'][number]>();
  if (alive.length === 0) findings.add('fail', 'no_worker');
  else if (age(alive[0]!.heartbeatAt) > STATUS_LIMITS.heartbeatWarnMs) {
    findings.add('warn', 'heartbeat_late');
  }
  return {
    ...findings,
    workers: alive.map((i) => ({
      name: i.name,
      host: i.host,
      pid: i.pid,
      queues: i.queues,
      startedAt: i.startedAt.toISOString(),
      heartbeatAt: i.heartbeatAt.toISOString(),
    })),
    lastHeartbeatAt: instances[0]?.heartbeatAt.toISOString() ?? null,
  };
}

async function queuesCheck(
  deps: StatusDeps,
  alive: Instance[],
  now: Date,
  since: Date,
): Promise<QueuesCheck> {
  const queues = await deps.jobs.queueHealth(now, since);
  // A queue no running worker takes (`backup` without a backups folder) is not judged by its
  // waiting jobs: the backups check reports why. With no worker at all every queue counts, as
  // nothing is taken.
  const taken = new Set(alive.flatMap((i) => i.queues));
  const served = (name: string) => alive.length === 0 || taken.has(name);
  // Content of a module that is off cannot be opened, so nobody is sent there; once the module
  // is on again its failed schedules count (docs/adr/0090).
  const off = await inactiveModules(deps.db, deps.registry);
  const hidden = Object.entries(PUBLISHERS)
    .filter(([, publisher]) => off.has(publisher.module))
    .map(([type]) => type);
  const [failed] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.publishSchedules)
    .where(
      and(
        eq(schema.publishSchedules.status, 'failed'),
        gte(schema.publishSchedules.failedAt, since),
        hidden.length > 0 ? notInArray(schema.publishSchedules.entityType, hidden) : undefined,
      ),
    );
  const findings = new Findings<QueuesCheck['reasons'][number]>();
  const longest = Math.max(
    0,
    ...queues
      .filter((q) => served(q.name))
      .map((q) => (q.oldestDueAt ? now.getTime() - q.oldestDueAt.getTime() : 0)),
  );
  if (longest > STATUS_LIMITS.queueFailMs) findings.add('fail', 'jobs_waiting');
  else if (longest > STATUS_LIMITS.queueWarnMs) findings.add('warn', 'jobs_waiting');
  if (queues.some((q) => q.failed > 0)) findings.add('warn', 'failed_jobs');
  const failedSchedules = failed?.n ?? 0;
  if (failedSchedules > 0) findings.add('warn', 'failed_schedules');
  return {
    ...findings,
    queues: queues.map((q) => ({
      name: q.name,
      due: q.due,
      oldestDueAt: q.oldestDueAt?.toISOString() ?? null,
      failed: q.failed,
      served: taken.has(q.name),
    })),
    failedSchedules,
  };
}

/** When a backup or sync finished (or started, if it never did). */
const finished = (run: { finishedAt: Date | null; startedAt: Date }) =>
  run.finishedAt ?? run.startedAt;

async function backupsCheck(deps: StatusDeps, now: Date): Promise<BackupsCheck> {
  const daily = (status: 'succeeded' | 'failed') =>
    deps.db
      .select()
      .from(schema.backupRuns)
      .where(and(eq(schema.backupRuns.kind, 'daily'), eq(schema.backupRuns.status, status)))
      .orderBy(desc(schema.backupRuns.startedAt))
      .limit(1);
  const [[success], [failure]] = await Promise.all([daily('succeeded'), daily('failed')]);
  const findings = new Findings<BackupsCheck['reasons'][number]>();
  const settings = await readBackupSettings(deps.db);
  if (!deps.backupsDir) {
    // Nothing can be backed up here, so the age of the latest backup says nothing.
    findings.add('warn', 'not_configured');
  } else if (settings?.enabled === false) {
    // Switched off by an admin (docs/adr/0032): no age to judge, but worth a look.
    findings.add('warn', 'disabled');
  } else {
    let since = success ? finished(success) : null;
    if (!since) {
      // Never backed up: count from when the instance was set up (its first account), so a
      // new instance gets a day to make its first backup.
      findings.add('ok', 'never_succeeded');
      const [first] = await deps.db
        .select({ at: schema.users.createdAt })
        .from(schema.users)
        .orderBy(asc(schema.users.createdAt))
        .limit(1);
      since = first?.at ?? now;
    }
    const age = now.getTime() - since.getTime();
    if (age > STATUS_LIMITS.backupFailMs) findings.add('fail', 'backup_late');
    else if (age > STATUS_LIMITS.backupWarnMs) findings.add('warn', 'backup_late');
    if (failure && (!success || failure.startedAt > success.startedAt)) {
      findings.add('warn', 'last_failed');
    }
  }
  return {
    ...findings,
    lastSuccess: success
      ? { finishedAt: finished(success).toISOString(), file: success.file, bytes: success.bytes }
      : null,
    lastFailure: failure
      ? { finishedAt: finished(failure).toISOString(), error: failure.error }
      : null,
  };
}

/**
 * The off-site copies of the daily backups (docs/adr/0032): judged by the newest daily backup in
 * the bucket as the latest successful sync left it, with the limits of the local backups.
 */
async function offsiteCheck(deps: StatusDeps, now: Date): Promise<OffsiteCheck> {
  const latest = (status: 'succeeded' | 'failed') =>
    deps.db
      .select()
      .from(schema.backupRuns)
      .where(and(eq(schema.backupRuns.kind, 'offsite'), eq(schema.backupRuns.status, status)))
      .orderBy(desc(schema.backupRuns.startedAt))
      .limit(1);
  const [readiness, settings, [success], [failure]] = await Promise.all([
    offsiteReadiness(deps.db),
    readBackupSettings(deps.db),
    latest('succeeded'),
    latest('failed'),
  ]);
  const details = success?.details as OffsiteRunDetails | null | undefined;
  const newest = details?.remote?.[0] ?? null;
  const findings = new Findings<OffsiteCheck['reasons'][number]>();
  if (!readiness?.enabled) {
    findings.add('ok', 'not_enabled');
  } else if (settings?.enabled === false) {
    // The backups check warns already; nothing new is made to copy.
    findings.add('ok', 'backups_disabled');
  } else {
    if (!readiness.tested) findings.add('warn', 'untested');
    let since = newest ? new Date(newest.takenAt) : null;
    if (!since) {
      findings.add('ok', 'never_succeeded');
      since = readiness.enabledAt ?? now;
    }
    const age = now.getTime() - since.getTime();
    if (age > STATUS_LIMITS.backupFailMs) findings.add('fail', 'offsite_late');
    else if (age > STATUS_LIMITS.backupWarnMs) findings.add('warn', 'offsite_late');
    if (failure && (!success || failure.startedAt > success.startedAt)) {
      findings.add('warn', 'last_failed');
    }
  }
  return {
    ...findings,
    enabled: readiness?.enabled ?? false,
    bucket: readiness?.bucket ?? null,
    newest: newest ? { file: newest.name, takenAt: newest.takenAt } : null,
    lastSuccess: success
      ? {
          finishedAt: finished(success).toISOString(),
          uploaded: details?.uploaded?.length ?? 0,
        }
      : null,
    lastFailure: failure
      ? { finishedAt: finished(failure).toISOString(), error: failure.error }
      : null,
  };
}

/** The nearest existing folder at or above `path`: a folder that is not made yet has no volume. */
async function existing(path: string): Promise<string> {
  let current = resolve(path);
  for (;;) {
    try {
      await stat(current);
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

async function nodeDiskSpace(path: string): Promise<DiskSpace> {
  const at = await existing(path);
  const [info, fs] = await Promise.all([stat(at, { bigint: true }), statfs(at, { bigint: true })]);
  return {
    device: info.dev,
    free: Number(fs.bavail * fs.bsize),
    total: Number(fs.blocks * fs.bsize),
  };
}

async function diskCheck(deps: StatusDeps): Promise<DiskCheck> {
  const space = deps.diskSpace ?? nodeDiskSpace;
  const folders: [DiskVolume['uses'][number], string][] = [['uploads', deps.uploadsDir]];
  if (deps.backupsDir) folders.push(['backups', deps.backupsDir]);
  const findings = new Findings<DiskCheck['reasons'][number]>();
  const volumes = new Map<bigint, DiskVolume>();
  for (const [use, path] of folders) {
    let info: DiskSpace;
    try {
      info = await space(path);
    } catch {
      findings.add('warn', 'unavailable');
      continue;
    }
    const known = volumes.get(info.device);
    if (known) {
      known.uses.push(use);
      continue;
    }
    volumes.set(info.device, { uses: [use], freeBytes: info.free, totalBytes: info.total });
    const ratio = info.total > 0 ? info.free / info.total : 0;
    if (ratio < STATUS_LIMITS.diskFailRatio || info.free < STATUS_LIMITS.diskFailBytes) {
      findings.add('fail', 'low_space');
    } else if (ratio < STATUS_LIMITS.diskWarnRatio || info.free < STATUS_LIMITS.diskWarnBytes) {
      findings.add('warn', 'low_space');
    }
  }
  return { ...findings, volumes: [...volumes.values()] };
}

/** With the pushes of inquiries while that module is on (docs/adr/0048). */
async function webhooksCheck(deps: StatusDeps, since: Date): Promise<WebhooksCheck> {
  const { db } = deps;
  const [{ configured }, rows, pushes] = await Promise.all([
    webhookState(db),
    db
      .select({
        status: schema.webhookDeliveries.status,
        n: sql<number>`count(*)::int`,
      })
      .from(schema.webhookDeliveries)
      .where(gte(schema.webhookDeliveries.createdAt, since))
      .groupBy(schema.webhookDeliveries.status),
    activeModules(db, deps.registry).then((active) =>
      active.has('inquiries')
        ? Promise.all([pushCounts(db, since), failedInquiryDeliveries(db, since)])
        : null,
    ),
  ]);
  const last24h = { delivered: 0, failed: 0, pending: 0 };
  for (const row of rows) last24h[row.status] = row.n;
  const findings = new Findings<WebhooksCheck['reasons'][number]>();
  if (last24h.failed > 0) findings.add('warn', 'failed_deliveries');
  // Only failures somebody still has to deal with warn: the count of the inquiry list's and the
  // dashboard's notice. A push sent again and delivered, or stopped by an admin, stays in
  // `last24h.failed` as what happened (docs/adr/0051).
  if (pushes && pushes[1] > 0) findings.add('warn', 'failed_inquiry_deliveries');
  return { ...findings, configured, last24h, inquiries: pushes ? pushes[0] : null };
}

/** Without SMTP settings no mail is written: nothing to warn about (docs/adr/0043). */
async function mailCheck(db: Database, since: Date): Promise<MailCheck> {
  const [configured, last24h] = await Promise.all([mailEnabled(db), mailCounts(db, since)]);
  const findings = new Findings<MailCheck['reasons'][number]>();
  if (last24h.failed > 0) findings.add('warn', 'failed_mails');
  return { ...findings, configured, last24h };
}

async function storageSyncCheck(db: Database, now: Date): Promise<StorageSyncCheck> {
  const state = await mirrorState(db);
  const [stats, distribution, { finished, done }] = await Promise.all([
    mirrorStats(db, state),
    mediaDistribution(db),
    verifications(db),
  ]);
  const findings = new Findings<StorageSyncCheck['reasons'][number]>();
  if (!state.enabled) {
    findings.add('ok', 'not_enabled');
  } else {
    if (!state.backfillCompletedAt) findings.add('ok', 'backfilling');
    if (state.paused) findings.add('warn', 'paused');
    if (stats.failed > 0) findings.add('warn', 'sync_failed');
    if (!state.paused && stats.pending > 0) {
      const since = Math.max(
        ...[
          stats.lastSyncedAt,
          stats.oldestPendingAt,
          state.enabledAt,
          state.retriedAt,
          state.testedAt,
        ].map((t) => t?.getTime() ?? 0),
      );
      const idle = now.getTime() - since;
      if (idle > STATUS_LIMITS.storageSyncFailMs) findings.add('fail', 'sync_stalled');
      else if (idle > STATUS_LIMITS.storageSyncWarnMs) findings.add('warn', 'sync_stalled');
    }
    // Until a later run gets to the end and finds nothing left (docs/adr/0030).
    if ((done?.result?.unrecoverable.length ?? 0) > 0) {
      findings.add('warn', 'verify_unrecoverable');
    }
  }
  const iso = (t: Date | null) => t?.toISOString() ?? null;
  return {
    ...findings,
    mode: state.enabled ? 'mirror' : 'local',
    paused: state.paused,
    pending: stats.pending,
    failed: stats.failed,
    oldestPendingAt: iso(stats.oldestPendingAt),
    lastSyncedAt: iso(stats.lastSyncedAt),
    backfill: stats.backfill
      ? {
          total: stats.backfill.total,
          synced: stats.backfill.synced,
          completedAt: iso(stats.backfill.completedAt),
        }
      : null,
    origin: distribution.origin,
    verification:
      finished && finished.finishedAt
        ? {
            at: finished.finishedAt.toISOString(),
            status: finished.status === 'done' ? 'done' : 'failed',
            unrecoverable: finished.result?.unrecoverable.length ?? null,
            orphans: finished.result?.orphans.count ?? null,
          }
        : null,
  };
}

/**
 * The latest origin check of the frontend that finished (docs/adr/0031): problems are `warn`, never
 * `fail`; a check that judged by another media origin than the current one no longer counts.
 */
async function originCheckCheck(db: Database): Promise<OriginCheckCheck> {
  const [latest, running, distribution] = await Promise.all([
    latestFinishedCheck(db),
    checkRunning(db),
    mediaDistribution(db),
  ]);
  const findings = new Findings<OriginCheckCheck['reasons'][number]>();
  if (!latest) {
    findings.add('ok', 'never_checked');
  } else if (latest.origin !== null && latest.origin !== distribution.origin) {
    findings.add('ok', 'outdated');
  } else if (latest.status !== 'done') {
    findings.add('warn', 'check_failed');
  } else {
    if ((latest.counts?.mismatch ?? 0) > 0) findings.add('warn', 'mismatch');
    if ((latest.counts?.unreachable ?? 0) > 0) findings.add('warn', 'unreachable');
    if ((latest.counts?.stale ?? 0) > 0) findings.add('warn', 'stale');
  }
  return {
    ...findings,
    running,
    latest:
      latest && latest.finishedAt
        ? {
            id: latest.id,
            at: latest.finishedAt.toISOString(),
            status: latest.status === 'done' ? 'done' : 'failed',
            origin: latest.origin,
            pages: latest.pages,
            pagesFailed: latest.pagesFailed,
            error: latest.error,
            counts: latest.counts,
          }
        : null,
  };
}

async function modulesCheck(
  deps: StatusDeps,
  now: Date,
): Promise<{
  modules: ModulesCheck;
  dataSources?: DataSourcesCheck;
  aiProviders?: AiProvidersCheck;
}> {
  const active = await activeModules(deps.db, deps.registry);
  const modules: ModulesCheck = { status: 'ok', reasons: [], enabled: [...active].sort() };
  // The data sources belong to the insights dashboards and the providers to the ai module: no
  // check while the module is off (chapter 19: checks of features that are not there are
  // left out; docs/adr/0055, 0074).
  return {
    modules,
    ...(active.has('insights') && { dataSources: await dataSourcesCheck(deps.db, now) }),
    ...(active.has('ai') && { aiProviders: await aiProvidersCheck(deps.db, now) }),
  };
}

/**
 * Runs every check. Throws when the database cannot be reached (the caller answers 503); the
 * other checks report their own trouble in their state.
 */
export async function systemStatus(deps: StatusDeps): Promise<SystemStatus> {
  const now = deps.now ?? new Date();
  const since = new Date(now.getTime() - STATUS_LIMITS.recentMs);
  const database = await databaseCheck(deps.db);
  const processes = await workerProcesses(deps.jobs, now);
  const worker = workerCheck(processes, now);
  const [
    queues,
    backups,
    offsite,
    disk,
    webhooks,
    mail,
    storageSync,
    originCheck,
    { modules, dataSources, aiProviders },
  ] = await Promise.all([
    queuesCheck(deps, processes.alive, now, since),
    backupsCheck(deps, now),
    offsiteCheck(deps, now),
    diskCheck(deps),
    webhooksCheck(deps, since),
    mailCheck(deps.db, since),
    storageSyncCheck(deps.db, now),
    originCheckCheck(deps.db),
    modulesCheck(deps, now),
  ]);
  const checks = {
    database,
    worker,
    queues,
    backups,
    offsite,
    disk,
    webhooks,
    mail,
    storageSync,
    originCheck,
    ...(dataSources ? { dataSources } : {}),
    ...(aiProviders ? { aiProviders } : {}),
    modules,
    clientAddress: clientAddressCheck(deps.visitor ?? null),
  };
  const status = Object.values(checks).reduce<CheckStatus>(
    (worst, check) => worseStatus(worst, check.status),
    'ok',
  );
  return {
    status,
    checkedAt: now.toISOString(),
    version: deps.build.version,
    build: deps.build.build,
    commit: deps.build.commit,
    checks,
  };
}

/** For the 503: whether the database answers at all. */
export async function databaseReachable(db: Database): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}
