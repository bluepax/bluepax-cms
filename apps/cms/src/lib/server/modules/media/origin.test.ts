// The media distribution origin and full verification (docs/adr/0030): switching between the CMS
// and R2, per-file URLs in the Delivery API, `/site`, the webhook and the audit; verifying local
// storage against R2 and repairing both sides. Against a real database with an R2 double; one
// suite runs the real driver, pg-boss and the S3 emulator.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { Jobs } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import {
  createLocalDriver,
  StorageError,
  type ObjectHeaders,
  type StorageDriver,
} from '@bluepax/storage';
import { createTestBucket, s3TestServer, type TestBucket } from '@bluepax/storage/testing';
import { and, desc, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliveryContext } from '../../delivery/context.ts';
import { getSite } from '../../delivery/site.ts';
import { exportInstanceConfig, initializeInstance } from '../../instance.ts';
import { saveWebhookSettings, rotateWebhookSecret } from '../api/webhooks.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import type { OutboundResult } from '../../security/outbound.ts';
import { getMediaViews, uploadMedia, type MediaContext } from './library.ts';
import {
  disableMirror,
  enableMirror,
  mirrorRelay,
  mirrorState,
  runMirrorJob,
  syncMirrorKey,
  type MirrorContext,
} from './mirror.ts';
import { mediaDistribution, originView, setMediaOrigin } from './origin.ts';
import { processMedia } from './processing.ts';
import { r2Driver, saveR2Settings, testR2Connection, type R2Input } from './r2.ts';
import {
  requestVerification,
  runVerification,
  verifications,
  VERIFY_STALE_MS,
  type VerifyContext,
} from './verification.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const limits = { image: 20, document: 50, video: 200 };
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const CMS = 'https://cms.example.com';
const R2_BASE = 'https://media.example.com';
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>';

/** An R2 double that keeps objects and their headers in memory, and lists them. */
function memoryR2() {
  const objects = new Map<string, { data: Uint8Array; headers: ObjectHeaders }>();
  const driver: StorageDriver = {
    name: 'r2',
    async put(key, body, options) {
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
      objects.delete(key);
    },
    async exists(key) {
      return objects.has(key);
    },
    async *list(prefix = '') {
      for (const key of [...objects.keys()].sort()) {
        if (key.startsWith(prefix)) {
          yield { key, size: objects.get(key)!.data.length, modifiedAt: new Date() };
        }
      }
    },
    publicUrl: (key) => `${R2_BASE}/${key}`,
    async setHeaders(key, headers) {
      const found = objects.get(key);
      if (!found) throw new StorageError('missing', 'NoSuchKey', 404);
      found.headers = headers;
    },
  };
  return { driver, objects };
}

