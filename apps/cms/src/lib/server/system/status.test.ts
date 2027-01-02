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
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initializeInstance, updateInstanceConfig } from '../instance.ts';
import { switchModule } from '../module-switches.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { saveSmtp } from '../modules/site/settings.ts';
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
    queues: ['backup', 'cleanup', 'image', 'mail', 'mirror', 'publish', 'webhook'],
    startedAt: ago(HOUR),
    heartbeatAt: ago(heartbeatAgo),
    stoppedAt: null,
    ...extra,
  };
}

const idle = (): QueueHealth[] =>
  (['backup', 'cleanup', 'image', 'mail', 'mirror', 'publish', 'webhook'] as const).map((name) => ({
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
      'offsite',
      'disk',
      'webhooks',
      'mail',
      'storageSync',
      'originCheck',
      'dataSources',
      'aiProviders',
      'modules',
      'clientAddress',
    ]);
    const { storageSync, originCheck, offsite, dataSources, aiProviders, ...others } =
      status.checks;
    for (const check of Object.values(others)) {
      expect(check).toMatchObject({ status: 'ok', reasons: [] });
    }
    // Local only is fine, and says so.
    expect(storageSync).toEqual({
      status: 'ok',
      reasons: ['not_enabled'],
      mode: 'local',
      paused: false,
      pending: 0,
      failed: 0,
      oldestPendingAt: null,
      lastSyncedAt: null,
      backfill: null,
      origin: 'local',
      verification: null,
    });
    // So is no off-site backup (docs/adr/0032).
    expect(offsite).toEqual({
      status: 'ok',
      reasons: ['not_enabled'],
      enabled: false,
      bucket: null,
      newest: null,
      lastSuccess: null,
      lastFailure: null,
    });
    // No origin check yet is fine too.
    expect(originCheck).toEqual({
      status: 'ok',
      reasons: ['never_checked'],
      running: false,
      latest: null,
    });
    // Neither is a dashboard without data sources (docs/adr/0055).
    expect(dataSources).toEqual({ status: 'ok', reasons: ['not_configured'], sources: [] });
    // Nor is having no AI provider yet (docs/adr/0074).
    expect(aiProviders).toEqual({
      status: 'ok',
      reasons: ['not_configured'],
      providers: 0,
      defaults: { writing: false, translation: false },
      spentUsd: 0,
      limitUsd: null,
    });
    expect(status.checks.modules.enabled).toEqual(
      expect.arrayContaining(['api', 'insights', 'site']),
    );
  });

  it('lists the data sources only while the insights module is on', async () => {
    const actor = { id: adminId, ip: null };
    await switchModule(db, registry, { id: 'insights', enabled: false }, actor);
    try {
      const status = await systemStatus(deps());
      expect(systemStatusSchema.parse(status)).toEqual(status);
      expect(Object.keys(status.checks)).not.toContain('dataSources');
      expect(status.checks.modules.enabled).not.toContain('insights');
      expect(status.status).toBe('ok');
    } finally {
      await switchModule(db, registry, { id: 'insights', enabled: true }, actor);
    }
    expect(Object.keys((await systemStatus(deps())).checks)).toContain('dataSources');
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
    // Content of a module that is off cannot be opened: nobody is sent there (docs/adr/0090).
    await db
      .insert(schema.publishSchedules)
      .values({ ...schedule(HOUR), entityType: 'catalog_item', error: 'module_off' });
    const catalog = (enabled: boolean) =>
      db
        .insert(schema.instanceModules)
        .values({ moduleId: 'catalog', enabled })
        .onConflictDoUpdate({ target: schema.instanceModules.moduleId, set: { enabled } });
    await catalog(false);
    expect(await check('queues')).toMatchObject({ failedSchedules: 1 });
    await catalog(true);
    expect(await check('queues')).toMatchObject({ failedSchedules: 2 });
    await catalog(false);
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

  it('warns when an admin switched the daily backup off, whatever its age (docs/adr/0032)', async () => {
    const switchTo = (enabled: boolean) =>
      updateInstanceConfig(db, (c) => ({ ...c, backups: { ...c.backups, enabled } }));
    await switchTo(false);
    try {
      await db.delete(schema.backupRuns);
      await backupRun('succeeded', 80 * HOUR);
      expect(await check('backups')).toMatchObject({ status: 'warn', reasons: ['disabled'] });
      // Without a backups folder that says more.
      expect(await check('backups', { backupsDir: undefined })).toMatchObject({
        reasons: ['not_configured'],
      });
    } finally {
      await switchTo(true);
    }
    expect(await check('backups')).toMatchObject({ status: 'fail', reasons: ['backup_late'] });
  });

  it('judges the off-site copies by the newest one in the bucket (docs/adr/0032)', async () => {
    const revision = randomUUID();
    const offsite = (value: Record<string, unknown>) =>
      db
        .insert(schema.settings)
        .values({ key: 'backups.offsite', value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
    const settings = {
      accountId: '0'.repeat(32),
      jurisdiction: 'default',
      bucket: 'bluepax-backups',
      accessKeyId: 'x',
      secretAccessKey: 'x',
      revision,
      savedAt: ago(3 * 24 * HOUR).toISOString(),
      lastTest: { at: ago(3 * 24 * HOUR).toISOString(), revision, status: 'passed', steps: [] },
      enabledAt: ago(3 * HOUR).toISOString(),
    };
    async function sync(status: 'succeeded' | 'failed', startedAgo: number, newestAgo?: number) {
      const remote =
        newestAgo === undefined
          ? []
          : [
              {
                name: `daily-${newestAgo}.dump`,
                bytes: 100,
                takenAt: ago(newestAgo).toISOString(),
              },
            ];
      await db.insert(schema.backupRuns).values({
        kind: 'offsite',
        status,
        error: status === 'failed' ? 'r2: PUT failed with 500' : null,
        details: {
          bucket: 'bluepax-backups',
          keyId: 'k',
          uploaded: ['x'],
          removeFailed: [],
          remote,
        },
        startedAt: ago(startedAgo),
        finishedAt: ago(startedAgo - MIN),
      });
    }
    try {
      // Saved but off.
      await offsite({ ...settings, enabledAt: null });
      expect(await check('offsite')).toMatchObject({
        status: 'ok',
        reasons: ['not_enabled'],
        enabled: false,
        bucket: 'bluepax-backups',
      });
      // On, nothing synced yet: counted from enabling.
      await offsite(settings);
      expect(await check('offsite')).toMatchObject({
        status: 'ok',
        reasons: ['never_succeeded'],
        enabled: true,
        newest: null,
      });
      await offsite({ ...settings, enabledAt: ago(30 * HOUR).toISOString() });
      expect(await check('offsite')).toMatchObject({
        status: 'warn',
        reasons: ['never_succeeded', 'offsite_late'],
      });
      // The newest copy in the bucket counts, not when the sync ran.
      await sync('succeeded', HOUR, 9 * HOUR);
      const synced = await check('offsite');
      expect(synced).toMatchObject({
        status: 'ok',
        reasons: [],
        newest: { file: `daily-${9 * HOUR}.dump`, takenAt: ago(9 * HOUR).toISOString() },
        lastSuccess: { uploaded: 1 },
        lastFailure: null,
      });
      expect(systemStatusSchema.shape.checks.shape.offsite.parse(synced)).toEqual(synced);
      await sync('succeeded', 30 * MIN, 27 * HOUR);
      expect(await check('offsite')).toMatchObject({ status: 'warn', reasons: ['offsite_late'] });
      await sync('succeeded', 20 * MIN, 51 * HOUR);
      expect(await check('offsite')).toMatchObject({ status: 'fail', reasons: ['offsite_late'] });
      await sync('succeeded', 10 * MIN, 2 * HOUR);
      await sync('failed', 5 * MIN);
      expect(await check('offsite')).toMatchObject({
        status: 'warn',
        reasons: ['last_failed'],
        lastFailure: { error: 'r2: PUT failed with 500' },
      });
      // Changed values not tested yet pause the sync.
      await offsite({ ...settings, revision: randomUUID() });
      expect((await check('offsite')).reasons).toEqual(['untested', 'last_failed']);
      // With daily backups switched off, only the backups check speaks up.
      await updateInstanceConfig(db, (c) => ({ ...c, backups: { ...c.backups, enabled: false } }));
      expect(await check('offsite')).toMatchObject({
        status: 'ok',
        reasons: ['backups_disabled'],
      });
    } finally {
      await updateInstanceConfig(db, (c) => ({ ...c, backups: { ...c.backups, enabled: true } }));
      await db.delete(schema.settings).where(eq(schema.settings.key, 'backups.offsite'));
    }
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
      inquiries: { addresses: 0, last24h: { delivered: 0, failed: 0, pending: 0 } },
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
      inquiries: { addresses: 0, last24h: { delivered: 0, failed: 0, pending: 0 } },
    });
    await db.insert(schema.webhookDeliveries).values(delivery('failed', 3 * HOUR));
    expect(await check('webhooks')).toMatchObject({
      status: 'warn',
      reasons: ['failed_deliveries'],
      last24h: { delivered: 2, failed: 1, pending: 1 },
    });
  });

  it('counts the pushes of inquiries apart, tests left out, while that module is on', async () => {
    const [hook] = await db
      .insert(schema.inquiryWebhooks)
      .values({ name: 'Sales', template: 'slack', url: 'x', urlHint: 'hooks.slack.com …abcd' })
      .returning();
    await db.insert(schema.inquiryWebhooks).values({
      name: 'Off',
      template: 'generic',
      url: 'x',
      urlHint: 'x',
      enabled: false,
    });
    const push = (
      status: 'pending' | 'delivered' | 'failed',
      createdAgo: number,
      kind: 'inquiry' | 'test' = 'inquiry',
    ) => ({
      kind,
      webhookId: hook!.id,
      webhookName: 'Sales',
      template: 'slack' as const,
      status,
      createdAt: ago(createdAgo),
    });
    await db
      .insert(schema.inquiryWebhookDeliveries)
      .values([
        push('delivered', HOUR),
        push('pending', MIN),
        push('failed', 30 * HOUR),
        push('failed', MIN, 'test'),
      ]);
    expect(await check('webhooks')).toMatchObject({
      status: 'ok',
      reasons: [],
      inquiries: { addresses: 1, last24h: { delivered: 1, failed: 0, pending: 1 } },
    });
    // A failure nobody can send again (its inquiry is gone) is counted and does not warn.
    await db.insert(schema.inquiryWebhookDeliveries).values(push('failed', 2 * HOUR));
    expect(await check('webhooks')).toMatchObject({
      status: 'ok',
      reasons: [],
      inquiries: { addresses: 1, last24h: { delivered: 1, failed: 1, pending: 1 } },
    });
    const [inquiry] = await db
      .insert(schema.inquiries)
      .values({
        locale: 'en',
        name: 'Ada',
        message: 'Hello',
        email: 'visitor@example.com',
        clientIp: '203.0.113.50',
        userAgent: 'Mozilla/5.0 (Test)',
        turnstile: 'off',
      })
      .returning();
    const [failed] = await db
      .insert(schema.inquiryWebhookDeliveries)
      .values({ ...push('failed', 90 * MIN), inquiryId: inquiry!.id })
      .returning();
    expect(await check('webhooks')).toMatchObject({
      status: 'warn',
      reasons: ['failed_inquiry_deliveries'],
      inquiries: { addresses: 1, last24h: { delivered: 1, failed: 2, pending: 1 } },
    });
    // Sent again and delivered: the failure stays in the counts, the warning goes at once.
    await db
      .insert(schema.inquiryWebhookDeliveries)
      .values({ ...push('delivered', 5 * MIN), inquiryId: inquiry!.id, resendOf: failed!.id });
    expect(await check('webhooks')).toMatchObject({
      status: 'ok',
      reasons: [],
      inquiries: { addresses: 1, last24h: { delivered: 2, failed: 2, pending: 1 } },
    });
    const actor = { id: adminId, ip: null };
    await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
    try {
      expect(await check('webhooks')).toMatchObject({ status: 'ok', reasons: [], inquiries: null });
    } finally {
      await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
    }
  });
  it('counts mails of the last 24 hours and warns about failed ones (docs/adr/0043)', async () => {
    const actor = { id: adminId, ip: null };
    // Not set up is fine: no mail is written then.
    expect(await check('mail')).toEqual({
      status: 'ok',
      reasons: [],
      configured: false,
      last24h: { sent: 0, failed: 0, pending: 0 },
    });
    await saveSmtp(
      db,
      {
        host: 'smtp.example.com',
        port: 587,
        security: 'starttls',
        username: '',
        fromAddress: 'cms@example.com',
      },
      {},
      Buffer.alloc(32, 3),
      actor,
    );
    const mail = (
      status: 'pending' | 'sent' | 'failed',
      createdAgo: number,
      kind = 'password_changed',
    ) => ({
      kind,
      recipient: 'someone@example.com',
      locale: 'en',
      status,
      createdAt: ago(createdAgo),
    });
    // A failed test mail was seen by the admin who sent it; an old failure is history.
    await db
      .insert(schema.notificationLog)
      .values([
        mail('sent', HOUR),
        mail('sent', 23 * HOUR),
        mail('pending', MIN),
        mail('failed', HOUR, 'test'),
        mail('failed', 25 * HOUR),
      ]);
    expect(await check('mail')).toEqual({
      status: 'ok',
      reasons: [],
      configured: true,
      last24h: { sent: 2, failed: 0, pending: 1 },
    });
    await db.insert(schema.notificationLog).values(mail('failed', 2 * HOUR));
    expect(await check('mail')).toMatchObject({
      status: 'warn',
      reasons: ['failed_mails'],
      last24h: { sent: 2, failed: 1, pending: 1 },
    });
  });

  it('follows the R2 mirror: backfill, pause, failures and stalls (docs/adr/0029)', async () => {
    const setting = (key: string, value: unknown) =>
      db
        .insert(schema.settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
    const target = { accountId: 'a'.repeat(32), jurisdiction: 'default', bucket: 'media' };
    const r2 = (testedAgo: number, revision = 'r1') =>
      setting('storage.r2', {
        ...target,
        publicBaseUrl: 'https://media.example.com',
        accessKeyId: 'x',
        secretAccessKey: 'x',
        revision,
        savedAt: ago(testedAgo).toISOString(),
        lastTest: { at: ago(testedAgo).toISOString(), revision: 'r1', status: 'passed', steps: [] },
      });
    const mirror = (enabledAgo: number, completed: boolean) =>
      setting('storage.mirror', {
        target,
        enabledAt: ago(enabledAgo).toISOString(),
        backfillCompletedAt: completed ? ago(MIN).toISOString() : null,
        retriedAt: null,
      });
    await updateInstanceConfig(db, (c) => ({ ...c, storage: { ...c.storage, mode: 'mirror' } }));
    await r2(8 * HOUR);
    await mirror(7 * HOUR, false);
    const [item] = await db
      .insert(schema.media)
      .values({
        kind: 'image',
        name: 'photo.png',
        mimeType: 'image/png',
        size: 10,
        sha256: 'f'.repeat(64),
        key: '2026/12/status.png',
        createdAt: ago(7 * HOUR),
      })
      .returning();
    const object = (driver: string, status: string) => ({
      mediaId: item!.id,
      variant: 'original',
      key: item!.key,
      driver,
      status,
      contentType: 'image/png',
      size: 10,
      sha256: item!.sha256,
      createdAt: ago(7 * HOUR),
    });
    await db.insert(schema.mediaObjects).values(object('local', 'synced'));
    const [twin] = await db.insert(schema.mediaObjects).values(object('r2', 'pending')).returning();

    // Waiting for 7 hours with nothing synced: stalled.
    expect(await check('storageSync')).toEqual({
      status: 'fail',
      reasons: ['backfilling', 'sync_stalled'],
      mode: 'mirror',
      paused: false,
      pending: 1,
      failed: 0,
      oldestPendingAt: ago(7 * HOUR).toISOString(),
      lastSyncedAt: null,
      backfill: { total: 1, synced: 0, completedAt: null },
      origin: 'local',
      verification: null,
    });
    // A test passed an hour ago restarts the count: late, not yet failing.
    await r2(HOUR);
    expect(await check('storageSync')).toMatchObject({
      status: 'warn',
      reasons: ['backfilling', 'sync_stalled'],
    });
    await r2(10 * MIN);
    expect(await check('storageSync')).toMatchObject({ status: 'ok', reasons: ['backfilling'] });

    // Changed settings without a test: paused, which is no stall.
    await r2(8 * HOUR, 'r2');
    expect(await check('storageSync')).toMatchObject({
      status: 'warn',
      reasons: ['backfilling', 'paused'],
      paused: true,
    });
    await r2(8 * HOUR);

    // Synced, backfill done: ok; a failure warns until it is retried.
    await db
      .update(schema.mediaObjects)
      .set({ status: 'synced', syncedAt: ago(2 * MIN) })
      .where(eq(schema.mediaObjects.id, twin!.id));
    await mirror(7 * HOUR, true);
    expect(await check('storageSync')).toMatchObject({
      status: 'ok',
      reasons: [],
      pending: 0,
      lastSyncedAt: ago(2 * MIN).toISOString(),
      backfill: { total: 1, synced: 1, completedAt: ago(MIN).toISOString() },
    });
    await db.insert(schema.mediaDeletions).values({
      driver: 'r2',
      key: '2026/12/old.png',
      status: 'failed',
      lastError: 'AccessDenied',
    });
    expect(await check('storageSync')).toMatchObject({
      status: 'warn',
      reasons: ['sync_failed'],
      failed: 1,
    });

    await db.delete(schema.mediaDeletions);

    // R2 as the media origin, and the latest finished full verification (docs/adr/0030):
    // files damaged on both sides warn until a later run finds none.
    await updateInstanceConfig(db, (c) => ({ ...c, storage: { ...c.storage, origin: 'r2' } }));
    const run = (finishedAgo: number, unrecoverable: number) =>
      db.insert(schema.mediaVerifications).values({
        status: 'done',
        checked: 1,
        createdAt: ago(finishedAgo + MIN),
        startedAt: ago(finishedAgo + MIN),
        finishedAt: ago(finishedAgo),
        updatedAt: ago(finishedAgo),
        result: {
          checked: 1,
          ok: 1 - unrecoverable,
          reuploaded: [],
          fetched: [],
          notSynced: { count: 0, keys: [] },
          unrecoverable: Array.from({ length: unrecoverable }, () => ({
            key: item!.key,
            mediaId: item!.id,
            local: 'missing' as const,
            r2: 'missing' as const,
          })),
          orphans: { count: 2, keys: ['old/a.png', 'old/b.png'] },
        },
      });
    await run(HOUR, 1);
    expect(await check('storageSync')).toMatchObject({
      status: 'warn',
      reasons: ['verify_unrecoverable'],
      origin: 'r2',
      verification: { at: ago(HOUR).toISOString(), status: 'done', unrecoverable: 1, orphans: 2 },
    });
    // A run that stopped early has no counts, and clears nothing.
    await db.insert(schema.mediaVerifications).values({
      status: 'failed',
      error: 'timeout',
      createdAt: ago(40 * MIN),
      finishedAt: ago(30 * MIN),
      updatedAt: ago(30 * MIN),
    });
    expect(await check('storageSync')).toMatchObject({
      status: 'warn',
      reasons: ['verify_unrecoverable'],
      verification: { status: 'failed', unrecoverable: null, orphans: null },
    });
    await run(10 * MIN, 0);
    expect(await check('storageSync')).toMatchObject({
      status: 'ok',
      reasons: [],
      verification: { at: ago(10 * MIN).toISOString(), unrecoverable: 0 },
    });

    await db.delete(schema.mediaVerifications);
    await db.delete(schema.media);
    await updateInstanceConfig(db, (c) => ({
      ...c,
      storage: { ...c.storage, mode: 'local', origin: 'local' },
    }));
  });

  it('follows the latest origin check of the frontend (docs/adr/0031)', async () => {
    const counts = {
      addresses: 9,
      local: 4,
      proxied: 1,
      r2: 0,
      other: 5,
      mismatch: 0,
      unreachable: 0,
      stale: 0,
      skipped: 0,
    };
    const finished = async (
      values: Partial<typeof schema.storageChecks.$inferInsert>,
      origin: 'local' | 'r2' = 'local',
      problems: Partial<typeof counts> = {},
    ) => {
      const [row] = await db
        .insert(schema.storageChecks)
        .values({
          status: 'done',
          source: 'admin',
          localBaseUrl: 'https://cms.example.com/uploads',
          checked: 9,
          result: {
            basis: {
              origin,
              localBaseUrl: 'https://cms.example.com/uploads',
              r2BaseUrl: null,
              allowPrivate: false,
            },
            pages: [
              {
                url: 'https://www.example.com/',
                finalUrl: 'https://www.example.com/',
                status: 200,
                error: null,
                truncated: false,
                addresses: 9,
              },
              {
                url: 'https://www.example.com/x',
                finalUrl: 'https://www.example.com/x',
                status: 404,
                error: 'http_404',
                truncated: false,
                addresses: 0,
              },
            ],
            addresses: [],
            counts: { ...counts, ...problems },
          },
          createdAt: ago(20 * MIN),
          startedAt: ago(20 * MIN),
          finishedAt: ago(10 * MIN),
          updatedAt: ago(10 * MIN),
          ...values,
        })
        .returning();
      return row!;
    };

    const clean = await finished({});
    expect(await check('originCheck')).toEqual({
      status: 'ok',
      reasons: [],
      running: false,
      latest: {
        id: clean.id,
        at: ago(10 * MIN).toISOString(),
        status: 'done',
        origin: 'local',
        pages: 2,
        pagesFailed: 1,
        error: null,
        counts,
      },
    });

    await finished({ finishedAt: ago(5 * MIN) }, 'local', { mismatch: 2, stale: 1 });
    expect(await check('originCheck')).toMatchObject({
      status: 'warn',
      reasons: ['mismatch', 'stale'],
      latest: { counts: { mismatch: 2, stale: 1 } },
    });

    // A queued check does not change the verdict, but shows.
    await db.insert(schema.storageChecks).values({
      source: 'api',
      localBaseUrl: 'https://cms.example.com/uploads',
    });
    expect(await check('originCheck')).toMatchObject({
      status: 'warn',
      running: true,
      latest: { status: 'done' },
    });
    await db.delete(schema.storageChecks).where(eq(schema.storageChecks.status, 'queued'));

    // A check that read no page failed.
    await db.insert(schema.storageChecks).values({
      status: 'failed',
      source: 'admin',
      localBaseUrl: 'https://cms.example.com/uploads',
      error: 'timeout',
      createdAt: ago(4 * MIN),
      finishedAt: ago(MIN),
      updatedAt: ago(MIN),
    });
    expect(await check('originCheck')).toMatchObject({
      status: 'warn',
      reasons: ['check_failed'],
      latest: { status: 'failed', error: 'timeout', origin: null, pages: 0, counts: null },
    });

    // Judged by another origin than the current one: no longer counts.
    await finished({ finishedAt: ago(30_000) }, 'r2', { unreachable: 3 });
    expect(await check('originCheck')).toMatchObject({
      status: 'ok',
      reasons: ['outdated'],
      latest: { origin: 'r2' },
    });

    await db.delete(schema.storageChecks);
  });
});
