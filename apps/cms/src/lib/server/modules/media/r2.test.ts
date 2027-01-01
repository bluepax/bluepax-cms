import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { StorageError, type StorageDriver } from '@bluepax/storage';
import { createTestBucket, s3TestServer, type TestBucket } from '@bluepax/storage/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { exportInstanceConfig, initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { fetchChecked, type OutboundResult } from '../../security/outbound.ts';
import { saveRobots } from '../seo/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import {
  publicBaseUrl,
  R2_SETTINGS_KEY,
  r2Driver,
  readR2Settings,
  removeR2Settings,
  saveR2Settings,
  testR2Connection,
  type R2Input,
} from './r2.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';

describe('R2 public domain', () => {
  it('accepts https URLs without credentials, query or fragment', () => {
    expect(publicBaseUrl('https://media.example.com', false)).toBe('https://media.example.com');
    expect(publicBaseUrl('https://media.example.com///', false)).toBe('https://media.example.com');
    expect(publicBaseUrl('https://cdn.example.com/media/', false)).toBe(
      'https://cdn.example.com/media',
    );
    for (const bad of [
      'http://media.example.com',
      'ftp://media.example.com',
      'https://user:pw@media.example.com',
      'https://media.example.com/?a=1',
      'https://media.example.com/#x',
      'https://media.example.com/?',
      'media.example.com',
    ]) {
      expect(publicBaseUrl(bad, false), bad).toBeNull();
    }
  });

  it('accepts http only with the development endpoint', () => {
    expect(publicBaseUrl('http://127.0.0.1:7070/bluepax-dev', true)).toBe(
      'http://127.0.0.1:7070/bluepax-dev',
    );
  });
});

