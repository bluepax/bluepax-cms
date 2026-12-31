import { describe, expect, it } from 'vitest';
import type { FetchLike } from './client.ts';
import {
  CmsError,
  createManagementClient,
  managedItemSchema,
  managedPageSchema,
  managedPostSchema,
  managementRegistry,
  storageCheckSchema,
  systemStatusSchema,
  worseStatus,
  type StorageCheck,
  type SystemStatus,
} from './manage.ts';

const BASE = 'https://cms.example.test/';
const API = 'https://cms.example.test/api/manage/v1';
const TOKEN = 'bpxm_test-token';

const status: SystemStatus = {
  status: 'warn',
  checkedAt: '2026-12-09T10:00:00.000Z',
  version: '1.0.0',
  build: 52,
  commit: 'abc1234',
  checks: {
    database: { status: 'ok', reasons: [], latencyMs: 1.2 },
    worker: {
      status: 'ok',
      reasons: [],
      workers: [
        {
          name: 'worker',
          host: 'cms-1',
          pid: 7,
          queues: ['backup', 'cleanup', 'publish', 'webhook'],
          startedAt: '2026-12-09T08:00:00.000Z',
          heartbeatAt: '2026-12-09T09:59:40.000Z',
        },
      ],
      lastHeartbeatAt: '2026-12-09T09:59:40.000Z',
    },
    queues: {
      status: 'warn',
      reasons: ['failed_jobs'],
      queues: [{ name: 'webhook', due: 0, oldestDueAt: null, failed: 2, served: true }],
      failedSchedules: 0,
    },
    backups: {
      status: 'ok',
      reasons: [],
      lastSuccess: { finishedAt: '2026-12-09T03:00:05.000Z', file: 'daily.dump', bytes: 1024 },
      lastFailure: null,
    },
    offsite: {
      status: 'ok',
      reasons: [],
      enabled: true,
      bucket: 'bluepax-backups',
      newest: { file: 'daily-20261209-030000Z.dump', takenAt: '2026-12-09T03:00:00.000Z' },
      lastSuccess: { finishedAt: '2026-12-09T03:00:20.000Z', uploaded: 1 },
      lastFailure: null,
    },
    disk: {
      status: 'ok',
      reasons: [],
      volumes: [{ uses: ['uploads', 'backups'], freeBytes: 5e10, totalBytes: 1e11 }],
    },
    mail: {
      status: 'ok',
      reasons: [],
      configured: true,
      last24h: { sent: 1, failed: 0, pending: 0 },
    },
    webhooks: {
      status: 'ok',
      reasons: [],
      configured: true,
      last24h: { delivered: 3, failed: 0, pending: 0 },
      inquiries: { addresses: 1, last24h: { delivered: 2, failed: 0, pending: 0 } },
    },
    storageSync: {
      status: 'ok',
      reasons: ['backfilling'],
      mode: 'mirror',
      paused: false,
      pending: 12,
      failed: 0,
      oldestPendingAt: '2026-12-09T09:58:00.000Z',
      lastSyncedAt: '2026-12-09T09:59:58.000Z',
      backfill: { total: 40, synced: 28, completedAt: null },
      origin: 'local',
      verification: null,
    },
    originCheck: {
      status: 'warn',
      reasons: ['mismatch'],
      running: false,
      latest: {
        id: '7d3c1f9e-2b4a-4c8d-9e6f-0a1b2c3d4e5f',
        at: '2026-12-09T09:30:00.000Z',
        status: 'done',
        origin: 'r2',
        pages: 3,
        pagesFailed: 0,
        error: null,
        counts: {
          addresses: 12,
          local: 2,
          proxied: 0,
          r2: 9,
          other: 1,
          mismatch: 1,
          unreachable: 0,
          stale: 0,
          skipped: 0,
        },
      },
    },
    dataSources: {
      status: 'warn',
      reasons: ['sync_failed'],
      sources: [
        {
          key: 'gsc',
          status: 'warn',
          reasons: ['sync_failed'],
          lastSuccessAt: '2026-12-08T03:10:00.000Z',
          lastAttemptAt: '2026-12-09T03:10:00.000Z',
          error: 'quota_exceeded',
        },
      ],
    },
    aiProviders: {
      status: 'warn',
      reasons: ['default_untested', 'cost_limit'],
      providers: 2,
      defaults: { writing: true, translation: false },
      spentUsd: 20.01,
      limitUsd: 20,
    },
    modules: { status: 'ok', reasons: [], enabled: ['api', 'media', 'site'] },
    clientAddress: {
      status: 'ok',
      reasons: [],
      viaCloudflare: true,
      address: '203.0.113.7',
      ranges: { source: 'official', updatedAt: '2026-12-09T03:00:00.000Z', count: 115 },
    },
  },
};

