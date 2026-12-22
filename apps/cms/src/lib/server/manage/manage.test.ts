// The Management API (docs/spec/README.md chapter 19, "Management API"; docs/adr/0025): its
// tokens, authentication, scopes, rate limit, the refusal of other origins, its endpoints and its
// OpenAPI document, against a real database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DELIVERY_API_PREFIX, DELIVERY_ENDPOINTS } from '@bluepax/cms-client';
import { errorSchema } from '@bluepax/cms-client/contract';
import {
  MANAGEMENT_API_PREFIX,
  MANAGEMENT_ENDPOINTS,
  managementErrorSchema,
  storageCheckSchema,
  systemStatusSchema,
} from '@bluepax/cms-client/manage';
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
import { createLocalDriver } from '@bluepax/storage';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { listAudit } from '../audit.ts';
import { handleDeliveryRequest } from '../delivery/http.ts';
import { openApiDocument } from '../delivery/openapi.ts';
import { initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { issueToken, listTokens, MAX_ACTIVE_TOKENS, revokeToken } from '../modules/api/tokens.ts';
import { InvalidInputError } from '../modules/site/values.ts';
import { sha256Hex } from '../security/crypto.ts';
import { SlidingWindowLimiter } from '../security/rate-limit.ts';
import { systemStatus } from '../system/status.ts';
import { handleManageRequest, MANAGEMENT_PREFIX, type ManageDeps } from './http.ts';
import { manageOpenApiDocument } from './openapi.ts';
import { MANAGE_OPERATIONS } from './operations.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);

const CMS = 'https://cms.example.com';
const config = configFromPreset({
  type: 'blog',
  name: 'Example Blog',
  contentLanguages: ['en'],
  primaryLanguage: 'en',
  adminLocale: 'en',
  frontendBaseUrl: 'https://www.example.com',
});

describe('@bluepax/cms-client/manage', () => {
  it('calls every Management operation with its path', () => {
    expect(MANAGEMENT_API_PREFIX).toBe(MANAGEMENT_PREFIX);
    const served = Object.fromEntries(
      MANAGE_OPERATIONS.map((op) => [
        op.operationId,
        { method: op.method, path: op.path, scope: op.scope },
      ]),
    );
    const called = Object.fromEntries(
      Object.entries(MANAGEMENT_ENDPOINTS).map(([id, endpoint]) => [
        id,
        { method: endpoint.method, path: endpoint.path, scope: endpoint.scope },
      ]),
    );
    expect(called).toEqual(served);
  });
});

describe.skipIf(!baseUrl)('management api', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string };
  let token: string;
  const sent: { name: string; data: unknown }[] = [];

  const deps = (extra: Partial<ManageDeps> = {}): ManageDeps => ({
    db,
    origin: CMS,
    clientIp: '203.0.113.9',
    jobs: {
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return 'job';
      },
    },
    systemStatus: () =>
      systemStatus({
        db,
        jobs: { instances: async () => [], queueHealth: async () => [] },
        registry,
        uploadsDir: '/tmp',
        backupsDir: undefined,
        build: { version: '1.0.0', build: 7, commit: 'abc1234' },
      }),
    ...extra,
  });

  async function call(
    path: string,
    init: {
      token?: string | null;
      headers?: Record<string, string>;
      method?: string;
      body?: string;
    } = {},
    extra: Partial<ManageDeps> = {},
  ) {
    const headers: Record<string, string> = { ...init.headers };
    const bearer = init.token === undefined ? token : init.token;
    if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
    const response = await handleManageRequest(
      new Request(`${CMS}${MANAGEMENT_PREFIX}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body,
      }),
      deps(extra),
    );
    const text = await response.text();
    return { response, status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** The body must match the contract schema and carry nothing it does not describe. */
  function described<S extends z.ZodType>(contract: S, body: unknown): z.output<S> {
    const parsed = contract.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  async function errorOf(
    path: string,
    init?: Parameters<typeof call>[1],
    extra?: Partial<ManageDeps>,
  ) {
    const { status, body } = await call(path, init, extra);
    return { status, code: described(managementErrorSchema, body).error.code };
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'manage'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    actor = { id: adminId!, ip: '203.0.113.7' };
    token = (
      await issueToken(db, 'management', { name: 'monitoring', scopes: ['system:read'] }, actor)
    ).token;
  }, 60_000); // Every migration set, on a busy database server.

  afterAll(async () => {
    await pool?.end();
  });

  describe('tokens', () => {
    it('issues bpxm_ tokens kept as a hash, listed apart from Delivery Tokens', async () => {
      const { token: issued, id } = await issueToken(
        db,
        'management',
        { name: 'ops', scopes: ['system:read'], expiresInDays: 90 },
        actor,
      );
      expect(issued).toMatch(/^bpxm_[\w-]{43}$/);
      const [row] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, id));
      expect(row).toMatchObject({ kind: 'management', prefix: issued.slice(0, 11) });
      expect(JSON.stringify(row)).not.toContain(issued);
      expect((await listTokens(db, 'management')).map((t) => t.id)).toContain(id);
      expect((await listTokens(db, 'delivery')).map((t) => t.id)).not.toContain(id);
      // Revoking through the other kind finds nothing.
      await expect(revokeToken(db, 'delivery', id, actor)).rejects.toBeInstanceOf(
        InvalidInputError,
      );
      await revokeToken(db, 'management', id, actor);
      expect((await call('/system/status', { token: issued })).status).toBe(401);
      const audit = await listAudit(db, { limit: 10 });
      const entries = audit.filter((a) => a.targetId === id);
      expect(entries.map((a) => [a.action, (a.details as { kind?: string }).kind])).toEqual(
        expect.arrayContaining([
          ['api.token_issue', 'management'],
          ['api.token_revoke', 'management'],
        ]),
      );
      expect(JSON.stringify(audit)).not.toContain(issued);
    });

    it('refuses Delivery scopes and counts the ten active tokens per kind', async () => {
      await expect(
        issueToken(db, 'management', { name: 'x', scopes: ['delivery:read' as never] }, actor),
      ).rejects.toBeInstanceOf(InvalidInputError);
      await expect(
        issueToken(db, 'management', { name: 'x', scopes: [] }, actor),
      ).rejects.toBeInstanceOf(InvalidInputError);
      await issueToken(db, 'delivery', { name: 'frontend', scopes: ['delivery:read'] }, actor);
      const active = (await listTokens(db, 'management')).filter(
        (t) => t.status === 'active',
      ).length;
      const made: string[] = [];
      for (let i = active; i < MAX_ACTIVE_TOKENS; i++) {
        made.push(
          (await issueToken(db, 'management', { name: `m${i}`, scopes: ['system:read'] }, actor))
            .id,
        );
      }
      await expect(
        issueToken(db, 'management', { name: 'one more', scopes: ['system:read'] }, actor),
      ).rejects.toMatchObject({ reason: 'too_many_tokens' });
      // The Delivery Tokens have their own ten.
      const delivery = await issueToken(
        db,
        'delivery',
        { name: 'frontend 2', scopes: ['delivery:read'] },
        actor,
      );
      await revokeToken(db, 'delivery', delivery.id, actor);
      for (const id of made) await revokeToken(db, 'management', id, actor);
    });
  });

  describe('authentication, scopes, limits and origins', () => {
    it('needs a valid Management Token; a Delivery Token is unknown here and the other way round', async () => {
      expect(await errorOf('/system/status', { token: null })).toEqual({
        status: 401,
        code: 'unauthorized',
      });
      expect(await errorOf('/system/status', { token: 'bpxm_nope' })).toEqual({
        status: 401,
        code: 'invalid_token',
      });
      expect(
        await errorOf('/system/status', { headers: { authorization: 'Basic abc' }, token: null }),
      ).toEqual({ status: 401, code: 'invalid_token' });
      const delivery = (
        await issueToken(db, 'delivery', { name: 'frontend 3', scopes: ['delivery:read'] }, actor)
      ).token;
      expect(await errorOf('/system/status', { token: delivery })).toEqual({
        status: 401,
        code: 'invalid_token',
      });
      const viaDelivery = await handleDeliveryRequest(
        new Request(`${CMS}${DELIVERY_API_PREFIX}${DELIVERY_ENDPOINTS.getSite.path}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
        {
          db,
          storage: createLocalDriver({ root: '/tmp', publicBaseUrl: '/uploads' }),
          registry,
          origin: CMS,
          clientIp: '203.0.113.10',
          previewSecret: async () => null,
        },
      );
      expect(viaDelivery.status).toBe(401);
      expect(errorSchema.parse(await viaDelivery.json()).error.code).toBe('invalid_token');

      const expiring = await issueToken(
        db,
        'management',
        { name: 'short', scopes: ['system:read'], expiresInDays: 30 },
        actor,
      );
      const later = new Date(Date.now() + 31 * 86_400_000);
      expect((await call('/system/status', { token: expiring.token }, { now: later })).status).toBe(
        401,
      );
      expect((await call('/system/status', { token: expiring.token })).status).toBe(200);
      await revokeToken(db, 'management', expiring.id, actor);
    });

    it('needs the scope of the endpoint', async () => {
      // A token from a later version with another scope only.
      const other = `bpxm_${randomUUID()}`;
      await db.insert(schema.apiTokens).values({
        kind: 'management',
        name: 'content only',
        prefix: other.slice(0, 11),
        tokenHash: sha256Hex(other),
        scopes: ['content:read'],
        createdBy: actor.id,
      });
      expect(await errorOf('/system/status', { token: other })).toEqual({
        status: 403,
        code: 'insufficient_scope',
      });
    });

    it('limits requests per token and unknown tokens per address', async () => {
      const limiters = {
        token: new SlidingWindowLimiter(2, 60_000),
        invalid: new SlidingWindowLimiter(1, 60_000),
      };
      const first = await call('/system/status', {}, { limiters });
      expect(first.response.headers.get('x-ratelimit-limit')).toBe('2');
      expect(first.response.headers.get('x-ratelimit-remaining')).toBe('1');
      expect((await call('/system/status', {}, { limiters })).status).toBe(200);
      const limited = await call('/system/status', {}, { limiters });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('rate_limited');
      expect(Number(limited.response.headers.get('retry-after'))).toBeGreaterThan(0);
      expect((await call('/system/status', { token: 'bpxm_bad' }, { limiters })).status).toBe(401);
      expect((await call('/system/status', { token: 'bpxm_bad' }, { limiters })).status).toBe(429);
    });

    it('refuses browsers of other origins and sends no CORS headers', async () => {
      for (const origin of ['https://evil.example.net', 'https://www.example.com']) {
        const refused = await call('/system/status', { headers: { origin } });
        expect(refused.status).toBe(403);
        expect(refused.body.error.code).toBe('origin_not_allowed');
        expect(refused.response.headers.get('access-control-allow-origin')).toBeNull();
      }
      const preflight = await call('/system/status', {
        method: 'OPTIONS',
        token: null,
        headers: { origin: 'https://www.example.com' },
      });
      expect(preflight.status).toBe(403);
      // The CMS's own pages (the console on "接入与 API") may call it.
      const own = await call('/system/status', { headers: { origin: CMS } });
      expect(own.status).toBe(200);
      expect(own.response.headers.get('access-control-allow-origin')).toBeNull();
    });

    it('has no endpoint that changes settings, robots or verification tags', async () => {
      for (const path of [
        '/site',
        '/settings',
        '/site/settings',
        '/seo/robots',
        '/seo/verification',
        '/content/pages',
        '/system',
      ]) {
        for (const method of ['GET', 'PUT', 'PATCH', 'POST', 'DELETE']) {
          expect(await errorOf(path, { method }), `${method} ${path}`).toEqual({
            status: 404,
            code: 'not_found',
          });
        }
      }
      for (const method of ['PUT', 'PATCH', 'POST', 'DELETE']) {
        const wrong = await call('/system/status', { method });
        expect(wrong.status, method).toBe(405);
        expect(wrong.response.headers.get('allow')).toBe('GET, HEAD');
      }
    });
  });

  describe('endpoints', () => {
    it('serves the system status as the contract describes it, never cached', async () => {
      const { status, body, response } = await call('/system/status');
      expect(status).toBe(200);
      const parsed = described(systemStatusSchema, body);
      expect(parsed).toMatchObject({ version: '1.0.0', build: 7, commit: 'abc1234' });
      // No worker in this test: the status says so, and the request still succeeds.
      expect(parsed.status).toBe('fail');
      expect(parsed.checks.worker.reasons).toEqual(['no_worker']);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('etag')).toBeNull();
      const head = await call('/system/status', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
    });

    it('answers 503 when the database cannot be reached', async () => {
      const down = createPool('postgres://bluepax:bluepax@127.0.0.1:1/none', 1);
      try {
        const result = await call('/system/status', {}, { db: createDatabase(down) });
        expect(result.status).toBe(503);
        expect(described(managementErrorSchema, result.body).error.code).toBe('unavailable');
      } finally {
        await down.end();
      }
    });

    it('starts origin checks of the frontend and reads them with the storage:check scope', async () => {
      // A token with system:read only may not.
      expect(await errorOf('/storage/check', { method: 'POST' })).toEqual({
        status: 403,
        code: 'insufficient_scope',
      });
      const checker = await issueToken(
        db,
        'management',
        { name: 'checks', scopes: ['storage:check'] },
        actor,
      );
      const as = { token: checker.token };
      const post = (body?: string) =>
        call('/storage/check', {
          ...as,
          method: 'POST',
          body,
          headers: { 'content-type': 'application/json' },
        });

      const tooLarge = JSON.stringify({ urls: [`/${'a'.repeat(70_000)}`] });
      for (const body of ['not json', '[]', '{"urls":"/about"}', '{"urls":[1]}', tooLarge]) {
        const refused = await post(body);
        expect(refused.status, body).toBe(400);
        expect(described(managementErrorSchema, refused.body).error.code).toBe('invalid_body');
      }
      const foreign = await post(JSON.stringify({ urls: ['/about', 'https://evil.example.org/'] }));
      expect(foreign.status).toBe(400);
      expect(described(managementErrorSchema, foreign.body).error).toMatchObject({
        code: 'check_urls',
        details: { foreign: ['https://evil.example.org/'] },
      });

      const started = await post(JSON.stringify({ urls: ['/about'] }));
      expect(started.status).toBe(202);
      const check = described(storageCheckSchema, started.body);
      expect(check).toMatchObject({
        status: 'queued',
        source: 'api',
        urls: ['https://www.example.com/about'],
        error: null,
        basis: null,
        addresses: null,
      });
      expect(started.response.headers.get('location')).toBe(
        `${MANAGEMENT_PREFIX}/storage/checks/${check.id}`,
      );
      expect(started.response.headers.get('cache-control')).toBe('no-store');
      expect(sent.at(-1)).toEqual({ name: 'origin-check', data: { checkId: check.id } });
      const [entry] = await db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.targetId, check.id));
      expect(entry).toMatchObject({
        action: 'media.origin_check',
        actorId: null,
        details: { source: 'api', tokenId: checker.id, urls: 1 },
        ip: '203.0.113.9',
      });

      // One at a time.
      const again = await post();
      expect(again.status).toBe(409);
      expect(described(managementErrorSchema, again.body).error).toMatchObject({
        code: 'check_running',
        details: { id: check.id },
      });

      for (const id of [check.id, 'latest']) {
        const read = await call(`/storage/checks/${id}`, as);
        expect(read.status).toBe(200);
        expect(described(storageCheckSchema, read.body)).toMatchObject({ id: check.id });
        expect(read.response.headers.get('cache-control')).toBe('no-store');
      }
      for (const id of [randomUUID(), 'not-a-uuid']) {
        expect(await errorOf(`/storage/checks/${id}`, as)).toEqual({
          status: 404,
          code: 'not_found',
        });
      }
      const wrong = await call('/storage/check', as);
      expect(wrong.status).toBe(405);
      expect(wrong.response.headers.get('allow')).toBe('POST');
      expect(await errorOf('/storage/checks', as)).toEqual({ status: 404, code: 'not_found' });

      await db
        .update(schema.storageChecks)
        .set({ status: 'failed', error: 'interrupted', finishedAt: new Date() })
        .where(eq(schema.storageChecks.id, check.id));
      await revokeToken(db, 'management', checker.id, actor);
    });

    it('describes its operations in its own OpenAPI 3.1 document without a token', async () => {
      const { status, body, response } = await call('/openapi.json', { token: null });
      expect(status).toBe(200);
      expect(response.headers.get('etag')).toBeTruthy();
      expect(body).toMatchObject({
        openapi: '3.1.0',
        info: { title: 'BluePax CMS', version: 'v1' },
        servers: [{ url: '/api/manage/v1' }],
      });
      for (const op of MANAGE_OPERATIONS) {
        const described = body.paths[op.path][op.method.toLowerCase()];
        expect(described.operationId).toBe(op.operationId);
        expect(described.security).toEqual([{ managementToken: [op.scope] }]);
      }
      expect(body.components.schemas.SystemStatus).toBeTruthy();
      expect(body.components.schemas.Error).toBeTruthy();
      expect(body.paths['/system/status'].get.responses['200'].content).toEqual({
        'application/json': { schema: { $ref: '#/components/schemas/SystemStatus' } },
      });
      const start = body.paths['/storage/check'].post;
      expect(start.tags).toEqual(['storage']);
      expect(start.requestBody.content['application/json'].schema).toEqual({
        $ref: '#/components/schemas/StorageCheckRequest',
      });
      expect(start.responses['202'].headers.Location).toBeTruthy();
      expect(Object.keys(start.responses)).toEqual(
        expect.arrayContaining(['202', '400', '401', '403', '409', '429', '503']),
      );
      const read = body.paths['/storage/checks/{id}'].get;
      expect(read.parameters).toEqual([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
      ]);
      expect(read.responses['200'].content['application/json'].schema).toEqual({
        $ref: '#/components/schemas/StorageCheck',
      });
      expect(body.components.schemas.OriginCheckCheck).toBeTruthy();
      expect(JSON.stringify(manageOpenApiDocument())).not.toContain('__schema');
      // The Delivery document, which frontend developers read, does not list them.
      const delivery = openApiDocument() as { components: { schemas: Record<string, unknown> } };
      expect(delivery.components.schemas).not.toHaveProperty('SystemStatus');
    });
  });
});
