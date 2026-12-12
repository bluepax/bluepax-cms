import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
  type Pool,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { createR2Driver, type StorageDriver } from '@bluepax/storage';
import { createTestBucket, s3TestServer, type TestBucket } from '@bluepax/storage/testing';
import { desc } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupFileName } from './files.ts';
import { runOffsiteSync, type OffsiteServices } from './offsite.ts';
import {
  decryptBackupToFile,
  encryptedSize,
  listOffsiteObjects,
  offsiteKey,
  offsiteKeyId,
} from './offsite-files.ts';

// Integration test: needs a PostgreSQL server (TEST_DATABASE_URL) and the S3 emulator
// (TEST_S3_ENDPOINT) standing in for the off-site R2 bucket.
const baseUrl = process.env.TEST_DATABASE_URL;
const server = s3TestServer();
const root = fileURLToPath(new URL('../../../db/migrations', import.meta.url));
const DAY = 86_400_000;
const KEY = offsiteKey(randomBytes(32));

describe.skipIf(!baseUrl || !server)('runOffsiteSync', { timeout: 60_000 }, () => {
  let pool: Pool;
  let db: Database;
  let bucket: TestBucket;
  let driver: StorageDriver;
  let dir: string;
  let now: Date;
  const log = vi.fn();
  const services = (extra: Partial<OffsiteServices> = {}): OffsiteServices => ({
    db,
    dir,
    driver,
    bucket: bucket.name,
    key: KEY,
    policy: async () => ({ keepDaily: 3, keepWeekly: 1, timeZone: 'UTC' }),
    log,
    now: () => now,
    ...extra,
  });
  const runs = () => db.select().from(schema.backupRuns).orderBy(desc(schema.backupRuns.startedAt));
  const remoteNames = async () => (await listOffsiteObjects(driver)).map((o) => o.name);
  /** A daily backup taken `days` days before now, with `size` random bytes. */
  async function daily(days: number, size = 2_000): Promise<string> {
    const name = backupFileName('daily', new Date(now.getTime() - days * DAY));
    await writeFile(join(dir, name), randomBytes(size));
    return name;
  }

  beforeAll(async () => {
    const url = await freshTestDatabase(baseUrl!, 'jobs_offsite');
    pool = createPool(url, 2);
    await runMigrations(pool, migrationSets(root, []));
    db = createDatabase(pool);
    bucket = await createTestBucket(server!, 'offsite', { private: true });
    driver = createR2Driver(bucket.driverOptions);
  });

  afterAll(async () => {
    await bucket?.remove();
    await pool?.end();
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bluepax-offsite-'));
    // A Sunday.
    now = new Date('2026-12-13T03:00:00Z');
    log.mockClear();
    await db.delete(schema.backupRuns);
    for await (const object of driver.list()) await driver.delete(object.key);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('encrypts and copies the kept daily backups, newest first, and records the run', async () => {
    const names = [await daily(0), await daily(1), await daily(2), await daily(7)];
    // Dropped by the retention rules (3 days and 1 Sunday): not copied.
    await daily(3);
    await writeFile(join(dir, 'manual-20261212-100000Z.dump'), 'manual');
    await writeFile(join(dir, 'pre-migrate-20261212-090000Z.dump'), 'pre-migrate');

    const details = await runOffsiteSync(services(), { jobId: 'job-1', attempt: 0 });
    expect(details.uploaded).toEqual(names);
    expect(details.keyId).toBe(offsiteKeyId(KEY));
    expect(details.remote.map((c) => c.name)).toEqual(names);
    expect(details.remote[0]).toEqual({
      name: names[0],
      bytes: encryptedSize(2_000),
      takenAt: '2026-12-13T03:00:00.000Z',
    });
    expect(await remoteNames()).toEqual(names);

    // The copy decrypts to the backup.
    const restored = join(dir, 'restored.dump');
    await decryptBackupToFile(
      Readable.fromWeb((await driver.get(`${names[1]}.enc`))!),
      KEY,
      restored,
    );
    expect((await readFile(restored)).equals(await readFile(join(dir, names[1]!)))).toBe(true);

    const [run] = await runs();
    expect(run).toMatchObject({
      kind: 'offsite',
      status: 'succeeded',
      file: names[0],
      bytes: 4 * encryptedSize(2_000),
      jobId: 'job-1',
      removed: [],
      error: null,
    });
    expect(run?.details).toMatchObject({ bucket: bucket.name, uploaded: names });
  });

  it('copies only what is missing or of the wrong size', async () => {
    const [today, yesterday] = [await daily(0), await daily(1)];
    await runOffsiteSync(services());
    // A broken copy of yesterday's backup.
    await driver.put(`${yesterday}.enc`, new Uint8Array([1, 2, 3]), {
      contentType: 'application/octet-stream',
    });
    const details = await runOffsiteSync(services());
    expect(details.uploaded).toEqual([yesterday]);
    expect(details.remote.map((c) => [c.name, c.bytes])).toEqual([
      [today, encryptedSize(2_000)],
      [yesterday, encryptedSize(2_000)],
    ]);
    expect((await runOffsiteSync(services())).uploaded).toEqual([]);
  });

  it('removes copies the retention rules no longer keep and leaves other objects alone', async () => {
    const kept = [await daily(0), await daily(1), await daily(2), await daily(7)];
    await runOffsiteSync(services());
    // Older copies only in the bucket: the local files went with the local retention rules.
    const dropped = [14, 4, 3].map((days) =>
      backupFileName('daily', new Date(now.getTime() - days * DAY)),
    );
    for (const name of dropped) {
      await driver.put(`${name}.enc`, new Uint8Array(10), { contentType: 'x/y' });
    }
    await driver.put('manual-20261201-100000Z.dump.enc', new Uint8Array(10), {
      contentType: 'x/y',
    });
    await driver.put('_bluepax/connection-test/x.txt', new Uint8Array(1), { contentType: 'x/y' });

    now = new Date(now.getTime() + 60_000);
    const details = await runOffsiteSync(services());
    expect(details.uploaded).toEqual([]);
    expect(details.remote.map((c) => c.name)).toEqual(kept);
    const [run] = await runs();
    expect([...(run?.removed ?? [])].sort()).toEqual(dropped);
    const left = [];
    for await (const object of driver.list()) left.push(object.key);
    expect(left).toContain('manual-20261201-100000Z.dump.enc');
    expect(left).toContain('_bluepax/connection-test/x.txt');
  });

  it('records a failed removal and keeps going', async () => {
    await daily(0);
    // The rules count the days that have a backup: with one day kept, the older copy goes.
    const policy = async () => ({ keepDaily: 1, keepWeekly: 0, timeZone: 'UTC' });
    const old = backupFileName('daily', new Date(now.getTime() - 30 * DAY));
    await driver.put(`${old}.enc`, new Uint8Array(10), { contentType: 'x/y' });
    const locked: StorageDriver = {
      ...driver,
      list: (prefix) => driver.list(prefix),
      delete: () => Promise.reject(new Error('AccessDenied: the bucket lock keeps it')),
    };
    const details = await runOffsiteSync(services({ driver: locked, policy }));
    expect(details.removeFailed).toEqual([old]);
    expect(details.remote.map((c) => c.name)).toContain(old);
    expect((await runs())[0]?.status).toBe('succeeded');
    expect(log).toHaveBeenCalledWith('warn', 'could not remove an off-site backup', {
      file: old,
      error: 'AccessDenied: the bucket lock keeps it',
    });
  });

  it('fails the run on a failed upload, keeping what was copied', async () => {
    const [today, yesterday] = [await daily(0), await daily(1)];
    let puts = 0;
    const flaky: StorageDriver = {
      ...driver,
      list: (prefix) => driver.list(prefix),
      put: (key, body, options) => {
        puts++;
        if (puts === 2) return Promise.reject(new Error('r2: PUT failed with 500'));
        return driver.put(key, body, options);
      },
    };
    await expect(runOffsiteSync(services({ driver: flaky }), { jobId: 'job-2' })).rejects.toThrow(
      'PUT failed with 500',
    );
    const [failed] = await runs();
    expect(failed).toMatchObject({ status: 'failed', error: 'r2: PUT failed with 500' });
    expect(failed?.details).toMatchObject({ uploaded: [today] });

    // The retry copies the rest and marks nothing as interrupted (the failure was recorded).
    now = new Date(now.getTime() + 5 * 60_000);
    const details = await runOffsiteSync(services(), { jobId: 'job-2', attempt: 1 });
    expect(details.uploaded).toEqual([yesterday]);
    expect((await runs()).map((r) => r.status)).toEqual(['succeeded', 'failed']);
  });

  it('skips a backup removed while the sync runs', async () => {
    const [today, yesterday] = [await daily(0), await daily(1)];
    const racing: StorageDriver = {
      ...driver,
      list: (prefix) => driver.list(prefix),
      put: async (key, body, options) => {
        // The newest goes up; meanwhile yesterday's backup disappears.
        if (key === `${today}.enc`) await unlink(join(dir, yesterday));
        return driver.put(key, body, options);
      },
    };
    const details = await runOffsiteSync(services({ driver: racing }));
    expect(details.uploaded).toEqual([today]);
    expect(await remoteNames()).toEqual([today]);
  });

  it('stops when the job is aborted', async () => {
    await daily(0);
    const controller = new AbortController();
    controller.abort();
    await expect(runOffsiteSync(services(), { signal: controller.signal })).rejects.toThrow(
      'stopped',
    );
    expect((await runs())[0]?.status).toBe('failed');
    expect(await remoteNames()).toEqual([]);
  });
});