const check: StorageCheck = {
  id: '7d3c1f9e-2b4a-4c8d-9e6f-0a1b2c3d4e5f',
  status: 'queued',
  source: 'api',
  urls: ['https://www.example.test/about'],
  phase: null,
  total: null,
  checked: 0,
  error: null,
  createdAt: '2026-12-09T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  basis: null,
  counts: null,
  pages: null,
  addresses: null,
};

function respond(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers as Record<string, string>) },
  });
}

function recording(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return answer();
  };
  return { fetch, calls };
}

describe('the Management contract', () => {
  it('describes a system status and keeps its schemas out of the global registry', () => {
    expect(systemStatusSchema.parse(status)).toEqual(status);
    expect(managementRegistry.get(systemStatusSchema)).toEqual({ id: 'SystemStatus' });
    expect(() =>
      systemStatusSchema.parse({ ...status, checks: { ...status.checks, database: {} } }),
    ).toThrow();
  });

  it('gives the AI state of every language version of pages, posts and catalog items', () => {
    // An `ai` version without `aiReviewedAt` is an unreviewed AI draft (docs/adr/0081).
    for (const schema of [managedPageSchema, managedPostSchema, managedItemSchema]) {
      const version = schema.shape.translations.element;
      expect(version.shape.source.options).toEqual(['manual', 'ai']);
      expect(version.shape.aiReviewedAt.safeParse(null).success).toBe(true);
      expect(version.shape.aiReviewedAt.safeParse('2026-12-30T08:00:00.000Z').success).toBe(true);
      expect(version.shape.aiReviewedAt.safeParse(undefined).success).toBe(false);
    }
  });

  it('orders the states from ok to fail', () => {
    expect(worseStatus('ok', 'warn')).toBe('warn');
    expect(worseStatus('fail', 'warn')).toBe('fail');
    expect(worseStatus('ok', 'ok')).toBe('ok');
  });
});

