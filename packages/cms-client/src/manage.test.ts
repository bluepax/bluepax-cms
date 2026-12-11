import { describe, expect, it } from 'vitest';
import type { FetchLike } from './client.ts';
import {
  CmsError,
  createManagementClient,
  managementRegistry,
  systemStatusSchema,
  worseStatus,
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
    disk: {
      status: 'ok',
      reasons: [],
      volumes: [{ uses: ['uploads', 'backups'], freeBytes: 5e10, totalBytes: 1e11 }],
    },
    webhooks: {
      status: 'ok',
      reasons: [],
      configured: true,
      last24h: { delivered: 3, failed: 0, pending: 0 },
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
    modules: { status: 'ok', reasons: [], enabled: ['api', 'media', 'site'] },
  },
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
