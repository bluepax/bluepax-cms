// The visitor's address in the CMS (docs/adr/0052): every way the CMS is deployed, with and
// without ADDRESS_HEADER; the worker's daily read of Cloudflare's list and what a failed read
// leaves in place; `GET /network` and the system status check. The second half is an
// integration test: it needs a PostgreSQL server (TEST_DATABASE_URL).
import { fileURLToPath } from 'node:url';
import { CLOUDFLARE_RANGES } from '@bluepax/cms-client';
import { networkSchema } from '@bluepax/cms-client/contract';
import { clientAddressCheckSchema } from '@bluepax/cms-client/manage';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clientAddressCheck,
  cloudflareRanges,
  CLOUDFLARE_IPS_URL,
  loadCloudflareRanges,
  networkBody,
  RANGES_REFRESH_MS,
  RANGES_SETTINGS_KEY,
  rangesOfAnswer,
  refreshCloudflareRanges,
  resetCloudflareRanges,
} from './client-address.ts';
import { clientAddress, clientIp } from './http.ts';
import { migrationSetNames } from './modules.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));

const EDGE = '172.71.10.20';
const EDGE_V6 = '2606:4700:10::6814:1';
const VISITOR = '203.0.113.7';
const FORGED = '198.51.100.99';

/**
 * A request as adapter-node hands it over. `peer` is the address of the connection;
 * `addressHeader` and `xffDepth` are its ADDRESS_HEADER and XFF_DEPTH, read the way it reads
 * them (a missing header throws; of X-Forwarded-For the entry `depth` from the right counts).
 */
function arrived(
  peer: string,
  headers: Record<string, string> = {},
  env: { addressHeader?: string; xffDepth?: number } = {},
) {
  const request = new Request('https://cms.example.com/login', { headers });
  return {
    request,
    getClientAddress: () => {
      if (!env.addressHeader) return peer;
      const value = request.headers.get(env.addressHeader);
      if (value === null) throw new Error(`${env.addressHeader} is absent from the request`);
      if (env.addressHeader.toLowerCase() !== 'x-forwarded-for') return value;
      const entries = value.split(',').map((entry) => entry.trim());
      return entries[entries.length - (env.xffDepth ?? 1)]!;
    },
  };
}

const GATEWAY = { addressHeader: 'X-Forwarded-For', xffDepth: 1 };

beforeEach(() => resetCloudflareRanges());