describe('createManagementClient', () => {
  it('asks for the system status with the token and never caches it', async () => {
    const { fetch, calls } = recording(() => respond(status));
    const client = createManagementClient({ baseUrl: BASE, token: ` ${TOKEN} `, fetch });
    expect(client.apiUrl).toBe(API);
    await expect(client.getSystemStatus()).resolves.toEqual(status);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${API}/system/status`);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    expect(calls[0]!.init.headers).not.toHaveProperty('If-None-Match');
  });

  it('starts an origin check with a JSON body and reads it back', async () => {
    expect(storageCheckSchema.parse(check)).toEqual(check);
    const { fetch, calls } = recording(() => respond(check, { status: 202 }));
    const client = createManagementClient({ baseUrl: BASE, token: TOKEN, fetch });
    await expect(client.startStorageCheck(['/about'])).resolves.toEqual(check);
    await client.startStorageCheck();
    await client.getStorageCheck('latest');
    await client.getStorageCheck('a/b');
    expect(calls.map((c) => [c.init.method, c.url, c.init.body])).toEqual([
      ['POST', `${API}/storage/check`, '{"urls":["/about"]}'],
      ['POST', `${API}/storage/check`, '{}'],
      ['GET', `${API}/storage/checks/latest`, undefined],
      ['GET', `${API}/storage/checks/a%2Fb`, undefined],
    ]);
    expect(calls[0]!.init.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    });
    expect(calls[2]!.init.headers).not.toHaveProperty('Content-Type');

    const busy = createManagementClient({
      baseUrl: BASE,
      token: TOKEN,
      fetch: recording(() =>
        respond(
          { error: { code: 'check_running', message: 'busy', details: { id: check.id } } },
          { status: 409 },
        ),
      ).fetch,
    });
    await expect(busy.startStorageCheck()).rejects.toMatchObject({
      code: 'check_running',
      status: 409,
    });
  });

  it('reads content and inquiries with the query parameters given', async () => {
    const empty = { items: [], page: 1, pageSize: 20, total: 0 };
    const { fetch, calls } = recording(() => Response.json(empty));
    const client = createManagementClient({ baseUrl: BASE, token: TOKEN, fetch });
    await client.listPages();
    await client.listPages({
      locale: 'zh-CN',
      status: 'scheduled',
      q: 'a&b',
      page: 2,
      pageSize: 50,
    });
    await client.listPosts({ q: '' });
    await client.listCatalogItems({ type: 'products', status: 'missing' });
    await client.searchContent({ q: 'pump 泵', type: ['page', 'catalog_item'], locale: 'en' });
    await client.listInquiries({ status: 'all', assignee: 'none', from: '2026-12-01' });
    await client.getPage('a/b');
    await client.getPost('id-1');
    await client.getCatalogItem('id-2');
    await client.getInquiry('id-3');
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/pages`,
      `${API}/pages?locale=zh-CN&status=scheduled&q=a%26b&page=2&pageSize=50`,
      `${API}/posts`,
      `${API}/catalog/items?type=products&status=missing`,
      `${API}/search?q=pump+%E6%B3%B5&type=page%2Ccatalog_item&locale=en`,
      `${API}/inquiries?status=all&assignee=none&from=2026-12-01`,
      `${API}/pages/a%2Fb`,
      `${API}/posts/id-1`,
      `${API}/catalog/items/id-2`,
      `${API}/inquiries/id-3`,
    ]);
    for (const call of calls) {
      expect(new Headers(call.init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(call.init.method).toBe('GET');
    }
  });

  it('registers the content and inquiry schemas for the OpenAPI document', () => {
    for (const id of [
      'ManagedPage',
      'ManagedPageList',
      'ManagedPost',
      'ManagedPostList',
      'ManagedCatalogItem',
      'ManagedCatalogItemList',
      'ManagedSearch',
      'ManagedInquiry',
      'ManagedInquiryList',
    ]) {
      expect([...managementRegistry._idmap.keys()]).toContain(id);
    }
  });

  it('fetches the OpenAPI document without the token', async () => {
    const { fetch, calls } = recording(() => respond({ openapi: '3.1.0' }));
    const client = createManagementClient({ baseUrl: BASE, token: TOKEN, fetch });
    await expect(client.getOpenApi()).resolves.toEqual({ openapi: '3.1.0' });
    expect(calls[0]!.url).toBe(`${API}/openapi.json`);
    expect(calls[0]!.init.headers).not.toHaveProperty('Authorization');
  });

  it('turns API errors, a lost connection and a timeout into CmsError', async () => {
    const unauthorized = createManagementClient({
      baseUrl: BASE,
      token: TOKEN,
      fetch: recording(() =>
        respond({ error: { code: 'invalid_token', message: 'no' } }, { status: 401 }),
      ).fetch,
    });
    await expect(unauthorized.getSystemStatus()).rejects.toMatchObject({
      kind: 'unauthorized',
      code: 'invalid_token',
      status: 401,
    });
    const down = createManagementClient({
      baseUrl: BASE,
      token: TOKEN,
      fetch: recording(() =>
        respond({ error: { code: 'unavailable', message: 'db' } }, { status: 503 }),
      ).fetch,
    });
    await expect(down.getSystemStatus()).rejects.toMatchObject({
      kind: 'server',
      code: 'unavailable',
    });
    const offline = createManagementClient({
      baseUrl: BASE,
      token: TOKEN,
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    const error = await offline.getSystemStatus().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CmsError);
    expect(error).toMatchObject({ kind: 'network', status: 0 });
    const slow = createManagementClient({
      baseUrl: BASE,
      token: TOKEN,
      timeout: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        ),
    });
    await expect(slow.getSystemStatus()).rejects.toMatchObject({ kind: 'timeout' });
    const html = createManagementClient({
      baseUrl: BASE,
      token: TOKEN,
      fetch: recording(() => new Response('<html>')).fetch,
    });
    await expect(html.getSystemStatus()).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('needs a token and an http(s) URL', () => {
    expect(() => createManagementClient({ baseUrl: BASE, token: ' ' })).toThrow(TypeError);
    expect(() => createManagementClient({ baseUrl: 'ftp://cms', token: TOKEN })).toThrow(TypeError);
    expect(() => createManagementClient({ baseUrl: BASE, token: TOKEN, timeout: -1 })).toThrow(
      RangeError,
    );
  });
});
