// Derived files made by the worker (docs/adr/0028): the hand-over to the `image` queue, the job
// with a real pg-boss, what the job skips, failures and retries, and changes made while a job
// runs.
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { IMAGE_RETRY_LIMIT, Jobs, JOBS_SCHEMA } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import {
  deleteMedia,
  getMediaDetail,
  processingOf,
  replaceMedia,
  reprocessMedia,
  setMediaUsages,
  uploadMedia,
  type MediaContext,
} from './library.ts';
import { processMedia, relayImageJobs, runImageJob } from './processing.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const limits = { image: 20, document: 50, video: 200 };

function png(width: number, height: number, r = 30) {
  return sharp({ create: { width, height, channels: 3, background: { r, g: 90, b: 200 } } })
    .png()
    .toBuffer();
}

describe.skipIf(!baseUrl)('image jobs', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let url: string;
  let root: string;
  let storage: StorageDriver;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let jobs: Jobs;
  let color = 0;

  /** A new image nobody uploaded before (the library refuses duplicates). */
  async function upload(width = 640, height = 480, name = 'photo.png'): Promise<string> {
    color += 7;
    const data = await png(width, height, color % 256);
    return (await uploadMedia(ctx, { name, data }, null, limits, actor)).id;
  }

  async function row(id: string) {
    const [found] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    return found!;
  }

  async function storedKeys(): Promise<string[]> {
    const keys: string[] = [];
    for await (const o of storage.list()) keys.push(o.key);
    return keys.sort();
  }

  async function knownKeys(): Promise<string[]> {
    const rows = await db.select({ key: schema.mediaObjects.key }).from(schema.mediaObjects);
    return rows.map((r) => r.key).sort();
  }

  /**
   * The storage, but before the job writes its first file `meanwhile` runs, as if it happened
   * while the job was making the files.
   */
  function interrupted(meanwhile: () => Promise<unknown>): StorageDriver {
    let done = false;
    return Object.assign(Object.create(storage) as StorageDriver, {
      put: async (...args: Parameters<StorageDriver['put']>) => {
        if (!done) {
          done = true;
          await meanwhile();
        }
        return storage.put(...args);
      },
    });
  }

  beforeAll(async () => {
    url = await freshTestDatabase(baseUrl!, 'mediajobs');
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-mediajobs-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    ctx = { db, storage };
    jobs = new Jobs({ connectionString: url, worker: true, name: 'test', log: () => {} });
    await jobs.start();
  });

  afterAll(async () => {
    await jobs?.stop();
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('hands pending items to the image queue once and the worker makes their files', async () => {
    const first = await upload();
    const second = await upload();
    expect((await row(first)).derivedQueuedAt).toBeNull();

    expect(await relayImageJobs(db, jobs)).toBe(2);
    expect(await relayImageJobs(db, jobs)).toBe(0);
    expect((await row(first)).derivedQueuedAt).not.toBeNull();
    const queued = await pool.query<{ key: string }>(
      `select singleton_key as key from ${JOBS_SCHEMA}.job where name = 'image' order by created_on`,
    );
    expect(queued.rows.map((r) => r.key).sort()).toEqual([first, second].sort());

    const outcomes: string[] = [];
    await jobs.work('image', async (job) => {
      outcomes.push(await runImageJob(ctx, job));
    });
    await jobs.drain('image');
    expect(outcomes).toEqual(['done', 'done']);
    for (const id of [first, second]) {
      const { view } = await getMediaDetail(db, storage, id);
      expect(view.processing).toMatchObject({ status: 'ready', error: null });
      expect(view.variants.map((v) => v.variant)).toEqual(['w480', 'w480', 'w640', 'w640']);
    }
    expect(await storedKeys()).toEqual(await knownKeys());
  });

  it('keeps one waiting job per item: a second request joins it', async () => {
    const id = await upload();
    const sent: { key: string | undefined }[] = [];
    const queue = {
      send: async (_name: string, _data: unknown, options: { singletonKey?: string }) => {
        sent.push({ key: options.singletonKey });
        return null;
      },
    };
    expect(await relayImageJobs(db, queue as never)).toBe(1);
    // Asked again before the job ran: handed over again, the queue keeps the one job.
    await reprocessMedia(db, id, actor);
    expect(await relayImageJobs(db, queue as never)).toBe(1);
    expect(sent).toEqual([{ key: id }, { key: id }]);
    expect(await processMedia(ctx, id, { final: false })).toBe('done');
  });

  it('marks nothing pending for SVG, animated images, videos and documents', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    const frame = (r: number) =>
      sharp({ create: { width: 16, height: 16, channels: 3, background: { r, g: 0, b: 0 } } })
        .png()
        .toBuffer();
    const gif = await sharp([await frame(10), await frame(200)], { join: { animated: true } })
      .gif()
      .toBuffer();
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n',
    );
    const ids = await Promise.all(
      [
        { name: 'logo.svg', data: svg },
        { name: 'spin.gif', data: gif },
        { name: 'sheet.pdf', data: pdf },
      ].map(async (file) => (await uploadMedia(ctx, file, null, limits, actor)).id),
    );
    for (const id of ids) expect((await row(id)).derivedStatus).toBe('ready');
    expect(Object.values(await processingOf(db, ids)).map((p) => p.status)).toEqual([
      'ready',
      'ready',
      'ready',
    ]);
    // An SVG used as OG image still gets its 1200×630 JPG.
    const [svgId] = ids;
    await db.transaction((tx) =>
      setMediaUsages(tx, { module: 'pages', targetType: 'page', targetId: 'svg-og' }, [
        { mediaId: svgId!, field: 'seo.ogImage', locale: 'en', purpose: 'og' },
      ]),
    );
    expect((await row(svgId!)).derivedStatus).toBe('pending');
    expect(await processMedia(ctx, svgId!, { final: false })).toBe('done');
    expect(
      (await getMediaDetail(db, storage, svgId!)).view.variants.map((v) => [v.variant, v.width]),
    ).toEqual([['og', 1200]]);
    await db.transaction((tx) =>
      setMediaUsages(tx, { module: 'pages', targetType: 'page', targetId: 'svg-og' }, []),
    );
  });

  it('skips items that are gone or not pending, and makes only what is missing', async () => {
    expect(await processMedia(ctx, '00000000-0000-4000-8000-000000000000', { final: true })).toBe(
      'skipped',
    );
    const id = await upload(800, 600);
    expect(await processMedia(ctx, id, { final: false })).toBe('done');
    expect(await processMedia(ctx, id, { final: false })).toBe('skipped');
    const before = await knownKeys();
    // A retry asked for by hand writes nothing new when nothing is missing.
    await reprocessMedia(db, id, actor);
    expect(await listAudit(db, { limit: 1 })).toMatchObject([
      { action: 'media.reprocess', targetId: id, details: { status: 'ready' } },
    ]);
    expect(await processMedia(ctx, id, { final: false })).toBe('done');
    expect(await knownKeys()).toEqual(before);
    expect((await row(id)).derivedStatus).toBe('ready');
  });

  it('records why it gave up: a missing original at once, other errors on the last attempt', async () => {
    const missing = await upload();
    const { key } = await getMediaDetail(db, storage, missing);
    await storage.delete(key);
    expect(await processMedia(ctx, missing, { final: false })).toBe('failed');
    expect(await processingOf(db, [missing])).toEqual({
      [missing]: { status: 'failed', error: 'missing_original' },
    });

    const broken = await upload();
    const failing = Object.assign(Object.create(storage) as StorageDriver, {
      put: async () => {
        throw new Error('disk full');
      },
    });
    const job = (retryCount: number) => ({ data: { mediaId: broken }, retryCount });
    await expect(runImageJob({ db, storage: failing }, job(0))).rejects.toThrow('disk full');
    expect((await row(broken)).derivedStatus).toBe('pending');
    await expect(runImageJob({ db, storage: failing }, job(IMAGE_RETRY_LIMIT))).rejects.toThrow(
      'disk full',
    );
    expect(await processingOf(db, [broken])).toEqual({
      [broken]: { status: 'failed', error: 'error' },
    });
    expect((await getMediaDetail(db, storage, broken)).view.processing.error).toBe('error');

    // Trying again from the admin: pending, handed over anew, done.
    await reprocessMedia(db, broken, actor);
    expect(await row(broken)).toMatchObject({
      derivedStatus: 'pending',
      derivedError: null,
      derivedQueuedAt: null,
    });
    expect(await runImageJob(ctx, job(0))).toBe('done');
    expect((await row(broken)).derivedStatus).toBe('ready');
    expect(await code(reprocessMedia(db, 'not-an-id', actor))).toBe('not_found');
    expect(await storedKeys()).toEqual(
      (await knownKeys()).filter((k) => k !== key), // the deleted original stays recorded
    );
    await deleteMedia(ctx, missing, actor);
  });

  it('throws away what it made when the file was replaced meanwhile', async () => {
    const id = await upload(700, 500);
    const replacement = await png(900, 600, 3);
    const replacing = interrupted(() =>
      replaceMedia(ctx, id, { name: 'new.png', data: replacement }, limits, actor),
    );
    expect(await processMedia({ db, storage: replacing }, id, { final: false })).toBe('stale');
    // Nothing of the old file was recorded or left behind; the new file waits for its job.
    expect(await storedKeys()).toEqual(await knownKeys());
    expect((await row(id)).derivedStatus).toBe('pending');
    expect(await processMedia(ctx, id, { final: false })).toBe('done');
    expect((await getMediaDetail(db, storage, id)).view.variants.map((v) => v.width)).toEqual([
      480, 480, 900, 900,
    ]);
  });

  it('stays pending when a newer request came in while the job ran', async () => {
    const id = await upload();
    // Used as OG image while the job makes the variants: the job's files count, the item stays
    // pending for the OG image, and the next job makes it.
    const using = interrupted(() =>
      db.transaction((tx) =>
        setMediaUsages(tx, { module: 'pages', targetType: 'page', targetId: 'race' }, [
          { mediaId: id, field: 'seo.ogImage', locale: 'en', purpose: 'og' },
        ]),
      ),
    );
    expect(await processMedia({ db, storage: using }, id, { final: false })).toBe('done');
    expect((await row(id)).derivedStatus).toBe('pending');
    expect((await getMediaDetail(db, storage, id)).view.variants).toHaveLength(4);
    expect(await processMedia(ctx, id, { final: false })).toBe('done');
    const { view } = await getMediaDetail(db, storage, id);
    expect(view.processing.status).toBe('ready');
    expect(view.variants.map((v) => v.variant)).toContain('og');
  });

  it('records nothing for an item deleted meanwhile and leaves none of its files', async () => {
    const id = await upload();
    const deleting = interrupted(() => deleteMedia(ctx, id, actor));
    expect(await processMedia({ db, storage: deleting }, id, { final: false })).toBe('stale');
    expect(await storedKeys()).toEqual(await knownKeys());
    // Deleted before the job read the original: nothing failed either.
    const gone = await upload();
    const [{ key }] = await db
      .select({ key: schema.media.key })
      .from(schema.media)
      .where(eq(schema.media.id, gone));
    const early = Object.assign(Object.create(storage) as StorageDriver, {
      get: async (k: string) => {
        await deleteMedia(ctx, gone, actor);
        return storage.get(k);
      },
    });
    expect(await processMedia({ db, storage: early }, gone, { final: true })).toBe('stale');
    expect(await storedKeys()).not.toContain(key);
  });
});

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

