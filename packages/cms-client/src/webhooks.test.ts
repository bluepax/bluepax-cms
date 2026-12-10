// verifyWebhook on requests signed here with Web Crypto the way docs/adr/0022 describes; the CMS's
// own signer is checked against it in apps/cms (webhooks/signing.test.ts).
import { describe, expect, it } from 'vitest';
import type { WebhookPayload } from './contract.ts';
import {
  memoryDeliveryStore,
  verifyWebhook,
  WEBHOOK_DEDUPE_SECONDS,
  type WebhookDeliveryStore,
} from './index.ts';

const SECRET = 'bpxw_webhook-secret-for-tests';
// The timestamps are checked against this fixed time; the delivery stores keep their own clocks
// (the real one unless a test gives them another), so no test depends on today's date.
const now = new Date('2026-12-03T10:00:00Z');
const seconds = Math.floor(now.getTime() / 1000);

const payload: WebhookPayload = {
  event: 'content.published',
  occurredAt: '2026-12-03T09:59:58.000Z',
  contentType: 'post',
  contentId: '11111111-1111-4111-8111-111111111111',
  locale: 'zh-CN',
  paths: ['/zh-cn/blog/hello', '/en/blog/hello'],
  allPaths: false,
  pathChange: null,
};

async function signature(secret: string, timestamp: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`));
  return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function request(
  options: {
    body?: string;
    timestamp?: number;
    secret?: string;
    id?: string;
    event?: string;
    headers?: Record<string, string | null>;
  } = {},
): Promise<Request> {
  const body = options.body ?? JSON.stringify(payload);
  const timestamp = String(options.timestamp ?? seconds);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-BluePax-Event': options.event ?? payload.event,
    'X-BluePax-Delivery-Id': options.id ?? '22222222-2222-4222-8222-222222222222',
    'X-BluePax-Timestamp': timestamp,
    'X-BluePax-Signature': await signature(options.secret ?? SECRET, timestamp, body),
  };
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value === null) delete headers[name];
    else headers[name] = value;
  }
  return new Request('https://www.example.com/api/bluepax-webhook', {
    method: 'POST',
    headers,
    body,
  });
}

const verify = (
  req: Request | Parameters<typeof verifyWebhook>[0],
  store: WebhookDeliveryStore = memoryDeliveryStore(),
) => verifyWebhook(req, { secret: SECRET, store, now });

describe('verifyWebhook', () => {
  it('accepts a delivery signed with the webhook secret and returns its payload', async () => {
    const result = await verify(await request());
    expect(result).toMatchObject({
      ok: true,
      duplicate: false,
      deliveryId: '22222222-2222-4222-8222-222222222222',
      timestamp: new Date(seconds * 1000),
      payload,
    });
  });

  it('takes headers and the raw body instead of a Request', async () => {
    const req = await request();
    const headers = Object.fromEntries(req.headers);
    expect(await verify({ headers, body: await req.text() })).toMatchObject({ ok: true });
    expect(
      await verify({ headers, body: new TextEncoder().encode(JSON.stringify(payload)) }),
    ).toMatchObject({ ok: true });
  });

  it('refuses another secret, a changed body and a changed timestamp (401)', async () => {
    expect(await verify(await request({ secret: 'bpxw_other' }))).toEqual({
      ok: false,
      reason: 'invalid_signature',
      status: 401,
    });
    const req = await request();
    const tampered = new Request(req, { body: JSON.stringify({ ...payload, paths: ['/'] }) });
    expect(await verify(tampered)).toMatchObject({ reason: 'invalid_signature' });
    const signed = await request();
    const moved = new Request(signed, {
      headers: {
        ...Object.fromEntries(signed.headers),
        'x-bluepax-timestamp': String(seconds + 1),
      },
      body: JSON.stringify(payload),
    });
    expect(await verify(moved)).toMatchObject({ reason: 'invalid_signature' });
  });

  it('refuses malformed signatures', async () => {
    for (const value of ['', 'sha256=', 'sha1=abc', `sha256=${'z'.repeat(64)}`, 'sha256=00']) {
      const result = await verify(await request({ headers: { 'X-BluePax-Signature': value } }));
      expect(result.ok ? 'ok' : result.reason).toMatch(/invalid_signature|missing_headers/);
    }
  });

  it('refuses timestamps more than 5 minutes away, either side', async () => {
    expect(await verify(await request({ timestamp: seconds - 301 }))).toEqual({
      ok: false,
      reason: 'expired',
      status: 400,
    });
    expect(await verify(await request({ timestamp: seconds + 301 }))).toMatchObject({
      reason: 'expired',
    });
    expect(await verify(await request({ timestamp: seconds - 300 }))).toMatchObject({ ok: true });
    const lenient = await verifyWebhook(await request({ timestamp: seconds - 600 }), {
      secret: SECRET,
      store: memoryDeliveryStore(),
      now,
      toleranceSeconds: 900,
    });
    expect(lenient.ok).toBe(true);
  });

  it('refuses missing headers and bodies that are not a payload of that event', async () => {
    for (const name of [
      'X-BluePax-Event',
      'X-BluePax-Delivery-Id',
      'X-BluePax-Timestamp',
      'X-BluePax-Signature',
    ]) {
      expect(await verify(await request({ headers: { [name]: null } }))).toMatchObject({
        reason: 'missing_headers',
        status: 400,
      });
    }
    expect(await verify(await request({ event: 'site.updated' }))).toMatchObject({
      reason: 'invalid_payload',
    });
    expect(await verify(await request({ body: 'not json' }))).toMatchObject({
      reason: 'invalid_payload',
    });
    expect(
      await verify(await request({ body: JSON.stringify({ ...payload, paths: '/x' }) })),
    ).toMatchObject({ reason: 'invalid_payload' });
  });

  it('accepts events it does not know (v1 only adds)', async () => {
    const future = { ...payload, event: 'catalog.updated', extra: 1 };
    const result = await verify(
      await request({ event: 'catalog.updated', body: JSON.stringify(future) }),
    );
    expect(result).toMatchObject({ ok: true, duplicate: false });
  });

  it('recognises a repeated delivery ID, also when a retry is signed anew', async () => {
    const store = memoryDeliveryStore();
    expect(await verify(await request(), store)).toMatchObject({ duplicate: false });
    expect(await verify(await request({ timestamp: seconds + 60 }), store)).toEqual({
      ok: true,
      duplicate: true,
      deliveryId: '22222222-2222-4222-8222-222222222222',
      timestamp: new Date((seconds + 60) * 1000),
    });
    expect(
      await verify(await request({ id: '33333333-3333-4333-8333-333333333333' }), store),
    ).toMatchObject({ duplicate: false });
  });

  it('remembers a delivery ID for 24 hours of the store’s clock, whatever `now` says', async () => {
    // A store clock years away from `now`: only the store decides when an ID expires.
    let clock = Date.parse('2031-01-01T00:00:00Z');
    const memory = memoryDeliveryStore({ now: () => clock });
    const ttls: number[] = [];
    const store: WebhookDeliveryStore = {
      claim: (id, ttlSeconds) => {
        ttls.push(ttlSeconds);
        return memory.claim(id, ttlSeconds);
      },
      release: (id) => memory.release(id),
    };
    expect(await verify(await request(), store)).toMatchObject({ duplicate: false });
    clock += WEBHOOK_DEDUPE_SECONDS * 1000 - 1;
    expect(await verify(await request(), store)).toMatchObject({ duplicate: true });
    clock += 1;
    expect(await verify(await request(), store)).toMatchObject({ duplicate: false });
    expect(ttls).toEqual([WEBHOOK_DEDUPE_SECONDS, WEBHOOK_DEDUPE_SECONDS, WEBHOOK_DEDUPE_SECONDS]);
  });

  it('handles a delivery again after release(), e.g. when handling failed', async () => {
    const store = memoryDeliveryStore();
    const first = await verify(await request(), store);
    if (!first.ok || first.duplicate) throw new Error('expected a fresh delivery');
    await first.release();
    expect(await verify(await request(), store)).toMatchObject({ duplicate: false });
  });

  it('does not let forged or expired requests take a delivery ID', async () => {
    const store = memoryDeliveryStore();
    await verify(await request({ secret: 'bpxw_forged' }), store);
    await verify(await request({ timestamp: seconds - 3600 }), store);
    expect(store.size).toBe(0);
    expect(await verify(await request(), store)).toMatchObject({ duplicate: false });
  });

  it('uses an asynchronous store', async () => {
    const claimed = new Set<string>();
    const store: WebhookDeliveryStore = {
      claim: async (id) => {
        if (claimed.has(id)) return false;
        claimed.add(id);
        return true;
      },
      release: async (id) => {
        claimed.delete(id);
      },
    };
    expect(await verify(await request(), store)).toMatchObject({ duplicate: false });
    expect(await verify(await request(), store)).toMatchObject({ duplicate: true });
  });

  it('needs a secret', async () => {
    await expect(verifyWebhook(await request(), { secret: '' })).rejects.toThrow(TypeError);
  });
});

describe('memoryDeliveryStore', () => {
  it('forgets IDs once their time is up and keeps at most maxEntries', () => {
    let clock = 0;
    const store = memoryDeliveryStore({ maxEntries: 2, now: () => clock });
    expect(store.claim('a', 10)).toBe(true);
    clock = 9_999;
    expect(store.claim('a', 10)).toBe(false);
    clock = 10_000;
    expect(store.claim('a', 10)).toBe(true);
    expect(store.claim('b', 10)).toBe(true);
    expect(store.claim('c', 10)).toBe(true);
    expect(store.size).toBe(2);
    // `a` was the oldest and went first.
    expect(store.claim('a', 10)).toBe(true);
    clock = 20_000;
    expect(store.size).toBe(0);
    expect(() => memoryDeliveryStore({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => store.claim('d', 0)).toThrow(RangeError);
  });
});