function publicFetch(objects: Map<string, { data: Uint8Array }>) {
  return async (url: string): Promise<OutboundResult> => {
    const found = objects.get(url.replace(`${R2_BASE}/`, ''));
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

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

describe.skipIf(!baseUrl)('media origin and full verification', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let url: string;
  let root: string;
  let storage: StorageDriver;
  let media: MediaContext;
  let actor: { id: string; ip: string };
  let r2: ReturnType<typeof memoryR2>;
  let mirror: MirrorContext;
  let verify: VerifyContext;
  const key = randomBytes(32);
  let color = 0;
  const input: R2Input = {
    accountId: ACCOUNT,
    jurisdiction: 'default',
    accessKeyId: 'AKID0123456789',
    secretAccessKey: 'the-first-secret',
    bucket: 'media',
    publicBaseUrl: R2_BASE,
  };
  const sent: { runId: string }[] = [];
  const jobs = {
    send: async (_name: string, data: unknown) => {
      sent.push(data as { runId: string });
      return 'job';
    },
  };

  async function upload(name = 'photo.png'): Promise<string> {
    color += 3;
    const data = name.endsWith('.svg')
      ? Buffer.from(
          SVG.replace('<rect', `<rect fill="#${(color % 256).toString(16).padStart(2, '0')}0000"`),
        )
      : await sharp({
          create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: color % 256, g: 9, b: 9 },
          },
        })
          .png()
          .toBuffer();
    return (await uploadMedia(media, { name, data }, null, limits, actor)).id;
  }

  async function connect(values: Partial<R2Input> = {}) {
    await saveR2Settings(db, { ...input, ...values }, actor, { key });
    const result = await testR2Connection(db, actor, {
      key,
      driver: r2.driver,
      fetchPublic: publicFetch(r2.objects),
    });
    expect(result?.status).toBe('passed');
  }

  /** Hands everything over and runs every mirror job once; the last round records the backfill. */
  async function sync() {
    const keys = new Set<string>();
    const hand = () =>
      mirrorRelay(db, {
        send: async (_name, data) => {
          if ('key' in data) keys.add(data.key);
          return 'job';
        },
      })();
    await hand();
    for (const k of keys) await syncMirrorKey(mirror, k, { final: false });
    await hand();
  }

  /** Mirroring on, tested, everything on R2 and the backfill done. */
  async function ready() {
    if (!(await mirrorState(db)).enabled) await enableMirror(db, actor);
    await sync();
    expect((await mirrorState(db)).backfillCompletedAt).not.toBeNull();
  }

  async function itemKey(id: string): Promise<string> {
    const [item] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    return item!.key;
  }

  async function twin(k: string) {
    const [row] = await db
      .select()
      .from(schema.mediaObjects)
      .where(and(eq(schema.mediaObjects.driver, 'r2'), eq(schema.mediaObjects.key, k)));
    return row;
  }

  /** Audit entries of one action, newest first. */
  async function audits(action: string) {
    return db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, action))
      .orderBy(desc(schema.auditLog.id));
  }

  async function originEvents() {
    return db
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.event, 'media.origin_changed'));
  }

  /** Requests a run and works it off as the worker would. */
  async function verifyNow(context: VerifyContext = verify) {
    const runId = await requestVerification(db, jobs, actor);
    expect(sent.at(-1)).toEqual({ runId });
    expect(await runVerification(context, { data: { runId } })).toBe('done');
    const [row] = await db
      .select()
      .from(schema.mediaVerifications)
      .where(eq(schema.mediaVerifications.id, runId));
    return row!;
  }

  beforeAll(async () => {
    url = await freshTestDatabase(baseUrl!, 'origin');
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-origin-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    media = { db, storage };
    r2 = memoryR2();
    mirror = { db, storage, r2: async () => r2.driver };
    verify = { db, storage, r2: async () => r2.driver };
    await saveWebhookSettings(
      db,
      { url: 'https://www.example.com/hook', allowPrivate: false },
      actor,
    );
    await rotateWebhookSecret(db, key, actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('switches to R2 once the backfill is complete, and back at any time', async () => {
    await upload();
    await expect(setMediaOrigin(db, 'r2', actor)).rejects.toMatchObject({
      code: 'origin_mirror_off',
    });
    expect(await originView(db)).toEqual({ origin: 'local', blocked: 'mirror_off' });

    await connect();
    await enableMirror(db, actor);
    expect(await originView(db)).toEqual({ origin: 'local', blocked: 'backfilling' });
    await expect(setMediaOrigin(db, 'r2', actor)).rejects.toMatchObject({
      code: 'origin_backfilling',
    });
    await ready();
    // Untested settings pause the mirror: no switch to R2 then.
    await saveR2Settings(db, { ...input, secretAccessKey: 'another-secret' }, actor, { key });
    expect(await originView(db)).toEqual({ origin: 'local', blocked: 'paused' });
    await expect(setMediaOrigin(db, 'r2', actor)).rejects.toMatchObject({
      code: 'origin_paused',
    });
    await connect({ secretAccessKey: 'another-secret' });
    expect(await originView(db)).toEqual({ origin: 'local', blocked: null });

    // A failed file does not stop the switch.
    const failed = await itemKey(await upload());
    await sync();
    await db
      .update(schema.mediaObjects)
      .set({ status: 'failed', lastError: 'AccessDenied' })
      .where(and(eq(schema.mediaObjects.driver, 'r2'), eq(schema.mediaObjects.key, failed)));
    expect(await setMediaOrigin(db, 'r2', actor)).toBe(true);
    await db
      .update(schema.mediaObjects)
      .set({ status: 'synced', lastError: null })
      .where(eq(schema.mediaObjects.status, 'failed'));
    expect(await setMediaOrigin(db, 'r2', actor)).toBe(false); // already: nothing is written
    expect(await originView(db)).toEqual({ origin: 'r2', blocked: null });
    expect(await mediaDistribution(db)).toEqual({ origin: 'r2', r2BaseUrl: R2_BASE });
    expect((await exportInstanceConfig(db)).storage).toMatchObject({
      mode: 'mirror',
      origin: 'r2',
    });
    expect((await audits('media.origin_change')).map((a) => a.details)).toEqual([
      { from: 'local', to: 'r2' },
    ]);
    const events = await originEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      event: 'media.origin_changed',
      contentType: null,
      contentId: null,
      paths: [],
      allPaths: true,
    });

    // The public domain is fixed while R2 is the origin; the keys may change (and pause).
    await expect(
      saveR2Settings(
        db,
        { ...input, secretAccessKey: '', publicBaseUrl: 'https://cdn.example.com' },
        actor,
        { key },
      ),
    ).rejects.toMatchObject({ code: 'origin_r2' });
    await saveR2Settings(db, { ...input, secretAccessKey: 'a-third-secret' }, actor, { key });
    expect((await mirrorState(db)).paused).toBe(true);
    // Paused, R2 still serves what it has.
    expect(await mediaDistribution(db)).toEqual({ origin: 'r2', r2BaseUrl: R2_BASE });
    expect(await setMediaOrigin(db, 'local', actor)).toBe(true);
    expect(await mediaDistribution(db)).toEqual({ origin: 'local', r2BaseUrl: null });
    await connect({ secretAccessKey: 'a-third-secret' });
    expect(await setMediaOrigin(db, 'r2', actor)).toBe(true);

    // Switching the mirror off goes back to local in the same step.
    await disableMirror(db, actor);
    expect(await originView(db)).toEqual({ origin: 'local', blocked: 'mirror_off' });
    expect((await exportInstanceConfig(db)).storage).toMatchObject({
      mode: 'local',
      origin: 'local',
    });
    expect((await audits('media.origin_change')).map((a) => a.details)).toEqual([
      { from: 'r2', to: 'local', reason: 'mirror_disabled' },
      { from: 'local', to: 'r2' },
      { from: 'r2', to: 'local' },
      { from: 'local', to: 'r2' },
    ]);
    expect(await originEvents()).toHaveLength(4);
    // Off: a hand-edited configuration does not bring R2 back either.
    expect(
      await mediaDistribution(db, { ...(await exportInstanceConfig(db)).storage, origin: 'r2' }),
    ).toEqual({ origin: 'local', r2BaseUrl: null });
  });

  it('points each synced file at R2 and the others, and SVGs, at the CMS', async () => {
    await ready();
    await setMediaOrigin(db, 'r2', actor);
    const photo = await upload();
    await processMedia({ db, storage }, photo, { final: true });
    const icon = await upload('logo.svg');
    const photoKey = await itemKey(photo);
    const iconKey = await itemKey(icon);
    // A PNG derived from the SVG (as for a site icon) is an ordinary file.
    const png = new Uint8Array(await sharp(Buffer.from(SVG)).png().toBuffer());
    const pngKey = iconKey.replace(/\.svg$/, '-apple-touch.png');
    await storage.put(pngKey, png, { contentType: 'image/png' });
    await db.insert(schema.mediaObjects).values({
      mediaId: icon,
      variant: 'apple-touch',
      key: pngKey,
      driver: 'local',
      status: 'synced',
      contentType: 'image/png',
      width: 4,
      height: 4,
      size: png.length,
      sha256: sha256(png),
    });

    // Not on R2 yet: everything still points at the CMS.
    let ctx = await deliveryContext({ db, storage, origin: CMS, registry });
    let item = (await ctx.media.one(photo))!;
    expect(item.url).toBe(`${CMS}/uploads/${photoKey}`);
    expect(item.variants.length).toBeGreaterThan(0);
    for (const v of item.variants) expect(v.url.startsWith(`${CMS}/uploads/`)).toBe(true);

    await sync();
    ctx = await deliveryContext({ db, storage, origin: CMS, registry });
    item = (await ctx.media.one(photo))!;
    expect(item.url).toBe(`${R2_BASE}/${photoKey}`);
    for (const v of item.variants) expect(v.url.startsWith(`${R2_BASE}/`)).toBe(true);
    const svg = (await ctx.media.one(icon))!;
    expect(svg.url).toBe(`${CMS}/uploads/${iconKey}`);
    expect(svg.variants).toEqual([expect.objectContaining({ url: `${R2_BASE}/${pngKey}` })]);

    // One variant whose copy failed falls back on its own.
    const [first] = item.variants;
    const firstKey = first!.url.slice(R2_BASE.length + 1);
    await db
      .update(schema.mediaObjects)
      .set({ status: 'failed', lastError: 'AccessDenied' })
      .where(and(eq(schema.mediaObjects.driver, 'r2'), eq(schema.mediaObjects.key, firstKey)));
    ctx = await deliveryContext({ db, storage, origin: CMS, registry });
    item = (await ctx.media.one(photo))!;
    expect(item.url).toBe(`${R2_BASE}/${photoKey}`);
    expect(item.variants.find((v) => v.name === first!.name)!.url).toBe(
      `${CMS}/uploads/${firstKey}`,
    );
    expect(item.variants.filter((v) => v.url.startsWith(`${R2_BASE}/`)).length).toBe(
      item.variants.length - 1,
    );

    // The admin keeps local URLs.
    const [view] = await getMediaViews(db, storage, [photo]);
    expect(view!.url).toBe(`/uploads/${photoKey}`);

    // `/site` names both prefixes.
    const site = await getSite(ctx, new URLSearchParams());
    expect(site.body.mediaOrigin).toEqual({
      driver: 'r2',
      baseUrl: R2_BASE,
      localBaseUrl: `${CMS}/uploads`,
      r2BaseUrl: R2_BASE,
    });
    await setMediaOrigin(db, 'local', actor);
    ctx = await deliveryContext({ db, storage, origin: CMS, registry });
    expect((await ctx.media.one(photo))!.url).toBe(`${CMS}/uploads/${photoKey}`);
    expect((await getSite(ctx, new URLSearchParams())).body.mediaOrigin).toEqual({
      driver: 'local',
      baseUrl: `${CMS}/uploads`,
      localBaseUrl: `${CMS}/uploads`,
      r2BaseUrl: null,
    });
    await db
      .update(schema.mediaObjects)
      .set({ status: 'synced', lastError: null })
      .where(eq(schema.mediaObjects.status, 'failed'));
  });

  it('starts one verification at a time, and only while the mirror runs', async () => {
    await disableMirror(db, actor);
    await expect(requestVerification(db, jobs, actor)).rejects.toMatchObject({
      code: 'verify_unavailable',
    });
    await ready();
    const first = await requestVerification(db, jobs, actor);
    await expect(requestVerification(db, jobs, actor)).rejects.toMatchObject({
      code: 'verify_running',
    });
    expect((await verifications(db)).latest).toMatchObject({ id: first, status: 'queued' });
    // Without progress for 10 minutes it is interrupted: a new run may start.
    await db
      .update(schema.mediaVerifications)
      .set({ updatedAt: new Date(Date.now() - VERIFY_STALE_MS - 60_000) })
      .where(eq(schema.mediaVerifications.id, first));
    expect((await verifications(db)).latest).toMatchObject({ id: first, status: 'interrupted' });
    const second = await requestVerification(db, jobs, actor);
    const [old] = await db
      .select()
      .from(schema.mediaVerifications)
      .where(eq(schema.mediaVerifications.id, first));
    expect(old).toMatchObject({ status: 'failed', error: 'interrupted' });
    // The old job finds its run taken and does nothing.
    expect(await runVerification(verify, { data: { runId: first } })).toBe('skipped');
    expect(await audits('media.verify')).toHaveLength(2);

    // A run stops when its job times out.
    const aborted = new AbortController();
    aborted.abort();
    expect(await runVerification(verify, { data: { runId: second }, signal: aborted.signal })).toBe(
      'failed',
    );
    expect((await verifications(db)).finished).toMatchObject({
      id: second,
      status: 'failed',
      error: 'timeout',
    });

    // Paused: neither a new run nor a queued one goes ahead.
    const third = await requestVerification(db, jobs, actor);
    await saveR2Settings(db, { ...input, secretAccessKey: 'a-fourth-secret' }, actor, { key });
    await expect(requestVerification(db, jobs, actor)).rejects.toMatchObject({
      code: 'verify_unavailable',
    });
    expect(await runVerification(verify, { data: { runId: third } })).toBe('failed');
    expect((await verifications(db)).finished).toMatchObject({ id: third, error: 'unavailable' });
    await connect({ secretAccessKey: 'a-fourth-secret' });

    // Only the latest 20 runs are kept.
    for (let i = 0; i < 20; i++) {
      const runId = await requestVerification(db, jobs, actor);
      await db
        .update(schema.mediaVerifications)
        .set({ status: 'failed', error: 'error', finishedAt: new Date() })
        .where(eq(schema.mediaVerifications.id, runId));
    }
    const runs = await db.select().from(schema.mediaVerifications);
    expect(runs).toHaveLength(20);
    expect(runs.map((r) => r.id)).not.toContain(first);
  });

  it('compares both sides, repairs what it can and lists the rest', async () => {
    await ready();
    const ids = await Promise.all([1, 2, 3, 4, 5, 6].map(() => upload()));
    await sync();
    const [r2Gone, r2Bad, localGone, localBad, bothGone, failedTwin] = await Promise.all(
      ids.map(itemKey),
    );
    const clean = await verifyNow();
    expect(clean.result).toMatchObject({
      reuploaded: [],
      fetched: [],
      notSynced: { count: 0, keys: [] },
      unrecoverable: [],
      orphans: { count: 0, keys: [] },
    });
    expect(clean.result!.ok).toBe(clean.result!.checked);
    expect(clean.checked).toBe(clean.total);

    const original = new Uint8Array(
      await new Response((await storage.get(localBad!))!).arrayBuffer(),
    );
    r2.objects.delete(r2Gone!);
    r2.objects.get(r2Bad!)!.headers.sha256 = 'f'.repeat(64);
    await storage.delete(localGone!);
    await storage.put(localBad!, new Uint8Array([1, 2, 3]), { contentType: 'image/png' });
    await storage.delete(bothGone!);
    r2.objects.delete(bothGone!);
    await storage.delete(failedTwin!);
    await db
      .update(schema.mediaObjects)
      .set({ status: 'failed', lastError: 'missing_local' })
      .where(and(eq(schema.mediaObjects.driver, 'r2'), eq(schema.mediaObjects.key, failedTwin!)));
    // A new file not on R2 yet, objects R2 has besides, and one waiting to be deleted there.
    const pending = await itemKey(await upload());
    const orphan = { data: new Uint8Array([9]), headers: { contentType: 'image/png' } };
    r2.objects.set('2020/01/old-bucket.png', orphan);
    r2.objects.set('_bluepax/connection-test/left-over.txt', orphan);
    r2.objects.set('2020/01/deleting.png', orphan);
    await db.insert(schema.mediaDeletions).values({ driver: 'r2', key: '2020/01/deleting.png' });

    const run = await verifyNow();
    const result = run.result!;
    expect(result.reuploaded).toEqual([r2Gone!, r2Bad!].sort());
    expect(result.fetched).toEqual([localGone!, localBad!, failedTwin!].sort());
    expect(result.notSynced).toEqual({ count: 1, keys: [pending] });
    expect(result.unrecoverable).toEqual([
      { key: bothGone!, mediaId: ids[4], local: 'missing', r2: 'missing' },
    ]);
    expect(result.orphans).toEqual({ count: 1, keys: ['2020/01/old-bucket.png'] });
    expect(result.checked).toBe(run.total);
    expect(result.ok).toBe(result.checked - 7);
    expect(run).toMatchObject({ status: 'done', phase: null, error: null });

    // Fetched back: the bytes are the original ones again.
    const restored = new Uint8Array(
      await new Response((await storage.get(localBad!))!).arrayBuffer(),
    );
    expect(sha256(restored)).toBe(sha256(original));
    expect(await storage.exists(localGone!)).toBe(true);
    // Handed back to the mirror, which uploads them again; the twin that failed for want of the
    // local file is pending again as well.
    for (const k of [r2Gone!, r2Bad!, failedTwin!]) {
      expect(await twin(k)).toMatchObject({ status: 'pending', attempts: 0, lastError: null });
    }
    expect((await twin(bothGone!))!.status).toBe('synced');

    const [complete] = await audits('media.verify_complete');
    expect(complete).toMatchObject({
      actorId: actor.id,
      ip: null,
      targetId: run.id,
      details: {
        checked: result.checked,
        reuploaded: 2,
        fetched: 3,
        notSynced: 1,
        unrecoverable: 1,
        orphans: 1,
        reuploadedKeys: result.reuploaded,
        fetchedKeys: result.fetched,
      },
    });

    await sync();
    expect(r2.objects.get(r2Bad!)!.headers.sha256).not.toBe('f'.repeat(64));
    // Large files are fetched back as streams, checked before and after writing.
    await storage.delete(localGone!);
    const again = await verifyNow({ ...verify, streamAbove: 0 });
    expect(again.result).toMatchObject({
      reuploaded: [],
      fetched: [localGone!],
      notSynced: { count: 0 },
      unrecoverable: [{ key: bothGone! }],
    });
    expect((await verifications(db)).done).toMatchObject({ id: again.id, status: 'done' });
  });

  // The real driver against the S3 emulator, with the jobs run by pg-boss.
  const s3 = s3TestServer();

  describe.skipIf(!s3)('on the S3 emulator', () => {
    let bucket: TestBucket;
    let queue: Jobs;

    beforeAll(async () => {
      bucket = await createTestBucket(s3!, 'origin');
      queue = new Jobs({ connectionString: url, worker: true, name: 'test', log: () => {} });
      await queue.start();
    });

    afterAll(async () => {
      await queue?.stop();
      await bucket?.remove();
    });

    it('finds and repairs a missing object with the sha256 the bucket keeps', async () => {
      const endpoint = s3!.endpoint;
      await disableMirror(db, actor);
      await db.delete(schema.media);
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
      const photo = await itemKey(await upload());
      const real = { db, storage, r2: () => r2Driver(db, { key, endpoint }) };
      await queue.work('mirror', (job) => runMirrorJob(real, job), { concurrency: 4 });
      await queue.work('verify', (job) => runVerification(real, job));
      const hand = mirrorRelay(db, queue);
      await expect
        .poll(
          async () => {
            await hand();
            return (await twin(photo))?.status;
          },
          { timeout: 30_000, interval: 500 },
        )
        .toBe('synced');

      const driver = (await real.r2())!;
      expect((await driver.stat(photo))?.sha256).toMatch(/^[0-9a-f]{64}$/);
      await driver.delete(photo);
      const runId = await requestVerification(db, queue, actor);
      await expect
        .poll(async () => (await verifications(db)).latest?.status, {
          timeout: 30_000,
          interval: 500,
        })
        .toBe('done');
      const { latest } = await verifications(db);
      expect(latest).toMatchObject({ id: runId });
      expect(latest!.result).toMatchObject({
        reuploaded: [photo],
        fetched: [],
        unrecoverable: [],
        orphans: { count: 0 },
      });
      await expect
        .poll(
          async () => {
            await hand();
            return (await fetch(`${bucket.publicBaseUrl}/${photo}`)).status;
          },
          { timeout: 30_000, interval: 500 },
        )
        .toBe(200);
      await disableMirror(db, actor);
    });
  });
});