// Items stored by the synchronous pipeline before the image jobs (docs/adr/0028): the migration
// marks pending those that lack a file they need, and nothing else.
describe.skipIf(!baseUrl)('image jobs: migrating older items', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let temp: string;

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'mediabackfill'), 2);
    // The migrations as they were before: the media set without 0001.
    temp = await mkdtemp(join(tmpdir(), 'bluepax-backfill-'));
    await cp(migrations, temp, { recursive: true });
    const journal = join(temp, 'media', 'meta', '_journal.json');
    const parsed = JSON.parse(await readFile(journal, 'utf8')) as { entries: { tag: string }[] };
    parsed.entries = parsed.entries.filter((e) => e.tag.startsWith('0000_'));
    await writeFile(journal, JSON.stringify(parsed));
    await runMigrations(pool, migrationSets(temp, migrationSetNames()));
  });

  afterAll(async () => {
    await pool?.end();
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  it('marks pending what lacks variants, an OG image or site icons', async () => {
    const item = async (name: string, kind: string, mime: string, variants: string[]) => {
      const sha = name.padEnd(64, '0');
      const key = `2026/11/${sha}.bin`;
      const { rows } = await pool.query<{ id: string }>(
        `insert into media (kind, name, mime_type, size, sha256, key) values ($1, $2, $3, 1, $4, $5)
         returning id`,
        [kind, name, mime, sha, key],
      );
      const id = rows[0]!.id;
      for (const [i, variant] of ['original', ...variants].entries()) {
        await pool.query(
          `insert into media_objects (media_id, variant, key, driver, status, content_type, size, sha256)
           values ($1, $2, $3, 'local', 'synced', $4, 1, $5)`,
          [id, variant, `${key}/${variant}-${i}`, mime, sha],
        );
      }
      return id;
    };
    const use = (id: string, purpose: string) =>
      pool.query(
        `insert into media_usages (media_id, module, target_type, target_id, field, purpose)
         values ($1, 'pages', 'page', $2, 'seo.ogImage', $3)`,
        [id, `${id}-${purpose}`, purpose],
      );
    const done = await item('a', 'image', 'image/png', ['w480', 'w480']);
    const bare = await item('b', 'image', 'image/jpeg', []);
    const svg = await item('c', 'image', 'image/svg+xml', []);
    const svgOg = await item('d', 'image', 'image/svg+xml', []);
    await use(svgOg, 'og');
    const ogMissing = await item('e', 'image', 'image/png', ['w480']);
    await use(ogMissing, 'og');
    const ogThere = await item('f', 'image', 'image/png', ['w480', 'og']);
    await use(ogThere, 'og');
    const iconMissing = await item('g', 'image', 'image/png', ['w512']);
    await use(iconMissing, 'site_icon');
    const pdf = await item('h', 'document', 'application/pdf', []);

    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    const { rows } = await pool.query<{ id: string; derived_status: string }>(
      'select id, derived_status from media',
    );
    const status = Object.fromEntries(rows.map((r) => [r.id, r.derived_status]));
    expect(status).toEqual({
      [done]: 'ready',
      [bare]: 'pending',
      [svg]: 'ready',
      [svgOg]: 'pending',
      [ogMissing]: 'pending',
      [ogThere]: 'ready',
      [iconMissing]: 'pending',
      [pdf]: 'ready',
    });
  });
});
