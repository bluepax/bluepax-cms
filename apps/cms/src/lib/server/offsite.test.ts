// The off-site backup's settings, connection test and switches (docs/adr/0032), against a real
// database; the connection test also against the S3 emulator standing in for a private R2 bucket.
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { offsiteKey, offsiteKeyId, type Jobs } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import { createTestBucket, s3TestServer, type TestBucket } from '@bluepax/storage/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listAudit } from './audit.ts';
import { exportInstanceConfig, initializeInstance, updateInstanceConfig } from './instance.ts';
import { migrationSetNames, registry } from './modules.ts';
import { removeR2Settings, saveR2Settings } from './modules/media/r2.ts';
import {
  disableOffsite,
  enableOffsite,
  OFFSITE_SETTINGS_KEY,
  offsiteDriver,
  offsiteReadiness,
  offsiteState,
  offsiteSyncAllowed,
  readOffsiteSettings,
  removeOffsiteSettings,
  saveOffsiteSettings,
  startOffsiteSync,
  testOffsiteConnection,
  type OffsiteInput,
} from './offsite.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const s3 = s3TestServer();
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));
const ACCOUNT = '0123456789abcdef0123456789abcdef';

describe.skipIf(!baseUrl)('off-site backup settings', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string };
  const key = randomBytes(32);
  const sends: unknown[][] = [];
  let sendResult: string | null = 'job-1';
  const jobs = {
    send: vi.fn(async (...args: unknown[]) => {
      sends.push(args);
      return sendResult;
    }),
  } as unknown as Pick<Jobs, 'send'>;
  const input: OffsiteInput = {
    accountId: ACCOUNT.toUpperCase(),
    jurisdiction: 'default',
    accessKeyId: 'AKIDOFFSITE01',
    secretAccessKey: 'the-offsite-secret',
    bucket: 'bluepax-backups',
  };

  async function row() {
    const [r] = await db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
    return r?.value as Record<string, unknown> | undefined;
  }

  async function audits(action: string) {
    return (await listAudit(db, { limit: 200 })).filter((a) => a.action === action);
  }

  /** Marks the current values as tested (or not), as a connection test would. */
  async function markTested(status: 'passed' | 'failed' = 'passed') {
    const value = (await row())!;
    await db
      .update(schema.settings)
      .set({
        value: {
          ...value,
          lastTest: { at: new Date().toISOString(), revision: value.revision, status, steps: [] },
        },
      })
      .where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'offsite_settings'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Site',
        contentLanguages: ['en'],
        primaryLanguage: 'en',
        adminLocale: 'zh',
        frontendBaseUrl: 'https://www.example.com',
      }),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'zh',
        },
      },
    );
    actor = { id: adminId!, ip: '203.0.113.7' };
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    sends.length = 0;
    sendResult = 'job-1';
    await db.delete(schema.settings).where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
    await db.delete(schema.settings).where(eq(schema.settings.key, 'storage.r2'));
    await db.delete(schema.backupRuns);
  });

  it('checks every field, needs a Secret the first time and never stores the keys in clear', async () => {
    expect(await readOffsiteSettings(db, key)).toBeNull();
    await expect(
      saveOffsiteSettings(db, { ...input, secretAccessKey: ' ' }, actor, { key }),
    ).rejects.toMatchObject({ fields: ['secretAccessKey'] });
    await expect(
      saveOffsiteSettings(
        db,
        {
          accountId: 'x',
          jurisdiction: 'mars',
          accessKeyId: 'a b',
          secretAccessKey: 's',
          bucket: 'A',
        },
        actor,
        { key },
      ),
    ).rejects.toMatchObject({
      fields: expect.arrayContaining(['accountId', 'jurisdiction', 'accessKeyId', 'bucket']),
    });

    const view = await saveOffsiteSettings(db, input, actor, { key });
    expect(view).toMatchObject({
      accountId: ACCOUNT,
      jurisdiction: 'default',
      accessKeyId: 'AKIDOFFSITE01',
      bucket: 'bluepax-backups',
      tested: false,
      enabled: false,
      enabledAt: null,
    });
    expect(view).not.toHaveProperty('secretAccessKey');
    const stored = JSON.stringify(await row());
    expect(stored).not.toContain('AKIDOFFSITE01');
    expect(stored).not.toContain('the-offsite-secret');
    // Not part of the instance configuration or its export.
    expect(JSON.stringify(await exportInstanceConfig(db))).not.toContain('bluepax-backups');

    // The same values again: nothing written, nothing audited.
    await saveOffsiteSettings(db, { ...input, secretAccessKey: '' }, actor, { key });
    expect((await readOffsiteSettings(db, key))?.revision).toBe(view.revision);
    const [update] = await audits('site.offsite_update');
    expect(update?.details).toMatchObject({
      bucket: { from: null, to: 'bluepax-backups' },
      accessKeyId: 'changed',
      secretAccessKey: 'changed',
    });
    expect(await audits('site.offsite_update')).toHaveLength(1);

    // A new Secret is a new revision.
    const changed = await saveOffsiteSettings(
      db,
      { ...input, secretAccessKey: 'another-secret' },
      actor,
      { key },
    );
    expect(changed.revision).not.toBe(view.revision);
  });

  it('refuses the media bucket, and the media settings refuse this one', async () => {
    await saveR2Settings(
      db,
      {
        accountId: ACCOUNT,
        jurisdiction: 'default',
        accessKeyId: 'AKIDMEDIA',
        secretAccessKey: 'media-secret',
        bucket: 'media',
        publicBaseUrl: 'https://media.example.com',
      },
      actor,
      { key },
    );
    await expect(
      saveOffsiteSettings(db, { ...input, bucket: 'media' }, actor, { key }),
    ).rejects.toMatchObject({ reason: 'offsite_same_bucket' });
    // Another account or jurisdiction is another bucket.
    await saveOffsiteSettings(db, { ...input, bucket: 'media', jurisdiction: 'eu' }, actor, {
      key,
    });
    await saveOffsiteSettings(db, input, actor, { key });
    await expect(
      saveR2Settings(
        db,
        {
          accountId: ACCOUNT,
          jurisdiction: 'default',
          accessKeyId: 'AKIDMEDIA',
          secretAccessKey: '',
          bucket: 'bluepax-backups',
          publicBaseUrl: 'https://media.example.com',
        },
        actor,
        { key },
      ),
    ).rejects.toMatchObject({ code: 'r2_offsite_bucket' });
    await removeR2Settings(db, actor);
  });

  it('switches on only when tested, pauses on changed values and keeps the settings while on', async () => {
    await saveOffsiteSettings(db, input, actor, { key });
    await expect(enableOffsite(db, jobs, actor)).rejects.toMatchObject({
      reason: 'offsite_untested',
    });
    await markTested('failed');
    await expect(enableOffsite(db, jobs, actor)).rejects.toMatchObject({
      reason: 'offsite_untested',
    });
    await markTested();
    await enableOffsite(db, jobs, actor);
    expect(sends).toEqual([['offsite', {}, { singletonKey: 'sync' }]]);
    expect(await offsiteReadiness(db)).toMatchObject({ enabled: true, tested: true });
    expect(await offsiteSyncAllowed(db)).toBe(true);
    // Switching on twice does nothing more.
    await enableOffsite(db, jobs, actor);
    expect(sends).toHaveLength(1);
    expect(await audits('site.offsite_enable')).toHaveLength(1);

    // A changed bucket is allowed while on, but pauses the sync until it passes a test.
    await saveOffsiteSettings(
      db,
      { ...input, bucket: 'other-backups', secretAccessKey: '' },
      actor,
      {
        key,
      },
    );
    expect(await readOffsiteSettings(db, key)).toMatchObject({
      bucket: 'other-backups',
      enabled: true,
      tested: false,
    });
    expect(await offsiteSyncAllowed(db)).toBe(false);
    await expect(startOffsiteSync(db, jobs, actor)).rejects.toMatchObject({
      reason: 'offsite_untested',
    });

    await expect(removeOffsiteSettings(db, actor)).rejects.toMatchObject({
      reason: 'offsite_enabled',
    });
    await disableOffsite(db, actor);
    expect(await readOffsiteSettings(db, key)).toMatchObject({ enabled: false, enabledAt: null });
    expect(await audits('site.offsite_disable')).toHaveLength(1);
    await removeOffsiteSettings(db, actor);
    expect(await row()).toBeUndefined();
    expect(await audits('site.offsite_remove')).toHaveLength(1);
  });

  it('syncs on request only when on, tested and with daily backups switched on', async () => {
    await expect(startOffsiteSync(db, jobs, actor)).rejects.toMatchObject({
      reason: 'offsite_off',
    });
    await saveOffsiteSettings(db, input, actor, { key });
    await markTested();
    await enableOffsite(db, jobs, actor);
    sends.length = 0;
    await startOffsiteSync(db, jobs, actor);
    expect(sends).toEqual([['offsite', {}, { singletonKey: 'sync' }]]);
    expect(await audits('site.offsite_sync')).toHaveLength(1);
    sendResult = null;
    await expect(startOffsiteSync(db, jobs, actor)).rejects.toMatchObject({
      reason: 'offsite_pending',
    });
    sendResult = 'job-2';

    await updateInstanceConfig(db, (c) => ({ ...c, backups: { ...c.backups, enabled: false } }));
    try {
      expect(await offsiteSyncAllowed(db)).toBe(false);
      await expect(startOffsiteSync(db, jobs, actor)).rejects.toMatchObject({
        reason: 'offsite_off',
      });
    } finally {
      await updateInstanceConfig(db, (c) => ({ ...c, backups: { ...c.backups, enabled: true } }));
    }
    await disableOffsite(db, actor);
  });

  it('shows the key fingerprint, the media account and the copies of the latest sync', async () => {
    const empty = await offsiteState(db, key);
    expect(empty).toEqual({
      settings: null,
      keyId: offsiteKeyId(offsiteKey(key)),
      mediaAccount: null,
      remote: [],
      syncedAt: null,
      syncedBucket: null,
    });
    await saveR2Settings(
      db,
      {
        accountId: ACCOUNT,
        jurisdiction: 'eu',
        accessKeyId: 'AKIDMEDIA',
        secretAccessKey: 'media-secret',
        bucket: 'media',
        publicBaseUrl: 'https://media.example.com',
      },
      actor,
      { key },
    );
    const remote = [
      { name: 'daily-20261213-030000Z.dump', bytes: 144, takenAt: '2026-12-13T03:00:00.000Z' },
    ];
    await db.insert(schema.backupRuns).values([
      {
        kind: 'offsite',
        status: 'succeeded',
        details: { bucket: 'bluepax-backups', keyId: 'k', uploaded: [], removeFailed: [], remote },
        startedAt: new Date('2026-12-13T03:00:10Z'),
        finishedAt: new Date('2026-12-13T03:00:12Z'),
      },
      {
        kind: 'offsite',
        status: 'failed',
        error: 'later failure',
        startedAt: new Date('2026-12-13T04:00:00Z'),
        finishedAt: new Date('2026-12-13T04:00:01Z'),
      },
    ]);
    expect(await offsiteState(db, key)).toMatchObject({
      mediaAccount: { accountId: ACCOUNT, jurisdiction: 'eu' },
      remote,
      syncedAt: '2026-12-13T03:00:12.000Z',
      syncedBucket: 'bluepax-backups',
    });
    await removeR2Settings(db, actor);
  });

  describe.skipIf(!s3)('connection test against the emulator', () => {
    let bucket: TestBucket;

    beforeAll(async () => {
      bucket = await createTestBucket(s3!, 'offsite-conn', { private: true });
    });

    afterAll(async () => {
      await bucket?.remove();
    });

    const emulator = () => ({
      ...input,
      accountId: ACCOUNT,
      accessKeyId: s3!.accessKeyId,
      secretAccessKey: s3!.secretAccessKey,
      bucket: bucket.name,
    });

    it('writes, reads, lists and deletes a test file, and resumes a paused sync when it passes', async () => {
      await saveOffsiteSettings(db, emulator(), actor, { key, endpoint: s3!.endpoint });
      const result = await testOffsiteConnection(db, jobs, actor, { key, endpoint: s3!.endpoint });
      expect(result).toMatchObject({
        status: 'passed',
        steps: [
          { step: 'write', status: 'ok' },
          { step: 'read', status: 'ok' },
          { step: 'list', status: 'ok' },
          { step: 'delete', status: 'ok' },
        ],
      });
      // Not switched on: no sync.
      expect(sends).toEqual([]);
      const target = await offsiteDriver(db, { key, endpoint: s3!.endpoint });
      const left = [];
      for await (const object of target!.driver.list()) left.push(object.key);
      expect(left).toEqual([]);
      expect((await audits('site.offsite_test'))[0]?.details).toMatchObject({ status: 'passed' });

      await enableOffsite(db, jobs, actor);
      // Changed values (a new revision) pause the sync; the passing test of them resumes it.
      await db
        .update(schema.settings)
        .set({
          value: { ...(await row()), revision: 'a-new-revision' },
        })
        .where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
      expect(await offsiteSyncAllowed(db)).toBe(false);
      sends.length = 0;
      await testOffsiteConnection(db, jobs, actor, { key, endpoint: s3!.endpoint });
      expect(await offsiteSyncAllowed(db)).toBe(true);
      expect(sends).toEqual([['offsite', {}, { singletonKey: 'sync' }]]);
      await disableOffsite(db, actor);
    });

    it('fails with wrong credentials and skips the other steps', async () => {
      await saveOffsiteSettings(db, { ...emulator(), secretAccessKey: 'not-the-secret' }, actor, {
        key,
        endpoint: s3!.endpoint,
      });
      const result = await testOffsiteConnection(db, jobs, actor, { key, endpoint: s3!.endpoint });
      expect(result).toMatchObject({
        status: 'failed',
        steps: [
          { step: 'write', status: 'failed', code: 'SignatureDoesNotMatch' },
          { step: 'read', status: 'skipped' },
          { step: 'list', status: 'skipped' },
          { step: 'delete', status: 'skipped' },
        ],
      });
      expect((await readOffsiteSettings(db, key))?.tested).toBe(false);
      await expect(enableOffsite(db, jobs, actor)).rejects.toMatchObject({
        reason: 'offsite_untested',
      });
    });
  });
});
