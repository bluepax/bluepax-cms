// The checks of the system status and their limits (docs/adr/0025), against a real database with
// the worker registry, the queues and the disks played by doubles.
import { fileURLToPath } from 'node:url';
import { systemStatusSchema } from '@bluepax/cms-client/manage';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import type { QueueHealth, QueueInstance } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { saveWebhookSettings, rotateWebhookSecret } from '../modules/api/webhooks.ts';
import { systemStatus, type DiskSpace, type StatusDeps } from './status.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);

const NOW = new Date('2026-12-09T12:00:00Z');
const GB = 1024 ** 3;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

const config = configFromPreset({
  type: 'corporate',
  name: 'Status Co',
  contentLanguages: ['en'],
  primaryLanguage: 'en',
  adminLocale: 'en',
  frontendBaseUrl: 'https://www.example.com',
});

function worker(heartbeatAgo: number, extra: Partial<QueueInstance> = {}): QueueInstance {
  return {
    id: randomUUID(),
    name: 'worker',
    host: 'cms-1',
    pid: 42,
    live: true,
    worker: true,
    queues: ['backup', 'cleanup', 'image', 'publish', 'webhook'],
    startedAt: ago(HOUR),
    heartbeatAt: ago(heartbeatAgo),
    stoppedAt: null,
    ...extra,
  };
}

const idle = (): QueueHealth[] =>
  (['backup', 'cleanup', 'image', 'publish', 'webhook'] as const).map((name) => ({
    name,
    due: 0,
    oldestDueAt: null,
    failed: 0,
  }));