describe('checked outbound requests', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/hang') return;
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
        return;
      }
      if (req.url === '/large') {
        res.writeHead(200).end('x'.repeat(10_000));
        return;
      }
      res.writeHead(200, { 'x-robots-tag': ['noindex', 'nofollow'] }).end('hello');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const options = { allowPrivate: true, timeoutMs: 2000, maxBytes: 100 };

  it('reads the answer up to the limit, without following redirects', async () => {
    const ok = await fetchChecked(`${base}/`, options);
    expect(ok.ok && ok.response.status).toBe(200);
    expect(ok.ok && ok.response.body.toString()).toBe('hello');
    expect(ok.ok && ok.response.headers['x-robots-tag']).toBe('noindex, nofollow');

    const redirect = await fetchChecked(`${base}/redirect`, options);
    expect(redirect.ok && redirect.response.status).toBe(302);

    const large = await fetchChecked(`${base}/large`, options);
    expect(large.ok && large.response.body.length).toBe(100);
    expect(large.ok && large.response.truncated).toBe(true);
  });

  it('refuses private addresses unless allowed, and stops after the timeout', async () => {
    expect(await fetchChecked(`${base}/`, { ...options, allowPrivate: false })).toEqual({
      ok: false,
      error: 'address_not_allowed',
    });
    expect(await fetchChecked('file:///etc/passwd', options)).toEqual({
      ok: false,
      error: 'invalid_url',
    });
    const started = Date.now();
    expect(await fetchChecked(`${base}/hang`, { ...options, timeoutMs: 100 })).toEqual({
      ok: false,
      error: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

/** A driver that keeps objects in memory, with switches for failures. */
function memoryDriver(fail: { put?: boolean; get?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const driver: StorageDriver = {
    name: 'r2',
    async put(key, body) {
      if (fail.put) throw new StorageError('denied', 'AccessDenied', 403);
      objects.set(key, body as Uint8Array);
      return { key, size: (body as Uint8Array).length, modifiedAt: new Date() };
    },
    async get(key) {
      if (fail.get) throw new StorageError('lost', 'network', null);
      const body = objects.get(key);
      return body ? new Response(Buffer.from(body)).body : null;
    },
    stat: async () => null,
    exists: async (key) => objects.has(key),
    async delete(key) {
      objects.delete(key);
    },
    async *list() {},
    publicUrl: (key) => `https://media.example.com/${key}`,
  };
  return { driver, objects };
}

/** A public fetch answering with the object it was asked for. */
function publicFetch(objects: Map<string, Uint8Array>, headers: Record<string, string> = {}) {
  const calls: string[] = [];
  const fetchPublic = async (url: string): Promise<OutboundResult> => {
    calls.push(url);
    const body = objects.get(url.replace('https://media.example.com/', ''));
    return {
      ok: true,
      response: {
        status: body ? 200 : 404,
        headers,
        body: Buffer.from(body ?? new Uint8Array()),
        truncated: false,
      },
    };
  };
  return { fetchPublic, calls };
}

describe.skipIf(!baseUrl)('R2 settings', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string };
  const key = randomBytes(32);
  const input: R2Input = {
    accountId: ACCOUNT.toUpperCase(),
    jurisdiction: 'default',
    accessKeyId: 'AKID0123456789',
    secretAccessKey: 'the-first-secret',
    bucket: 'media',
    publicBaseUrl: 'https://media.example.com/',
  };

  async function row() {
    const [r] = await db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, R2_SETTINGS_KEY));
    return r?.value as Record<string, unknown> | undefined;
  }

  async function audits(action: string) {
    return (await listAudit(db, { limit: 200 })).filter((a) => a.action === action);
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'r2'), 4);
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

  it('checks every field and needs a Secret the first time', async () => {
    expect(await readR2Settings(db, key)).toBeNull();
    await expect(
      saveR2Settings(db, { ...input, secretAccessKey: ' ' }, actor, { key }),
    ).rejects.toMatchObject({ fields: ['secretAccessKey'] });
    const error = await saveR2Settings(
      db,
      {
        accountId: 'not-hex',
        jurisdiction: 'mars',
        accessKeyId: 'with space',
        secretAccessKey: 'has space',
        bucket: 'Bad_Bucket',
        publicBaseUrl: 'http://media.example.com',
      },
      actor,
      { key },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidInputError);
    expect((error as InvalidInputError).fields.sort()).toEqual([
      'accessKeyId',
      'accountId',
      'bucket',
      'jurisdiction',
      'publicBaseUrl',
    ]);
    // The Secret is checked once the other fields pass.
    await expect(
      saveR2Settings(db, { ...input, secretAccessKey: 'has space' }, actor, { key }),
    ).rejects.toMatchObject({ fields: ['secretAccessKey'] });
    expect(await row()).toBeUndefined();
  });

  it('stores the keys encrypted and never shows or audits them', async () => {
    const view = await saveR2Settings(db, input, actor, { key });
    expect(view).toMatchObject({
      accountId: ACCOUNT,
      jurisdiction: 'default',
      accessKeyId: 'AKID0123456789',
      bucket: 'media',
      publicBaseUrl: 'https://media.example.com',
      lastTest: null,
      tested: false,
    });
    expect(view).not.toHaveProperty('secretAccessKey');
    const stored = JSON.stringify(await row());
    expect(stored).not.toContain('AKID0123456789');
    expect(stored).not.toContain('the-first-secret');
    const [entry] = await audits('media.r2_update');
    expect(entry!.details).toMatchObject({
      bucket: { from: null, to: 'media' },
      accessKeyId: 'changed',
      secretAccessKey: 'changed',
    });
    expect(JSON.stringify(entry)).not.toContain('AKID0123456789');
    expect(JSON.stringify(entry)).not.toContain('the-first-secret');

    // The credentials stay out of the instance configuration and its export.
    expect(JSON.stringify(await exportInstanceConfig(db))).not.toContain('media.example.com');
  });

  it('starts a new revision only when a value changes, keeping an empty Secret', async () => {
    const first = (await readR2Settings(db, key))!;
    const same = await saveR2Settings(db, { ...input, secretAccessKey: '' }, actor, { key });
    expect(same.revision).toBe(first.revision);
    expect(await audits('media.r2_update')).toHaveLength(1);

    const moved = await saveR2Settings(
      db,
      { ...input, bucket: 'media-eu', jurisdiction: 'eu', secretAccessKey: '' },
      actor,
      { key },
    );
    expect(moved.revision).not.toBe(first.revision);
    const [entry] = await audits('media.r2_update');
    expect(entry!.details).toEqual({
      jurisdiction: { from: 'default', to: 'eu' },
      bucket: { from: 'media', to: 'media-eu' },
      accessKeyId: 'kept',
      secretAccessKey: 'kept',
    });

    // The driver uses the Secret saved first, at the endpoint of the jurisdiction.
    const requests: { url: string; authorization: string | null }[] = [];
    const driver = (await r2Driver(db, {
      key,
      retries: 0,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          authorization: new Headers(init?.headers).get('authorization'),
        });
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    }))!;
    expect(driver.publicUrl('2026/12/a.png')).toBe('https://media.example.com/2026/12/a.png');
    expect(await driver.exists('2026/12/a.png')).toBe(false);
    expect(requests[0]!.url).toBe(
      `https://${ACCOUNT}.eu.r2.cloudflarestorage.com/media-eu/2026/12/a.png`,
    );
    expect(requests[0]!.authorization).toContain('Credential=AKID0123456789/');

    const secret = await saveR2Settings(
      db,
      { ...input, bucket: 'media-eu', jurisdiction: 'eu', secretAccessKey: 'a-new-secret' },
      actor,
      { key },
    );
    expect(secret.revision).not.toBe(moved.revision);
    expect((await audits('media.r2_update'))[0]!.details).toEqual({
      accessKeyId: 'kept',
      secretAccessKey: 'changed',
    });
    await saveR2Settings(db, input, actor, { key });
  });

  it('tests the connection in four steps and keeps the result for the revision', async () => {
    const { driver, objects } = memoryDriver();
    // The site may be indexed, so the public domain must not say otherwise.
    const { fetchPublic, calls } = publicFetch(objects);
    const result = (await testR2Connection(db, actor, { key, driver, fetchPublic }))!;
    expect(result.status).toBe('passed');
    expect(result.steps).toEqual([
      { step: 'write', status: 'ok' },
      { step: 'read', status: 'ok' },
      { step: 'public', status: 'ok' },
      { step: 'delete', status: 'ok' },
    ]);
    expect(calls[0]).toMatch(
      /^https:\/\/media\.example\.com\/_bluepax\/connection-test\/[0-9a-f-]{36}\.txt$/,
    );
    expect(objects.size).toBe(0);
    const view = (await readR2Settings(db, key))!;
    expect(view.lastTest).toEqual(result);
    expect(view.tested).toBe(true);
    expect((await audits('media.r2_test'))[0]!.details).toMatchObject({ status: 'passed' });

    // A change of the values makes the result stale.
    await saveR2Settings(db, { ...input, bucket: 'media-two', secretAccessKey: '' }, actor, {
      key,
    });
    expect((await readR2Settings(db, key))!.tested).toBe(false);
    await saveR2Settings(db, { ...input, secretAccessKey: '' }, actor, { key });
  });

  it('warns when the robots header of the domain is not what the indexing switch says', async () => {
    const publicStep = async (headers: Record<string, string>) => {
      const { driver, objects } = memoryDriver();
      const { fetchPublic } = publicFetch(objects, headers);
      const result = (await testR2Connection(db, actor, { key, driver, fetchPublic }))!;
      return [result.status, result.steps[2]!.code];
    };
    const index = (value: boolean) =>
      saveRobots(db, { index: value, blockedAiCrawlers: [], extra: '' }, actor);
    // docs/adr/0086: the site is open, its images on R2 are not.
    for (const tag of ['noindex', 'NoIndex, nofollow', 'none', 'googlebot: noindex']) {
      expect(await publicStep({ 'x-robots-tag': tag }), tag).toEqual(['warning', 'robots_header']);
    }
    for (const tag of [undefined, 'all', 'nofollow']) {
      expect(await publicStep(tag ? { 'x-robots-tag': tag } : {})).toEqual(['passed', undefined]);
    }
    await index(false);
    expect(await publicStep({ 'x-robots-tag': 'noindex' })).toEqual(['passed', undefined]);
    expect(await publicStep({})).toEqual(['warning', 'no_robots_header']);
    await index(true);
  });

  it('fails with the reason of a step; a warning does not', async () => {
    const warning = memoryDriver();
    await testR2Connection(db, actor, {
      key,
      driver: warning.driver,
      fetchPublic: publicFetch(warning.objects, { 'x-robots-tag': 'noindex' }).fetchPublic,
    });
    expect((await readR2Settings(db, key))!.tested).toBe(true);

    const wrongDomain = memoryDriver();
    const notFound = (await testR2Connection(db, actor, {
      key,
      driver: wrongDomain.driver,
      fetchPublic: publicFetch(new Map()).fetchPublic,
    }))!;
    expect(notFound.status).toBe('failed');
    expect(notFound.steps.map((s) => [s.step, s.status, s.code])).toEqual([
      ['write', 'ok', undefined],
      ['read', 'ok', undefined],
      ['public', 'failed', 'http_404'],
      ['delete', 'ok', undefined],
    ]);
    expect(wrongDomain.objects.size).toBe(0);
    expect((await readR2Settings(db, key))!.tested).toBe(false);

    const denied = memoryDriver({ put: true });
    const failed = (await testR2Connection(db, actor, {
      key,
      driver: denied.driver,
      fetchPublic: async () => {
        throw new Error('must not be called');
      },
    }))!;
    expect(failed.steps).toEqual([
      { step: 'write', status: 'failed', code: 'AccessDenied' },
      { step: 'read', status: 'skipped' },
      { step: 'public', status: 'skipped' },
      { step: 'delete', status: 'skipped' },
    ]);

    const lost = memoryDriver({ get: true });
    const unread = (await testR2Connection(db, actor, {
      key,
      driver: lost.driver,
      fetchPublic: publicFetch(lost.objects, { 'x-robots-tag': 'noindex' }).fetchPublic,
    }))!;
    expect(unread.steps[1]).toEqual({ step: 'read', status: 'failed', code: 'network' });
    expect(unread.steps[3]).toEqual({ step: 'delete', status: 'ok' });
  });

  it('removes the settings once, with an audit entry', async () => {
    await removeR2Settings(db, actor);
    await removeR2Settings(db, actor);
    expect(await row()).toBeUndefined();
    expect(await readR2Settings(db, key)).toBeNull();
    expect(await audits('media.r2_remove')).toHaveLength(1);
    expect(await testR2Connection(db, actor, { key })).toBeNull();
  });

  // Against the S3 emulator, with the real driver and public request (docs/adr/0027).
  const s3 = s3TestServer();

  describe.skipIf(!s3)('on the S3 emulator', () => {
    let bucket: TestBucket;

    beforeAll(async () => {
      bucket = await createTestBucket(s3!, 'cms');
    });

    afterAll(async () => {
      await bucket?.remove();
    });

    it('passes: the emulator sends no X-Robots-Tag and the site may be indexed', async () => {
      const endpoint = s3!.endpoint;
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
      const result = (await testR2Connection(db, actor, { key, endpoint }))!;
      expect(result.steps).toEqual([
        { step: 'write', status: 'ok' },
        { step: 'read', status: 'ok' },
        { step: 'public', status: 'ok' },
        { step: 'delete', status: 'ok' },
      ]);
      const left: string[] = [];
      for await (const o of (await r2Driver(db, { key, endpoint }))!.list()) left.push(o.key);
      expect(left).toEqual([]);

      // Without the development endpoint a private public domain is refused.
      const refused = (await testR2Connection(db, actor, {
        key,
        endpoint,
        fetchPublic: (url, o) => fetchChecked(url, { ...o, allowPrivate: false }),
      }))!;
      expect(refused.steps[2]).toEqual({
        step: 'public',
        status: 'failed',
        code: 'address_not_allowed',
      });

      await saveR2Settings(
        db,
        {
          accountId: ACCOUNT,
          jurisdiction: 'default',
          accessKeyId: s3!.accessKeyId,
          secretAccessKey: 'wrong-secret',
          bucket: bucket.name,
          publicBaseUrl: bucket.publicBaseUrl,
        },
        actor,
        { key, endpoint },
      );
      const wrong = (await testR2Connection(db, actor, { key, endpoint }))!;
      expect(wrong.steps[0]).toEqual({
        step: 'write',
        status: 'failed',
        code: 'SignatureDoesNotMatch',
      });
      await removeR2Settings(db, actor);
    });
  });
});