describe('the visitor of a request', () => {
  it('bare server on a public address, no Cloudflare', () => {
    expect(clientIp(arrived(VISITOR))).toBe(VISITOR);
    expect(clientIp(arrived(`::ffff:${VISITOR}`))).toBe(VISITOR);
    expect(clientIp(arrived('2001:db8:0:0:0:0:0:7'))).toBe('2001:db8::7');
    // Whoever connects directly cannot name another address.
    expect(clientIp(arrived(VISITOR, { 'cf-connecting-ip': FORGED }))).toBe(VISITOR);
    expect(clientAddress(arrived(VISITOR, { 'cf-connecting-ip': FORGED })).viaCloudflare).toBe(
      false,
    );
  });

  it('bare server behind Cloudflare', () => {
    expect(clientAddress(arrived(EDGE, { 'cf-connecting-ip': VISITOR }))).toEqual({
      address: VISITOR,
      viaCloudflare: true,
      peer: EDGE,
    });
    expect(clientIp(arrived(`::ffff:${EDGE}`, { 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
    expect(clientIp(arrived(EDGE_V6, { 'cf-connecting-ip': '2001:db8::7' }))).toBe('2001:db8::7');
    // The origin's port is open to everyone: a direct connection is not Cloudflare's.
    expect(clientIp(arrived(FORGED, { 'cf-connecting-ip': VISITOR }))).toBe(FORGED);
  });

  it('gateway on the same machine (X-Forwarded-For, XFF_DEPTH=1), no Cloudflare', () => {
    const viaGateway = (headers: Record<string, string>) => arrived('127.0.0.1', headers, GATEWAY);
    expect(clientIp(viaGateway({ 'x-forwarded-for': VISITOR }))).toBe(VISITOR);
    expect(clientIp(viaGateway({ 'x-forwarded-for': VISITOR, 'cf-connecting-ip': FORGED }))).toBe(
      VISITOR,
    );
    // A gateway that appends to what the client sent: only its own entry counts.
    expect(
      clientIp(
        viaGateway({ 'x-forwarded-for': `${FORGED}, ${VISITOR}`, 'cf-connecting-ip': FORGED }),
      ),
    ).toBe(VISITOR);
  });

  it('gateway on the same machine with Cloudflare in front', () => {
    const viaGateway = (headers: Record<string, string>) => arrived('127.0.0.1', headers, GATEWAY);
    // The gateway saw Cloudflare; Cloudflare names the visitor.
    expect(
      clientAddress(viaGateway({ 'x-forwarded-for': EDGE, 'cf-connecting-ip': VISITOR })),
    ).toEqual({ address: VISITOR, viaCloudflare: true, peer: EDGE });
    expect(
      clientIp(
        viaGateway({ 'x-forwarded-for': `${VISITOR}, ${EDGE}`, 'cf-connecting-ip': VISITOR }),
      ),
    ).toBe(VISITOR);
    // Someone who goes around Cloudflare straight to the gateway.
    expect(clientIp(viaGateway({ 'x-forwarded-for': FORGED, 'cf-connecting-ip': VISITOR }))).toBe(
      FORGED,
    );
    // A gateway that does not pass CF-Connecting-IP on: Cloudflare's address is all there is.
    expect(clientIp(viaGateway({ 'x-forwarded-for': EDGE }))).toBe(EDGE);
  });

  it('gateway that already takes the visitor from Cloudflare', () => {
    // Caddy with trusted_proxies / OpenResty with real_ip, as the earlier examples had it.
    const viaGateway = arrived(
      '127.0.0.1',
      { 'x-forwarded-for': VISITOR, 'cf-connecting-ip': VISITOR },
      GATEWAY,
    );
    expect(clientAddress(viaGateway)).toEqual({
      address: VISITOR,
      viaCloudflare: false,
      peer: VISITOR,
    });
  });

  it('ADDRESS_HEADER=CF-Connecting-IP keeps working (Cloudflare Tunnel)', () => {
    const tunnel = { addressHeader: 'CF-Connecting-IP' };
    expect(clientIp(arrived('127.0.0.1', { 'cf-connecting-ip': VISITOR }, tunnel))).toBe(VISITOR);
    expect(clientIp(arrived('172.18.0.3', { 'cf-connecting-ip': '2001:db8::7' }, tunnel))).toBe(
      '2001:db8::7',
    );
    // As before: a request without the header has no address.
    expect(clientIp(arrived('127.0.0.1', {}, tunnel))).toBeNull();
  });

  it('a gateway that reports nothing leaves the machine’s own address', () => {
    expect(clientIp(arrived('127.0.0.1', { 'cf-connecting-ip': FORGED }))).toBe('127.0.0.1');
    expect(clientIp(arrived('::1', { 'x-forwarded-for': FORGED }))).toBe('::1');
  });

  it('passes on a value that is not an address, as before', () => {
    const odd = arrived('127.0.0.1', { 'x-real-ip': 'unknown' }, { addressHeader: 'X-Real-IP' });
    expect(clientIp(odd)).toBe('unknown');
  });
});

describe('the answer of Cloudflare', () => {
  const answer = (result: Record<string, unknown>, success = true) => ({ success, result });

  it('joins the three lists', () => {
    expect(
      rangesOfAnswer(
        answer({
          etag: 'abc',
          ipv4_cidrs: ['173.245.48.0/20'],
          ipv6_cidrs: ['2400:cb00::/32'],
          jdcloud_cidrs: ['114.67.161.32/27', '173.245.48.0/20'],
        }),
      ),
    ).toEqual({ ranges: ['173.245.48.0/20', '2400:cb00::/32', '114.67.161.32/27'], etag: 'abc' });
    expect(
      rangesOfAnswer(answer({ ipv4_cidrs: ['173.245.48.0/20'], ipv6_cidrs: ['2400:cb00::/32'] })),
    ).toEqual({ ranges: ['173.245.48.0/20', '2400:cb00::/32'], etag: null });
  });

  it('refuses what cannot be the list', () => {
    const good = { ipv4_cidrs: ['173.245.48.0/20'], ipv6_cidrs: ['2400:cb00::/32'] };
    for (const body of [
      null,
      'ok',
      {},
      answer(good, false),
      answer({ ...good, ipv4_cidrs: [] }),
      answer({ ...good, ipv6_cidrs: undefined }),
      answer({ ...good, ipv4_cidrs: ['0.0.0.0/0'] }),
      answer({ ...good, jdcloud_cidrs: ['::/0'] }),
      answer({ ...good, jdcloud_cidrs: 'none' }),
      answer({ ...good, ipv4_cidrs: ['173.245.48.0/20', '<html>'] }),
    ]) {
      expect(rangesOfAnswer(body), JSON.stringify(body)).toBeNull();
    }
  });
});

describe('the system status check', () => {
  it('only informs', () => {
    expect(clientAddressCheck(null)).toEqual({
      status: 'ok',
      reasons: [],
      viaCloudflare: null,
      address: null,
      ranges: { source: 'builtin', updatedAt: null, count: CLOUDFLARE_RANGES.length },
    });
    const through = clientAddress(arrived(EDGE, { 'cf-connecting-ip': VISITOR }));
    expect(clientAddressCheck(through)).toMatchObject({
      status: 'ok',
      reasons: [],
      viaCloudflare: true,
      address: VISITOR,
    });
    // A gateway that does not report the visitor.
    const check = clientAddressCheck(clientAddress(arrived('127.0.0.1')));
    expect(check).toMatchObject({
      status: 'ok',
      reasons: ['private_address'],
      viaCloudflare: false,
      address: '127.0.0.1',
    });
    expect(clientAddressCheckSchema.parse(check)).toEqual(check);
  });
});

describe.skipIf(!baseUrl)('Cloudflare’s address ranges', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  const NOW = new Date('2026-12-22T08:00:00.000Z');
  const official = {
    success: true,
    result: {
      etag: 'e1',
      ipv4_cidrs: ['198.51.100.0/24'],
      ipv6_cidrs: ['2001:db8:100::/48'],
      jdcloud_cidrs: ['192.0.2.0/27'],
    },
  };
  const answering = (body: unknown, status = 200) =>
    vi.fn<typeof fetch>(async () => Response.json(body, { status }));

  async function row() {
    const [r] = await db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, RANGES_SETTINGS_KEY));
    return r?.value as Record<string, unknown> | undefined;
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'client_address'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
  });

  afterEach(async () => {
    await db.delete(schema.settings).where(eq(schema.settings.key, RANGES_SETTINGS_KEY));
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('uses the shipped ranges until a list is stored', async () => {
    await loadCloudflareRanges(db);
    expect(cloudflareRanges()).toMatchObject({ source: 'builtin', updatedAt: null });
    const body = networkBody();
    expect(networkSchema.parse(body)).toEqual(body);
    expect(body.cloudflare).toEqual({
      ranges: [...CLOUDFLARE_RANGES],
      source: 'builtin',
      updatedAt: null,
    });
    expect(clientIp(arrived(EDGE, { 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
  });

  it('reads the official list, stores it and judges by it', async () => {
    const fetcher = answering(official);
    expect(await refreshCloudflareRanges(db, { now: NOW, fetch: fetcher })).toBe('updated');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![0]).toBe(CLOUDFLARE_IPS_URL);
    expect(await row()).toEqual({
      ranges: ['198.51.100.0/24', '2001:db8:100::/48', '192.0.2.0/27'],
      etag: 'e1',
      fetchedAt: NOW.toISOString(),
    });
    expect(networkBody().cloudflare).toEqual({
      ranges: ['198.51.100.0/24', '2001:db8:100::/48', '192.0.2.0/27'],
      source: 'official',
      updatedAt: NOW.toISOString(),
    });
    expect(clientAddressCheck(null).ranges).toEqual({
      source: 'official',
      updatedAt: NOW.toISOString(),
      count: 3,
    });
    // The stored list decides now, not the shipped one.
    expect(clientIp(arrived(FORGED, { 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
    expect(clientIp(arrived('192.0.2.9', { 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
    expect(clientIp(arrived(EDGE, { 'cf-connecting-ip': VISITOR }))).toBe(EDGE);
  });

  it('reads once a day, whichever worker asks', async () => {
    const fetcher = answering(official);
    await refreshCloudflareRanges(db, { now: NOW, fetch: fetcher });
    // Another process: it has the shipped ranges and takes over the stored ones without asking.
    resetCloudflareRanges();
    const soon = new Date(NOW.getTime() + RANGES_REFRESH_MS - 1);
    expect(await refreshCloudflareRanges(db, { now: soon, fetch: fetcher })).toBe('fresh');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cloudflareRanges().source).toBe('official');
    const next = new Date(NOW.getTime() + RANGES_REFRESH_MS);
    const changed = answering({
      ...official,
      result: { ...official.result, ipv4_cidrs: ['203.0.113.0/24'] },
    });
    expect(await refreshCloudflareRanges(db, { now: next, fetch: changed })).toBe('updated');
    expect(networkBody().cloudflare.updatedAt).toBe(next.toISOString());
    expect(cloudflareRanges().list).toContain('203.0.113.0/24');
    expect(await refreshCloudflareRanges(db, { now: next, fetch: changed, force: true })).toBe(
      'updated',
    );
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('keeps the shipped ranges when Cloudflare was never reached', async () => {
    const failures: (typeof fetch)[] = [
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('fetch failed');
      }),
      answering({ success: false, errors: [{ code: 7003 }], result: null }, 400),
      answering({ success: true, result: { ipv4_cidrs: ['0.0.0.0/0'], ipv6_cidrs: ['::/0'] } }),
      vi.fn<typeof fetch>(async () => new Response('<html>blocked</html>')),
    ];
    for (const fetcher of failures) {
      expect(await refreshCloudflareRanges(db, { now: NOW, fetch: fetcher })).toBe('failed');
      expect(await row()).toBeUndefined();
      expect(cloudflareRanges()).toMatchObject({ source: 'builtin', updatedAt: null });
      expect(clientIp(arrived(EDGE, { 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
    }
  });

  it('keeps the last list read when a later read fails', async () => {
    await refreshCloudflareRanges(db, { now: NOW, fetch: answering(official) });
    const later = new Date(NOW.getTime() + 3 * RANGES_REFRESH_MS);
    const down = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await refreshCloudflareRanges(db, { now: later, fetch: down })).toBe('failed');
    expect(networkBody().cloudflare).toMatchObject({
      source: 'official',
      updatedAt: NOW.toISOString(),
    });
    expect((await row())?.fetchedAt).toBe(NOW.toISOString());
    // It only informs: no warning for a server that cannot reach Cloudflare.
    expect(clientAddressCheck(null)).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('ignores a stored row that is damaged', async () => {
    for (const value of [
      { ranges: ['0.0.0.0/0'], fetchedAt: NOW.toISOString(), etag: null },
      { ranges: ['198.51.100.0/24'], fetchedAt: 'yesterday', etag: null },
      { ranges: 'all' },
      'nonsense',
    ]) {
      await db
        .insert(schema.settings)
        .values({ key: RANGES_SETTINGS_KEY, value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      await loadCloudflareRanges(db);
      expect(cloudflareRanges().source, JSON.stringify(value)).toBe('builtin');
    }
    // And the next read of the worker replaces it.
    expect(await refreshCloudflareRanges(db, { now: NOW, fetch: answering(official) })).toBe(
      'updated',
    );
    expect(cloudflareRanges().source).toBe('official');
  });

  it('never throws when the database is gone', async () => {
    const closed = createPool(baseUrl!, 1);
    const gone = createDatabase(closed);
    await closed.end();
    await expect(loadCloudflareRanges(gone)).resolves.toBeUndefined();
    expect(await refreshCloudflareRanges(gone, { fetch: answering(official) })).toBe('failed');
    expect(cloudflareRanges().source).toBe('builtin');
  });
});