describe.skipIf(!baseUrl)('system status', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let adminId: string;
  let instances: QueueInstance[];
  let queues: QueueHealth[];
  let disks: Record<string, DiskSpace | Error>;

  const deps = (extra: Partial<StatusDeps> = {}): StatusDeps => ({
    db,
    jobs: { instances: async () => instances, queueHealth: async () => queues },
    registry,
    uploadsDir: '/data/uploads',
    backupsDir: '/data/backups',
    build: { version: '1.0.0', build: 7, commit: 'abc1234' },
    now: NOW,
    diskSpace: async (path) => {
      const disk = disks[path];
      if (!disk || disk instanceof Error) throw disk ?? new Error('no such disk');
      return disk;
    },
    ...extra,
  });

  const check = async <K extends keyof Awaited<ReturnType<typeof systemStatus>>['checks']>(
    name: K,
    extra?: Partial<StatusDeps>,
  ) => (await systemStatus(deps(extra))).checks[name];

  async function backupRun(
    status: 'succeeded' | 'failed' | 'running',
    startedAgo: number,
    kind = 'daily',
  ) {
    await db.insert(schema.backupRuns).values({
      kind,
      status,
      file: status === 'succeeded' ? `daily-${startedAgo}.dump` : null,
      bytes: status === 'succeeded' ? 2048 : null,
      error: status === 'failed' ? 'pg_dump failed' : null,
      startedAt: ago(startedAgo),
      finishedAt: status === 'running' ? null : ago(startedAgo - MIN),
    });
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'status'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    ({ adminId } = (await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    })) as { adminId: string });
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    instances = [worker(30_000)];
    queues = idle();
    disks = {
      '/data/uploads': { device: 1n, free: 400 * GB, total: 1000 * GB },
      '/data/backups': { device: 1n, free: 400 * GB, total: 1000 * GB },
    };
    await db.delete(schema.backupRuns);
    await db.delete(schema.webhookDeliveries);
    await db.delete(schema.publishSchedules);
    await db.update(schema.users).set({ createdAt: ago(HOUR) });
    await backupRun('succeeded', 9 * HOUR);
  });

  it('is ok when everything is, and fits the contract exactly', async () => {
    const status = await systemStatus(deps());
    expect(systemStatusSchema.parse(status)).toEqual(status);
    expect(status).toMatchObject({
      status: 'ok',
      checkedAt: NOW.toISOString(),
      version: '1.0.0',
      build: 7,
      commit: 'abc1234',
    });
    expect(Object.keys(status.checks)).toEqual([
      'database',
      'worker',
      'queues',
      'backups',
      'disk',
      'webhooks',
      'modules',
    ]);
    for (const check of Object.values(status.checks)) {
      expect(check).toMatchObject({ status: 'ok', reasons: [] });
    }
    expect(status.checks.modules.enabled).toEqual(expect.arrayContaining(['api', 'site']));
  });

  it('judges the worker by its latest heartbeat', async () => {
    expect(await check('worker')).toMatchObject({ status: 'ok', reasons: [] });
    instances = [worker(5 * MIN)];
    expect(await check('worker')).toMatchObject({ status: 'warn', reasons: ['heartbeat_late'] });
    // A crashed process keeps its row without stopping; a quiet one is no worker.
    instances = [worker(15 * MIN)];
    const gone = await check('worker');
    expect(gone).toMatchObject({ status: 'fail', reasons: ['no_worker'], workers: [] });
    expect(gone.lastHeartbeatAt).toBe(ago(15 * MIN).toISOString());
    // A stopped worker and a web-only process do not count.
    instances = [worker(10_000, { stoppedAt: ago(5_000) }), worker(10_000, { worker: false })];
    expect(await check('worker')).toMatchObject({
      status: 'fail',
      reasons: ['no_worker'],
      lastHeartbeatAt: null,
    });
    // One live worker next to a dead row is enough.
    instances = [worker(20_000), worker(3 * HOUR)];
    expect(await check('worker')).toMatchObject({ status: 'ok' });
    expect((await check('worker')).workers).toHaveLength(1);
    // The overall state is the worst check.
    instances = [];
    expect((await systemStatus(deps())).status).toBe('fail');
  });

  it('judges the queues by how long due jobs wait and by recent failures', async () => {
    const waiting = (minutes: number) =>
      idle().map((q) =>
        q.name === 'publish' ? { ...q, due: 3, oldestDueAt: ago(minutes * MIN) } : q,
      );
    queues = waiting(4);
    expect(await check('queues')).toMatchObject({ status: 'ok', reasons: [] });
    queues = waiting(10);
    expect(await check('queues')).toMatchObject({ status: 'warn', reasons: ['jobs_waiting'] });
    queues = waiting(31);
    expect(await check('queues')).toMatchObject({ status: 'fail', reasons: ['jobs_waiting'] });
    queues = idle().map((q) => (q.name === 'webhook' ? { ...q, failed: 2 } : q));
    expect(await check('queues')).toMatchObject({ status: 'warn', reasons: ['failed_jobs'] });
    // The image queue (docs/adr/0028) counts like the others.
    queues = idle().map((q) =>
      q.name === 'image' ? { ...q, due: 3, oldestDueAt: ago(6 * MIN) } : q,
    );
    expect(await check('queues')).toMatchObject({ status: 'warn', reasons: ['jobs_waiting'] });
    queues = idle().map((q) => (q.name === 'image' ? { ...q, failed: 1 } : q));
    expect(await check('queues')).toMatchObject({ status: 'warn', reasons: ['failed_jobs'] });

    // A queue no running worker takes (no backups folder) is listed but not judged by its
    // waiting jobs; with no worker at all every queue counts.
    queues = idle().map((q) =>
      q.name === 'backup' ? { ...q, due: 1, oldestDueAt: ago(10 * 24 * HOUR) } : q,
    );
    instances = [worker(30_000, { queues: ['cleanup', 'image', 'publish', 'webhook'] })];
    const unserved = await check('queues');
    expect(unserved).toMatchObject({ status: 'ok', reasons: [] });
    expect(unserved.queues.find((q) => q.name === 'backup')).toMatchObject({
      due: 1,
      served: false,
    });
    expect(unserved.queues.find((q) => q.name === 'publish')).toMatchObject({ served: true });
    instances = [
      worker(3 * HOUR, { queues: ['backup', 'cleanup', 'image', 'publish', 'webhook'] }),
    ];
    expect(await check('queues')).toMatchObject({ status: 'fail', reasons: ['jobs_waiting'] });
    instances = [worker(30_000)];

    queues = idle();
    const schedule = (failedAgo: number) => ({
      entityType: 'page',
      entityId: randomUUID(),
      locale: 'en',
      publishAt: ago(failedAgo + MIN),
      status: 'failed' as const,
      jobId: randomUUID(),
      error: 'not_allowed',
      failedAt: ago(failedAgo),
    });
    await db.insert(schema.publishSchedules).values(schedule(25 * HOUR));
    expect(await check('queues')).toMatchObject({ status: 'ok', failedSchedules: 0 });
    await db.insert(schema.publishSchedules).values(schedule(HOUR));
    expect(await check('queues')).toMatchObject({
      status: 'warn',
      reasons: ['failed_schedules'],
      failedSchedules: 1,
    });
  });

  it('judges the backups by the age of the latest successful daily one', async () => {
    expect(await check('backups')).toMatchObject({
      status: 'ok',
      reasons: [],
      lastSuccess: { file: `daily-${9 * HOUR}.dump`, bytes: 2048 },
      lastFailure: null,
    });
    await db.delete(schema.backupRuns);
    // Manual backups and running ones say nothing about the schedule.
    await backupRun('succeeded', HOUR, 'manual');
    await backupRun('running', MIN);
    await backupRun('succeeded', 30 * HOUR);
    expect(await check('backups')).toMatchObject({ status: 'warn', reasons: ['backup_late'] });
    await backupRun('failed', 2 * HOUR);
    expect(await check('backups')).toMatchObject({
      status: 'warn',
      reasons: ['backup_late', 'last_failed'],
      lastFailure: { error: 'pg_dump failed' },
    });
    await db.delete(schema.backupRuns);
    await backupRun('succeeded', 51 * HOUR);
    expect(await check('backups')).toMatchObject({ status: 'fail', reasons: ['backup_late'] });
    // A failure before the latest success is over.
    await backupRun('failed', 52 * HOUR);
    await backupRun('succeeded', 2 * HOUR);
    expect(await check('backups')).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('gives a new instance a day for its first backup, and warns without a backups folder', async () => {
    await db.delete(schema.backupRuns);
    expect(await check('backups')).toMatchObject({
      status: 'ok',
      reasons: ['never_succeeded'],
      lastSuccess: null,
    });
    await db.update(schema.users).set({ createdAt: ago(30 * HOUR) });
    expect(await check('backups')).toMatchObject({
      status: 'warn',
      reasons: ['never_succeeded', 'backup_late'],
    });
    await db.update(schema.users).set({ createdAt: ago(60 * HOUR) });
    expect(await check('backups')).toMatchObject({
      status: 'fail',
      reasons: ['never_succeeded', 'backup_late'],
    });
    expect(await check('backups', { backupsDir: undefined })).toMatchObject({
      status: 'warn',
      reasons: ['not_configured'],
    });
  });

  it('judges the disks by their free space, each disk once', async () => {
    expect(await check('disk')).toEqual({
      status: 'ok',
      reasons: [],
      volumes: [{ uses: ['uploads', 'backups'], freeBytes: 400 * GB, totalBytes: 1000 * GB }],
    });
    disks['/data/backups'] = { device: 2n, free: 80 * GB, total: 1000 * GB };
    expect(await check('disk')).toMatchObject({
      status: 'warn',
      reasons: ['low_space'],
      volumes: [{ uses: ['uploads'] }, { uses: ['backups'], freeBytes: 80 * GB }],
    });
    disks['/data/backups'] = { device: 2n, free: 40 * GB, total: 1000 * GB };
    expect(await check('disk')).toMatchObject({ status: 'fail', reasons: ['low_space'] });
    // Small disks: the absolute limits.
    disks['/data/backups'] = { device: 2n, free: 1.5 * GB, total: 10 * GB };
    expect(await check('disk')).toMatchObject({ status: 'warn', reasons: ['low_space'] });
    disks['/data/backups'] = { device: 2n, free: 0.5 * GB, total: 5 * GB };
    expect(await check('disk')).toMatchObject({ status: 'fail', reasons: ['low_space'] });
    disks['/data/backups'] = new Error('EACCES');
    expect(await check('disk')).toMatchObject({
      status: 'warn',
      reasons: ['unavailable'],
      volumes: [{ uses: ['uploads'] }],
    });
    // Without a backups folder only the uploads are looked at.
    expect((await check('disk', { backupsDir: undefined })).volumes).toHaveLength(1);
  });

  it('reads the real disk of a folder that does not exist yet', async () => {
    const disk = await check('disk', {
      diskSpace: undefined,
      uploadsDir: `/tmp/bluepax-status-${randomUUID()}/not/made/yet`,
      backupsDir: undefined,
    });
    expect(disk.volumes).toHaveLength(1);
    expect(disk.volumes[0]!.totalBytes).toBeGreaterThan(0);
  });

  it('counts the webhook deliveries of the last 24 hours', async () => {
    const actor = { id: adminId, ip: null };
    expect(await check('webhooks')).toEqual({
      status: 'ok',
      reasons: [],
      configured: false,
      last24h: { delivered: 0, failed: 0, pending: 0 },
    });
    await saveWebhookSettings(
      db,
      { url: 'https://www.example.com/hook', allowPrivate: false },
      actor,
    );
    await rotateWebhookSecret(db, Buffer.alloc(32, 3), actor);
    const delivery = (status: 'pending' | 'delivered' | 'failed', createdAgo: number) => ({
      event: 'content.published',
      payload: {},
      status,
      createdAt: ago(createdAgo),
    });
    await db
      .insert(schema.webhookDeliveries)
      .values([
        delivery('delivered', HOUR),
        delivery('delivered', 2 * HOUR),
        delivery('pending', MIN),
        delivery('failed', 30 * HOUR),
      ]);
    expect(await check('webhooks')).toEqual({
      status: 'ok',
      reasons: [],
      configured: true,
      last24h: { delivered: 2, failed: 0, pending: 1 },
    });
    await db.insert(schema.webhookDeliveries).values(delivery('failed', 3 * HOUR));
    expect(await check('webhooks')).toMatchObject({
      status: 'warn',
      reasons: ['failed_deliveries'],
      last24h: { delivered: 2, failed: 1, pending: 1 },
    });
  });
});
