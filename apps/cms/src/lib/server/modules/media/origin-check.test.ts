// The origin check of the frontend (docs/adr/0031): which pages it reads, how it classifies and
// judges the media addresses on them, starting a check (one at a time, the last 20 kept, audited)
// and the system status it feeds. Against a real database and a local HTTP server that plays the
// frontend, the CMS's `/uploads`, R2's public domain and other domains.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type ObjectHeaders, type StorageDriver } from '@bluepax/storage';
import { desc, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import type { OutboundResult } from '../../security/outbound.ts';
import { systemStatus } from '../../system/status.ts';
import type { Resolver } from '../../webhooks/target.ts';
import { saveWebhookSettings } from '../api/webhooks.ts';
import { uploadMedia, type MediaContext } from './library.ts';
import { enableMirror, mirrorRelay, syncMirrorKey, type MirrorContext } from './mirror.ts';
import { setMediaOrigin } from './origin.ts';
import {
  CHECK_MAX_ADDRESSES,
  CHECK_STALE_MS,
  checkRunning,
  defaultCheckPages,
  latestFinishedCheck,
  parseCheckUrls,
  runOriginCheck,
  startStorageCheck,
  storageCheck,
  storageCheckHistory,
  type OriginCheckContext,
} from './origin-check.ts';
import { saveR2Settings, testR2Connection, type R2Input } from './r2.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const limits = { image: 20, document: 50, video: 200 };
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>';

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

describe.skipIf(!baseUrl)('origin check of the frontend', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let storage: StorageDriver;
  let media: MediaContext;
  let actor: { id: string; ip: string };
  let server: Server;
  /** http://127.0.0.1:<port>: the CMS, and the frontend under /site. */
  let origin: string;
  let port: number;
  /** Frontend pages by path. */
  const pages = new Map<string, Answer>();
  /** R2's objects (the mirror's double) by key. */
  const r2Objects = new Map<string, Uint8Array>();
  const key = randomBytes(32);
  const sent: { name: string; data: unknown }[] = [];
  const jobs = {
    send: async (name: string, data: unknown) => {
      sent.push({ name, data });
      return 'job';
    },
  };
  /** Every host name is this machine; tests hook in to act while a run works. */
  let onResolve: (hostname: string) => Promise<void> = async () => {};
  const resolve: Resolver = async (hostname) => {
    await onResolve(hostname);
    return [{ address: '127.0.0.1', family: 4 }];
  };
  const context = (extra: Partial<OriginCheckContext> = {}): OriginCheckContext => ({
    db,
    resolve,
    // No test waits for a timeout, and on a busy machine an answer of this process may take
    // seconds: without a limit that can be reached, a slow answer is never taken for a missing one.
    timeoutMs: 10 * 60_000,
    ...extra,
  });
  let color = 0;

  async function upload(name = 'photo.png'): Promise<{ id: string; key: string }> {
    color += 3;
    const data = name.endsWith('.svg')
      ? Buffer.from(
          SVG.replace('<rect', `<rect fill="#${(color % 256).toString(16).padStart(2, '0')}0000"`),
        )
      : await sharp({
          create: { width: 8, height: 6, channels: 3, background: { r: color % 256, g: 1, b: 1 } },
        })
          .png()
          .toBuffer();
    const { id } = await uploadMedia(media, { name, data }, null, limits, actor);
    const [item] = await db.select().from(schema.media).where(eq(schema.media.id, id));
    return { id, key: item!.key };
  }

  /** Serves the frontend (/site), the CMS's files (/uploads), R2 (/r2) and other domains. */
  function answer(path: string, method: string): Answer | Promise<Answer> {
    if (path === '/site' || path.startsWith('/site/')) {
      return pages.get(path) ?? { status: 404, body: 'not found' };
    }
    if (path.startsWith('/uploads/')) {
      const file = join(root, decodeURIComponent(path.slice('/uploads/'.length)));
      return stat(file).then(
        () => ({
          status: 200,
          headers: { 'x-bluepax-origin': 'local', 'content-type': 'image/png' },
        }),
        () => ({ status: 404 }),
      );
    }
    if (path.startsWith('/r2/')) {
      const found = r2Objects.has(decodeURIComponent(path.slice('/r2/'.length)));
      return found
        ? { status: 200, headers: { 'x-robots-tag': 'noindex', 'cf-cache-status': 'HIT' } }
        : { status: 404 };
    }
    // Another domain that proxies the CMS's files.
    if (path.startsWith('/proxy/')) {
      return {
        status: 200,
        headers: { 'x-bluepax-origin': 'local', 'cache-control': `max-age=${'9'.repeat(300)}` },
      };
    }
    // A server that refuses HEAD.
    if (path.startsWith('/no-head/')) {
      return method === 'HEAD' ? { status: 405 } : { status: 206, body: 'x' };
    }
    if (path.startsWith('/moved/')) return { status: 301, headers: { location: '/static/x' } };
    return { status: 200, headers: { 'content-type': 'image/png' } };
  }

  async function check(lines: string[] = [], extra: Partial<OriginCheckContext> = {}) {
    const started = await startStorageCheck(db, jobs, {
      requester: { source: 'admin', actor },
      lines,
      cmsOrigin: origin,
    });
    expect(sent.at(-1)).toEqual({ name: 'origin-check', data: { checkId: started.id } });
    const outcome = await runOriginCheck(context(extra), { data: { checkId: started.id } });
    return { outcome, view: (await storageCheck(db, started.id))! };
  }

  const html = (body: string, head = '') =>
    `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
  const page = (path: string, body: string, head = '') =>
    pages.set(path, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: html(body, head),
    });

  async function status() {
    return (
      await systemStatus({
        db,
        jobs: { instances: async () => [], queueHealth: async () => [] },
        registry,
        uploadsDir: root,
        backupsDir: undefined,
        build: { version: '1.0.0', build: 1, commit: 'abc1234' },
      })
    ).checks.originCheck;
  }

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://x').pathname;
      void Promise.resolve(answer(path, request.method ?? 'GET')).then((a) => {
        response.writeHead(a.status, a.headers);
        response.end(request.method === 'HEAD' ? undefined : (a.body ?? ''));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;

    pool = createPool(await freshTestDatabase(baseUrl!, 'origincheck'), 4);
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
        frontendBaseUrl: `${origin}/site`,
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-origin-check-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    media = { db, storage };
  });

  afterAll(async () => {
    await pool?.end();
    await new Promise((done) => server?.close(done));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('reports ok before the first check and refuses private addresses unless allowed', async () => {
    expect(await status()).toEqual({
      status: 'ok',
      reasons: ['never_checked'],
      running: false,
      latest: null,
    });
    // Nothing published: the frontend's base URL itself.
    expect(await defaultCheckPages(db)).toEqual([`${origin}/site`]);
    page('/site', '<p>home</p>');

    // The frontend is on this machine, which the webhook switch does not allow yet.
    const { outcome, view } = await check();
    expect(outcome).toBe('failed');
    expect(view).toMatchObject({ status: 'failed', error: 'no_pages', source: 'admin' });
    expect(view.result?.pages).toEqual([
      expect.objectContaining({ url: `${origin}/site`, error: 'address_not_allowed' }),
    ]);
    expect(view.result?.basis).toEqual({
      origin: 'local',
      localBaseUrl: `${origin}/uploads`,
      r2BaseUrl: null,
      allowPrivate: false,
    });
    expect(await status()).toMatchObject({
      status: 'warn',
      reasons: ['check_failed'],
      latest: { status: 'failed', error: 'no_pages', pages: 1, pagesFailed: 1 },
    });

    const [entry] = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'media.origin_check'))
      .orderBy(desc(schema.auditLog.id))
      .limit(1);
    expect(entry).toMatchObject({
      actorId: actor.id,
      targetType: 'storage_check',
      targetId: view.id,
      details: { source: 'admin', urls: 0 },
      ip: actor.ip,
    });

    await saveWebhookSettings(db, { url: '', allowPrivate: true }, actor);
  });

  it('judges each address on the CMS file by file, and records other domains', async () => {
    const photo = await upload();
    const logo = await upload('logo.svg');
    page(
      '/site',
      `<img src="/uploads/${photo.key}" srcset="/uploads/${photo.key} 1x, ${origin}/uploads/gone.png 2x">
       <a href="${origin}/uploads/${logo.key}#top">logo</a>
       <img src="http://cdn.test:${port}/proxy/${photo.key}">
       <video poster="http://cdn.test:${port}/no-head/poster.jpg"></video>
       <img src="http://cdn.test:${port}/moved/a.png">
       <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`,
      `<link rel="icon" href="http://static.test:${port}/favicon.ico">`,
    );

    const { outcome, view } = await check();
    expect(outcome).toBe('done');
    expect(view).toMatchObject({ status: 'done', error: null, phase: null, total: 7, checked: 7 });
    const result = view.result!;
    expect(result.pages).toEqual([
      {
        url: `${origin}/site`,
        finalUrl: `${origin}/site`,
        status: 200,
        error: null,
        truncated: false,
        addresses: 7,
      },
    ]);
    const byUrl = Object.fromEntries(result.addresses.map((a) => [a.url, a]));
    expect(byUrl[`${origin}/uploads/${photo.key}`]).toMatchObject({
      source: 'local',
      key: photo.key,
      mediaId: photo.id,
      expected: 'local',
      problems: [],
      method: 'HEAD',
      status: 200,
      headers: { 'x-bluepax-origin': 'local', 'content-type': 'image/png' },
      pages: [0],
    });
    expect(byUrl[`${origin}/uploads/gone.png`]).toMatchObject({
      source: 'local',
      key: 'gone.png',
      mediaId: null,
      expected: null,
      problems: ['stale', 'unreachable'],
      status: 404,
    });
    expect(byUrl[`${origin}/uploads/${logo.key}`]).toMatchObject({
      source: 'local',
      mediaId: logo.id,
      expected: 'local',
      problems: [],
    });
    const proxied = byUrl[`http://cdn.test:${port}/proxy/${photo.key}`]!;
    expect(proxied).toMatchObject({
      source: 'other',
      proxied: true,
      key: null,
      expected: null,
      problems: [],
    });
    expect(proxied.headers['cache-control']).toHaveLength(200);
    expect(byUrl[`http://cdn.test:${port}/no-head/poster.jpg`]).toMatchObject({
      method: 'GET',
      status: 206,
      problems: [],
    });
    // Redirects are not followed: an address that moved is unreachable as it stands.
    expect(byUrl[`http://cdn.test:${port}/moved/a.png`]).toMatchObject({
      status: 301,
      problems: ['unreachable'],
      headers: { location: '/static/x' },
    });
    expect(byUrl[`http://static.test:${port}/favicon.ico`]).toMatchObject({
      source: 'other',
      proxied: false,
      problems: [],
    });
    expect(result.counts).toEqual({
      addresses: 7,
      local: 3,
      proxied: 1,
      r2: 0,
      other: 4,
      mismatch: 0,
      unreachable: 2,
      stale: 1,
      skipped: 0,
    });
    expect(await status()).toMatchObject({
      status: 'warn',
      reasons: ['unreachable', 'stale'],
      running: false,
      latest: { id: view.id, status: 'done', origin: 'local', pages: 1, pagesFailed: 0 },
    });
  });

  it('judges by the end the APIs give for each file while R2 is the origin', async () => {
    const input: R2Input = {
      accountId: '0123456789abcdef0123456789abcdef',
      jurisdiction: 'default',
      accessKeyId: 'AKID0123456789',
      secretAccessKey: 'a-secret',
      bucket: 'media',
      publicBaseUrl: `${origin}/r2`,
    };
    // R2 as a double that keeps its objects in memory; the HTTP server answers for its domain.
    const r2Headers = new Map<string, ObjectHeaders>();
    const r2: StorageDriver = {
      name: 'r2',
      async put(k, body, options) {
        const data =
          body instanceof Readable ? new Uint8Array(Buffer.concat(await body.toArray())) : body;
        const { contentType, cacheControl, contentDisposition, sha256 } = options;
        r2Objects.set(k, data);
        r2Headers.set(k, { contentType, cacheControl, contentDisposition, sha256 });
        return { key: k, size: data.length, modifiedAt: new Date() };
      },
      async get(k) {
        const data = r2Objects.get(k);
        return data ? new Response(Buffer.from(data)).body : null;
      },
      async stat(k) {
        const data = r2Objects.get(k);
        return data
          ? { key: k, size: data.length, modifiedAt: new Date(), ...r2Headers.get(k)! }
          : null;
      },
      async exists(k) {
        return r2Objects.has(k);
      },
      async delete(k) {
        r2Objects.delete(k);
      },
      async *list(prefix = '') {
        for (const k of [...r2Objects.keys()].sort()) {
          if (k.startsWith(prefix)) {
            yield { key: k, size: r2Objects.get(k)!.length, modifiedAt: new Date() };
          }
        }
      },
      publicUrl: (k) => `${origin}/r2/${k}`,
      async setHeaders(k, headers) {
        r2Headers.set(k, headers);
      },
    };
    await saveR2Settings(db, input, actor, { key, endpoint: 'http://127.0.0.1:1' });
    const fetchPublic = async (url: string): Promise<OutboundResult> => {
      const data = r2Objects.get(url.slice(`${origin}/r2/`.length));
      return {
        ok: true,
        response: {
          status: data ? 200 : 404,
          headers: { 'x-robots-tag': 'noindex' },
          body: Buffer.from(data ?? new Uint8Array()),
          truncated: false,
        },
      };
    };
    expect((await testR2Connection(db, actor, { key, driver: r2, fetchPublic }))?.status).toBe(
      'passed',
    );
    await enableMirror(db, actor);
    const mirror: MirrorContext = { db, storage, r2: async () => r2 };
    const sync = async () => {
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
    };
    await sync();
    await setMediaOrigin(db, 'r2', actor);

    const photo = await upload();
    const logo = await upload('logo.svg');
    await sync();
    const pending = await upload();
    page(
      '/site/r2',
      `<img src="${origin}/uploads/${photo.key}">
       <img src="${origin}/r2/${photo.key}">
       <img src="${origin}/uploads/${logo.key}">
       <img src="${origin}/r2/${logo.key}">
       <img src="${origin}/uploads/${pending.key}">
       <img src="${origin}/r2/gone.png">`,
    );
    const { view } = await check(['/r2']);
    expect(view.urls).toEqual([`${origin}/site/r2`]);
    const result = view.result!;
    expect(result.basis).toMatchObject({ origin: 'r2', r2BaseUrl: `${origin}/r2` });
    const judged = result.addresses.map((a) => [
      a.url.replace(origin, ''),
      a.source,
      a.expected,
      a.problems,
    ]);
    expect(judged).toEqual([
      [`/uploads/${photo.key}`, 'local', 'r2', ['mismatch']],
      [`/r2/${photo.key}`, 'r2', 'r2', []],
      // SVGs always come from the CMS.
      [`/uploads/${logo.key}`, 'local', 'local', []],
      [`/r2/${logo.key}`, 'r2', 'local', ['mismatch']],
      // Not on R2 yet: the CMS is the normal fallback.
      [`/uploads/${pending.key}`, 'local', 'local', []],
      ['/r2/gone.png', 'r2', null, ['stale', 'unreachable']],
    ]);
    expect(result.addresses[1]!.headers).toMatchObject({
      'x-robots-tag': 'noindex',
      'cf-cache-status': 'HIT',
    });
    expect(result.counts).toMatchObject({ local: 3, r2: 3, mismatch: 2, stale: 1, unreachable: 1 });
    expect((await status()).reasons).toEqual(['mismatch', 'unreachable', 'stale']);

    // After switching back, the result judged by R2 no longer counts.
    await setMediaOrigin(db, 'local', actor);
    expect(await status()).toMatchObject({ status: 'ok', reasons: ['outdated'] });
  });

  it('reads pages on the frontend, follows its own redirects and records why others fail', async () => {
    pages.set('/site/old', { status: 302, headers: { location: '/site/new' } });
    page('/site/new', `<img src="${origin}/uploads/x.png">`);
    pages.set('/site/away', { status: 301, headers: { location: 'http://elsewhere.test/' } });
    pages.set('/site/loop', { status: 307, headers: { location: '/site/loop' } });
    pages.set('/site/json', { status: 200, headers: { 'content-type': 'application/json' } });
    pages.set('/site/err', { status: 500 });
    // Only the first 2 MB are read; what was read is checked.
    page('/site/big', `<img src="${origin}/uploads/big.png">${'<p>x</p>'.repeat(300_000)}`);
    const { outcome, view } = await check([
      `${origin}/site/old#x`,
      '/away',
      '/loop',
      '/json',
      '/err',
      '/big',
      `${origin}/site/old`,
    ]);
    expect(outcome).toBe('done');
    expect(view.urls).toHaveLength(6);
    expect(
      view.result!.pages.map((p) => [
        p.url.replace(origin, ''),
        p.finalUrl?.replace(origin, ''),
        p.error,
      ]),
    ).toEqual([
      ['/site/old', '/site/new', null],
      ['/site/away', '/site/away', 'redirect_foreign'],
      ['/site/loop', '/site/loop', 'too_many_redirects'],
      ['/site/json', '/site/json', 'not_html'],
      ['/site/err', '/site/err', 'http_500'],
      ['/site/big', '/site/big', null],
    ]);
    expect(view.result!.pages.map((p) => p.truncated)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(view.result!.counts.addresses).toBe(2);
  });

  it('only accepts pages on the frontend, at most 20', () => {
    const base = 'https://www.example.com/blog';
    expect(parseCheckUrls(['', '  '], base)).toBeNull();
    expect(parseCheckUrls(['/a', ' https://www.example.com/b?x=1#y ', '/a'], base)).toEqual([
      'https://www.example.com/blog/a',
      'https://www.example.com/b?x=1',
    ]);
    expect(() =>
      parseCheckUrls(
        ['about', 'ftp://www.example.com/x', 'https://evil.example.org/', '//evil.example.org/x'],
        base,
      ),
    ).toThrow(
      expect.objectContaining({
        code: 'check_urls',
        details: {
          // Only absolute addresses and paths: `//host` is neither.
          invalid: ['about', 'ftp://www.example.com/x', '//evil.example.org/x'],
          foreign: ['https://evil.example.org/'],
        },
      }),
    );
    expect(() =>
      parseCheckUrls(
        Array.from({ length: 21 }, (_, i) => `/p${i}`),
        base,
      ),
    ).toThrow(expect.objectContaining({ code: 'check_urls', details: { tooMany: 20 } }));
  });

  it('runs one check at a time, records interrupted ones and keeps the last 20', async () => {
    const first = await startStorageCheck(db, jobs, {
      requester: { source: 'api', tokenId: '00000000-0000-4000-8000-000000000001', ip: null },
      lines: [],
      cmsOrigin: origin,
    });
    expect(first).toMatchObject({ status: 'queued', source: 'api', requestedBy: null });
    expect(await checkRunning(db)).toBe(true);
    expect((await status()).running).toBe(true);
    await expect(
      startStorageCheck(db, jobs, {
        requester: { source: 'admin', actor },
        lines: [],
        cmsOrigin: origin,
      }),
    ).rejects.toMatchObject({ code: 'check_running', details: { id: first.id } });

    // Without progress for 10 minutes it is interrupted, and a new one may start.
    await db
      .update(schema.storageChecks)
      .set({ updatedAt: new Date(Date.now() - CHECK_STALE_MS - 1_000) })
      .where(eq(schema.storageChecks.id, first.id));
    expect(await storageCheck(db, first.id)).toMatchObject({
      status: 'failed',
      error: 'interrupted',
    });
    expect(await checkRunning(db)).toBe(false);
    const second = await startStorageCheck(db, jobs, {
      requester: { source: 'admin', actor },
      lines: [],
      cmsOrigin: origin,
    });
    const [row] = await db
      .select()
      .from(schema.storageChecks)
      .where(eq(schema.storageChecks.id, first.id));
    expect(row).toMatchObject({ status: 'failed', error: 'interrupted' });
    expect(row!.finishedAt).not.toBeNull();
    // The old job finds its check taken over and does nothing.
    expect(await runOriginCheck(context(), { data: { checkId: first.id } })).toBe('skipped');

    // Superseded while running: it stops without writing a result.
    onResolve = async () => {
      onResolve = async () => {};
      await db.execute(sql`update storage_checks set status = 'failed', error = 'interrupted'
                            where id = ${second.id}`);
    };
    page('/site', `<img src="http://cdn.test:${port}/a.png">`);
    expect(await runOriginCheck(context(), { data: { checkId: second.id } })).toBe('superseded');
    expect((await storageCheck(db, second.id))?.result).toBeNull();

    for (let i = 0; i < 21; i++) {
      await db
        .update(schema.storageChecks)
        .set({ status: 'done', finishedAt: new Date() })
        .where(sql`status in ('queued', 'running')`);
      await startStorageCheck(db, jobs, {
        requester: { source: 'admin', actor },
        lines: [],
        cmsOrigin: origin,
      });
    }
    expect(await storageCheckHistory(db)).toHaveLength(20);
    const counted = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from storage_checks`,
    );
    expect(counted.rows[0]?.n).toBe(20);
    await db
      .update(schema.storageChecks)
      .set({ status: 'failed', error: 'interrupted', finishedAt: new Date() })
      .where(sql`status in ('queued', 'running')`);
  });

  it('checks at most 500 addresses, and skips the rest when time runs out', async () => {
    const many = Array.from(
      { length: CHECK_MAX_ADDRESSES + 10 },
      (_, i) => `<img src="http://cdn.test:${port}/m/${i}.png">`,
    ).join('');
    page('/site', many);
    const { view } = await check([], { runLimitMs: 0 });
    expect(view.status).toBe('done');
    expect(view.result!.addresses).toHaveLength(CHECK_MAX_ADDRESSES);
    expect(view.result!.counts).toMatchObject({
      addresses: CHECK_MAX_ADDRESSES + 10,
      other: CHECK_MAX_ADDRESSES + 10,
      skipped: CHECK_MAX_ADDRESSES + 10,
      unreachable: 0,
    });
    expect(view.result!.addresses[0]).toMatchObject({ error: 'skipped', method: null });

    const { view: full } = await check();
    expect(full.result!.counts).toMatchObject({ skipped: 10, unreachable: 0 });
    expect(full.checked).toBe(CHECK_MAX_ADDRESSES);
    const latest = await latestFinishedCheck(db);
    expect(latest).toMatchObject({ id: full.id, pages: 1, pagesFailed: 0 });
    expect(await storageCheck(db, 'latest')).toMatchObject({ id: full.id });
    expect(await storageCheck(db, 'not-a-uuid')).toBeNull();
  });
});
