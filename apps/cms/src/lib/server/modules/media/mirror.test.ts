// Mirroring media to R2 (docs/adr/0029): switching on and off, the hand-over, uploads, header
// rewrites, deletions, failures and retries, pausing, and the storage status. Against a real
// database with an R2 double; one suite runs the real driver, pg-boss and the S3 emulator.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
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
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { Jobs, MIRROR_RETRY_LIMIT } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import {
  createLocalDriver,
  StorageError,
  type ObjectHeaders,
  type StorageDriver,
} from '@bluepax/storage';
import { createTestBucket, s3TestServer, type TestBucket } from '@bluepax/storage/testing';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { exportInstanceConfig, initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import type { OutboundResult } from '../../security/outbound.ts';
import { MediaError } from './errors.ts';
import { deleteMedia, replaceMedia, uploadMedia, type MediaContext } from './library.ts';
import {
  disableMirror,
  enableMirror,
  mirrorFailures,
  mirrorRelay,
  mirrorState,
  mirrorStats,
  retryMirrorFailures,
  runMirrorJob,
  syncMirrorKey,
  type MirrorContext,
} from './mirror.ts';
import {
  r2Driver,
  removeR2Settings,
  saveR2Settings,
  testR2Connection,
  type R2Input,
} from './r2.ts';
import { saveStorageSettings } from './storage.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const limits = { image: 20, document: 50, video: 200 };
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const YEAR = 'public, max-age=31536000, immutable';
const MONTH = 'public, max-age=2592000, immutable';
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>';

/** An R2 double that keeps objects and their headers in memory; `fail` makes requests fail. */
function memoryR2() {
  const objects = new Map<string, { data: Uint8Array; headers: ObjectHeaders }>();
  const fail: { put?: StorageError; delete?: StorageError } = {};
  const driver: StorageDriver = {
    name: 'r2',
    async put(key, body, options) {
      if (fail.put) throw fail.put;
      const data =
        body instanceof Readable ? new Uint8Array(Buffer.concat(await body.toArray())) : body;
      const { contentType, cacheControl, contentDisposition, sha256 } = options;
      const headers: ObjectHeaders = { contentType };
      if (cacheControl) headers.cacheControl = cacheControl;
      if (contentDisposition) headers.contentDisposition = contentDisposition;
      if (sha256) headers.sha256 = sha256;
      objects.set(key, { data, headers });
      return { key, size: data.length, modifiedAt: new Date() };
    },
    async get(key) {
      const found = objects.get(key);
      return found ? new Response(Buffer.from(found.data)).body : null;
    },
    async stat(key) {
      const found = objects.get(key);
      return found
        ? { key, size: found.data.length, modifiedAt: new Date(), ...found.headers }
        : null;
    },
    async delete(key) {
      if (fail.delete) throw fail.delete;
      objects.delete(key);
    },
    async exists(key) {
      return objects.has(key);
    },
    async *list() {},
    publicUrl: (key) => `https://media.example.com/${key}`,
    async setHeaders(key, headers) {
      const found = objects.get(key);
      if (!found) throw new StorageError('missing', 'NoSuchKey', 404);
      found.headers = headers;
    },
  };
  return { driver, objects, fail };
}

/** The public domain of the double, with the noindex header the test wants. */
function publicFetch(objects: Map<string, { data: Uint8Array }>) {
  return async (url: string): Promise<OutboundResult> => {
    const found = objects.get(url.replace('https://media.example.com/', ''));
    return {
      ok: true,
      response: {
        status: found ? 200 : 404,
        headers: { 'x-robots-tag': 'noindex' },
        body: Buffer.from(found?.data ?? new Uint8Array()),
        truncated: false,
      },
    };
  };
}

function png(width: number, height: number, r: number) {
  return sharp({ create: { width, height, channels: 3, background: { r, g: 90, b: 200 } } })
    .png()
    .toBuffer();
}

describe.skipIf(!baseUrl)('R2 mirror', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let url: string;
  let root: string;
  let storage: StorageDriver;
  let media: MediaContext;
  let actor: { id: string; ip: string };
  let r2: ReturnType<typeof memoryR2>;
  let ctx: MirrorContext;
  const key = randomBytes(32);
  let color = 0;
  const input: R2Input = {
    accountId: ACCOUNT,
    jurisdiction: 'default',
    accessKeyId: 'AKID0123456789',
    secretAccessKey: 'the-first-secret',
    bucket: 'media',
    publicBaseUrl: 'https://media.example.com',
  };

  async function upload(name = 'photo.png'): Promise<string> {
    color += 3;
    const data = name.endsWith('.svg')
      ? Buffer.from(
          SVG.replace('<rect', `<rect fill="#${(color % 256).toString(16).padStart(2, '0')}0000"`),
        )
      : await png(32, 24, color % 256);
    return (await uploadMedia(media, { name, data }, null, limits, actor)).id;
  }

  /** Saves R2 settings and passes the connection test against the double. */
  async function connect(values: Partial<R2Input> = {}) {
    await saveR2Settings(db, { ...input, ...values }, actor, { key });
    const result = await testR2Connection(db, actor, {
      key,
      driver: r2.driver,
      fetchPublic: publicFetch(r2.objects),
    });
    expect(result?.status).toBe('passed');
  }

  /**
   * Runs a fresh hand-over (no waiting after an idle round) and returns the keys sent, once each,
   * as pg-boss keeps one waiting job per key.
   */
  async function relay(): Promise<string[]> {
    const sent = new Set<string>();
    await mirrorRelay(db, {
      send: async (_name, data) => {
        if ('key' in data) sent.add(data.key);
        return 'job';
      },
    })();
    return [...sent].sort();
  }

  /** Hands over and runs every job once, as the worker would. */
  async function sync(options: { final?: boolean } = {}) {
    const outcomes: Record<string, string> = {};
    for (const k of await relay()) {
      outcomes[k] = await syncMirrorKey(ctx, k, { final: options.final ?? false });
    }
    return outcomes;
  }

  async function twins() {
    return db
      .select()
      .from(schema.mediaObjects)
      .where(eq(schema.mediaObjects.driver, 'r2'))
      .orderBy(schema.mediaObjects.key);
  }

  async function localKeys(): Promise<string[]> {
    const rows = await db
      .select({ key: schema.mediaObjects.key })
      .from(schema.mediaObjects)
      .where(eq(schema.mediaObjects.driver, 'local'));
    return rows.map((r) => r.key).sort();
  }

  async function deletions() {
    return db.select().from(schema.mediaDeletions).orderBy(schema.mediaDeletions.key);
  }

  async function audits(action: string) {
    return (await listAudit(db, { limit: 200 })).filter((a) => a.action === action);
  }

  beforeAll(async () => {
    url = await freshTestDatabase(baseUrl!, 'mirror');
    pool = createPool(url, 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Site',
        contentLanguages: ['en'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: 'https://www.example.com',
      }),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'en',
        },
      },
    );
    actor = { id: adminId!, ip: '203.0.113.7' };
    root = await mkdtemp(join(tmpdir(), 'bluepax-mirror-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    media = { db, storage };
  });

  beforeEach(() => {
    r2 = memoryR2();
    ctx = { db, storage, r2: async () => r2.driver };
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('switches on only with tested settings, and then guards the bucket', async () => {
    await expect(enableMirror(db, actor)).rejects.toMatchObject({ code: 'mirror_untested' });
    await saveR2Settings(db, input, actor, { key });
    await expect(enableMirror(db, actor)).rejects.toMatchObject({ code: 'mirror_untested' });
    expect((await mirrorState(db)).enabled).toBe(false);

    await connect();
    await enableMirror(db, actor);
    await enableMirror(db, actor); // already on: nothing happens
    expect(await mirrorState(db)).toMatchObject({ enabled: true, paused: false, active: true });
    expect((await exportInstanceConfig(db)).storage.mode).toBe('mirror');
    expect(await audits('media.mirror_enable')).toHaveLength(1);

    // Neither removal nor another bucket while mirroring; keys and the domain may change.
    await expect(removeR2Settings(db, actor)).rejects.toMatchObject({ code: 'mirror_enabled' });
    for (const change of [
      { bucket: 'other' },
      { jurisdiction: 'eu' },
      { accountId: 'f'.repeat(32) },
    ]) {
      await expect(
        saveR2Settings(db, { ...input, ...change, secretAccessKey: '' }, actor, { key }),
      ).rejects.toBeInstanceOf(MediaError);
    }
    await saveR2Settings(
      db,
      { ...input, secretAccessKey: 'a-new-secret', publicBaseUrl: 'https://cdn.example.com' },
      actor,
      { key },
    );
    // Changed values are untested: mirroring pauses until they pass.
    expect(await mirrorState(db)).toMatchObject({ enabled: true, paused: true, active: false });
    await connect({ secretAccessKey: 'a-new-secret' });
    expect((await mirrorState(db)).active).toBe(true);

    await disableMirror(db, actor);
    expect(await mirrorState(db)).toMatchObject({ enabled: false, paused: false, active: false });
    expect((await exportInstanceConfig(db)).storage.mode).toBe('local');
    expect(await audits('media.mirror_disable')).toHaveLength(1);
    await enableMirror(db, actor);
  });

  it('uploads the files, then rewrites the headers when the cache lifetime changes', async () => {
    const photo = await upload();
    const icon = await upload('logo.svg');
    // Mirroring was enabled before these uploads: the backfill counts none of them.
    const outcomes = await sync();
    expect(Object.values(outcomes)).toEqual(['uploaded', 'uploaded']);
    const rows = await twins();
    expect(rows.map((r) => r.key)).toEqual(await localKeys());
    expect(rows.every((r) => r.status === 'synced' && r.cacheControl === YEAR)).toBe(true);
    const [photoKey, iconKey] = await Promise.all(
      [photo, icon].map(async (id) => {
        const [m] = await db.select().from(schema.media).where(eq(schema.media.id, id));
        return m!.key;
      }),
    );
    expect(r2.objects.get(photoKey!)!.headers).toEqual({
      contentType: 'image/png',
      cacheControl: YEAR,
      sha256: rows.find((r) => r.key === photoKey)!.sha256,
    });
    // SVG files are served as downloads from R2's domain.
    expect(r2.objects.get(iconKey!)!.headers).toMatchObject({
      contentType: 'image/svg+xml',
      contentDisposition: 'attachment',
    });
    // Nothing more to send.
    expect(await relay()).toEqual([]);

    await saveStorageSettings(db, { cacheDays: 30, uploadLimitsMb: limits }, actor);
    expect(Object.values(await sync())).toEqual(['relabelled', 'relabelled']);
    expect([...r2.objects.values()].map((o) => o.headers.cacheControl)).toEqual([MONTH, MONTH]);
    expect(r2.objects.get(iconKey!)!.headers.contentDisposition).toBe('attachment');
    expect((await twins()).every((r) => r.cacheControl === MONTH)).toBe(true);

    // An object deleted on R2 by hand is uploaded again instead of relabelled.
    await saveStorageSettings(db, { cacheDays: 365, uploadLimitsMb: limits }, actor);
    r2.objects.clear();
    // The fresh double has no objects: the first round finds them gone, the next uploads.
    expect(Object.values(await sync())).toEqual(['skipped', 'skipped']);
    expect(Object.values(await sync())).toEqual(['uploaded', 'uploaded']);
    expect(r2.objects.size).toBe(2);
  });

  it('deletes the objects of replaced and deleted media on R2', async () => {
    const id = await upload();
    await sync();
    const [before] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    const replacement = await png(40, 30, 7);
    await replaceMedia(media, id, { name: 'new.png', data: replacement }, limits, actor);
    // The trigger wrote the deletion in the replacement's transaction.
    expect((await deletions()).map((d) => [d.key, d.status])).toEqual([[before!.key, 'pending']]);
    const outcomes = await sync();
    expect(outcomes[before!.key]).toBe('deleted');
    expect(r2.objects.has(before!.key)).toBe(false);
    const [after] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    expect(outcomes[after!.key]).toBe('uploaded');

    await deleteMedia(media, id, actor);
    expect((await deletions()).map((d) => d.key)).toEqual([after!.key]);
    expect(await sync()).toEqual({ [after!.key]: 'deleted' });
    expect(r2.objects.has(after!.key)).toBe(false);
    expect(await deletions()).toEqual([]);

    // The same file uploaded again while its deletion waits: the upload wins.
    const again = () =>
      uploadMedia(media, { name: 'new.png', data: replacement }, null, limits, actor);
    const first = (await again()).id;
    expect(await sync()).toEqual({ [after!.key]: 'uploaded' });
    await deleteMedia(media, first, actor);
    const back = (await again()).id;
    const [row] = await db.select().from(schema.media).where(eq(schema.media.id, back));
    expect(row!.key).toBe(after!.key);
    expect((await deletions()).map((d) => d.key)).toEqual([after!.key]);
    expect(await sync()).toEqual({ [after!.key]: 'uploaded' });
    expect(r2.objects.has(after!.key)).toBe(true);
    expect(await deletions()).toEqual([]);
    await deleteMedia(media, back, actor);
    await sync();
  });

  it('keeps uploads working while R2 is down and records failures after the last retry', async () => {
    r2.fail.put = new StorageError('unreachable', 'network', null);
    const id = await upload();
    const [item] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    const sent = await relay();
    expect(sent).toEqual([item!.key]);
    await expect(syncMirrorKey(ctx, item!.key, { final: false })).rejects.toThrow('unreachable');
    let [twin] = (await twins()).filter((t) => t.key === item!.key);
    expect(twin).toMatchObject({ status: 'pending', attempts: 1, lastError: 'network' });
    // Handed over already: not sent again while its job retries.
    expect(await relay()).toEqual([]);
    await expect(
      runMirrorJob(ctx, { data: { key: item!.key }, retryCount: MIRROR_RETRY_LIMIT }),
    ).rejects.toThrow('unreachable');
    [twin] = (await twins()).filter((t) => t.key === item!.key);
    expect(twin).toMatchObject({ status: 'failed', attempts: 2, lastError: 'network' });

    // A local file that is gone fails at once and is left out of the daily retry.
    r2.fail.put = undefined;
    const lost = await upload();
    const [lostItem] = await db.select().from(schema.media).where(eq(schema.media.id, lost));
    await unlink(join(root, lostItem!.key));
    expect(await sync()).toEqual({ [lostItem!.key]: 'failed' });

    const state = await mirrorState(db);
    expect(await mirrorStats(db, state)).toMatchObject({ pending: 0, failed: 2 });
    expect((await mirrorFailures(db)).map((f) => [f.kind, f.mediaId, f.error])).toEqual([
      ['upload', lost, 'missing_local'],
      ['upload', id, 'network'],
    ]);

    expect(await retryMirrorFailures(db, { daily: true })).toEqual({ objects: 1, deletions: 0 });
    expect(await sync()).toEqual({ [item!.key]: 'uploaded' });
    expect(await retryMirrorFailures(db, { actor })).toEqual({ objects: 1, deletions: 0 });
    expect(await audits('media.mirror_retry')).toHaveLength(1);
    expect(await sync()).toEqual({ [lostItem!.key]: 'failed' });
    expect((await mirrorState(db)).retriedAt).not.toBeNull();
    // A failed twin that goes away leaves a deletion too (the upload may have half happened).
    await deleteMedia(media, lost, actor);
    expect(await sync()).toEqual({ [lostItem!.key]: 'deleted' });

    // A deletion that keeps failing is recorded too, and retried by hand.
    r2.fail.delete = new StorageError('denied', 'AccessDenied', 403);
    await deleteMedia(media, id, actor);
    await expect(sync({ final: true })).rejects.toThrow('denied');
    expect((await deletions()).map((d) => [d.key, d.status, d.lastError])).toEqual([
      [item!.key, 'failed', 'AccessDenied'],
    ]);
    expect((await mirrorFailures(db)).map((f) => [f.kind, f.key])).toEqual([['delete', item!.key]]);
    r2.fail.delete = undefined;
    expect((await retryMirrorFailures(db)).deletions).toBe(1);
    await sync();
    expect(await deletions()).toEqual([]);
  });

  it('pauses while the settings are untested and copies the backfill when it runs', async () => {
    await saveR2Settings(db, { ...input, secretAccessKey: 'yet-another-secret' }, actor, { key });
    const id = await upload();
    const [item] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    // Paused: nothing is handed over, and a job that runs anyway gives its key back.
    expect(await relay()).toEqual([]);
    expect(await syncMirrorKey(ctx, item!.key, { final: false })).toBe('paused');
    expect(r2.objects.size).toBe(0);
    await connect({ secretAccessKey: 'yet-another-secret' });
    expect(await sync()).toEqual({ [item!.key]: 'uploaded' });

    // Switching off keeps what is there; enabling with another bucket starts over.
    await disableMirror(db, actor);
    const later = await upload();
    expect(await relay()).toEqual([]);
    await saveR2Settings(db, { ...input, bucket: 'media-2', secretAccessKey: '' }, actor, { key });
    await connect({ bucket: 'media-2', secretAccessKey: '' });
    await enableMirror(db, actor);
    expect(await twins()).toEqual([]);
    expect(await deletions()).toEqual([]);
    const state = await mirrorState(db);
    expect(state.backfillCompletedAt).toBeNull();
    const local = await localKeys();
    expect((await mirrorStats(db, state)).backfill).toEqual({
      total: local.length,
      synced: 0,
      completedAt: null,
    });
    // Every local object, older ones and the one uploaded while off.
    await sync();
    expect((await twins()).map((t) => t.key)).toEqual(local);
    expect([...r2.objects.keys()].sort()).toEqual(local);
    await relay(); // records the end of the backfill
    const done = await mirrorState(db);
    expect(done.backfillCompletedAt).not.toBeNull();
    expect((await mirrorStats(db, done)).backfill).toMatchObject({
      total: local.length,
      synced: local.length,
    });
    expect(local).toContain(
      (await db.select().from(schema.media).where(eq(schema.media.id, later)))[0]!.key,
    );
    const enable = await audits('media.mirror_enable');
    expect(enable[0]!.details).toEqual({ bucket: 'media-2', startedOver: true });
  });

  // The real driver against the S3 emulator, with jobs run by pg-boss.
  const s3 = s3TestServer();

  describe.skipIf(!s3)('on the S3 emulator', () => {
    let bucket: TestBucket;
    let jobs: Jobs;

    beforeAll(async () => {
      bucket = await createTestBucket(s3!, 'mirror');
      jobs = new Jobs({ connectionString: url, worker: true, name: 'test', log: () => {} });
      await jobs.start();
    });

    afterAll(async () => {
      await jobs?.stop();
      await bucket?.remove();
    });

    it('streams large files, checks them and serves the headers from the bucket', async () => {
      const endpoint = s3!.endpoint;
      await disableMirror(db, actor);
      await saveR2Settings(
        db,
        {
          accountId: ACCOUNT,
          jurisdiction: 'default',
          accessKeyId: s3!.accessKeyId,
          secretAccessKey: s3!.secretAccessKey,
          bucket: bucket.name,
          publicBaseUrl: bucket.publicBaseUrl,
        },
        actor,
        { key, endpoint },
      );
      expect((await testR2Connection(db, actor, { key, endpoint }))?.status).toBe('warning');
      await enableMirror(db, actor);
      const photo = await upload();
      const icon = await upload('logo.svg');
      const real: MirrorContext = {
        db,
        storage,
        r2: () => r2Driver(db, { key, endpoint }),
        // Every file takes the streaming path here.
        streamAbove: 0,
      };
      await jobs.work('mirror', (job) => runMirrorJob(real, job), { concurrency: 4 });
      const hand = mirrorRelay(db, jobs);
      const local = await localKeys();
      await expect
        .poll(
          async () => {
            await hand();
            return (await twins()).filter((t) => t.status === 'synced').length;
          },
          { timeout: 30_000, interval: 500 },
        )
        .toBe(local.length);

      for (const id of [photo, icon]) {
        const [item] = await db.select().from(schema.media).where(eq(schema.media.id, id));
        const response = await fetch(`${bucket.publicBaseUrl}/${item!.key}`);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe(YEAR);
        const body = new Uint8Array(await response.arrayBuffer());
        expect(createHash('sha256').update(body).digest('hex')).toBe(item!.sha256);
        expect(response.headers.get('content-disposition')).toBe(
          item!.mimeType === 'image/svg+xml' ? 'attachment' : null,
        );
      }

      // A deletion reaches the bucket through the queue as well.
      const [gone] = await db.select().from(schema.media).where(eq(schema.media.id, photo));
      await deleteMedia(media, photo, actor);
      await expect
        .poll(
          async () => {
            await hand();
            return (await fetch(`${bucket.publicBaseUrl}/${gone!.key}`)).status;
          },
          { timeout: 30_000, interval: 500 },
        )
        .toBe(404);
      expect(
        await db
          .select()
          .from(schema.mediaDeletions)
          .where(and(eq(schema.mediaDeletions.key, gone!.key))),
      ).toEqual([]);
    });
  });
});
