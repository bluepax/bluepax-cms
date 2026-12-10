// The CMS's webhook signature against @bluepax/cms-client's verifyWebhook (docs/adr/0022): what
// one side signs, the other accepts, and nothing else.
import { memoryDeliveryStore, verifyWebhook, type WebhookPayload } from '@bluepax/cms-client';
import { webhookPayloadSchema } from '@bluepax/cms-client/contract';
import { describe, expect, it } from 'vitest';
import { webhookPayload } from './outbox.ts';
import { signedRequest, webhookSignature } from './signing.ts';

const secret = 'bpxw_cross-test-secret';
const now = new Date('2026-12-03T10:00:00Z');
const payload: WebhookPayload = webhookPayload(
  'content.slug_changed',
  {
    contentType: 'post',
    contentId: '11111111-1111-4111-8111-111111111111',
    locale: 'zh-CN',
    paths: ['/zh-cn/blog/new', '/zh-cn/blog/old', '/en/blog/hello'],
    allPaths: false,
    pathChange: { from: '/zh-cn/blog/old', to: '/zh-cn/blog/new' },
  },
  new Date('2026-12-03T09:59:59Z'),
);
const delivery = { id: '22222222-2222-4222-8222-222222222222', event: payload.event, payload };

describe('webhook signing', () => {
  it('signs {timestamp}.{body} with HMAC-SHA256 as lowercase hex', () => {
    // A fixed vector (openssl dgst -sha256 -hmac key), so the encoding cannot drift unnoticed.
    expect(webhookSignature('key', 1700000000, '{}')).toBe(
      'sha256=9d713ed406bb7076d4123f0dc2c39d2df5c654ed4b0cd56b52c8b4c940bd63ae',
    );
    expect(webhookSignature('key', 1700000000, '{}')).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(webhookSignature('key', 1700000000, '{}')).not.toBe(
      webhookSignature('key', 1700000001, '{}'),
    );
  });

  it('writes payloads the contract describes', () => {
    expect(webhookPayloadSchema.parse(payload)).toEqual(payload);
  });

  it('produces requests that verifyWebhook accepts, and only those', async () => {
    const signed = signedRequest(delivery, secret, { now, userAgent: 'BluePax-CMS-Webhook/test' });
    const store = memoryDeliveryStore();
    const result = await verifyWebhook(signed, { secret, store, now });
    expect(result).toMatchObject({ ok: true, duplicate: false, deliveryId: delivery.id, payload });

    // A retry is signed anew with a later timestamp: same ID, recognised as a duplicate.
    const retry = signedRequest(delivery, secret, {
      now: new Date(now.getTime() + 90_000),
      userAgent: 'BluePax-CMS-Webhook/test',
    });
    expect(retry.headers['X-BluePax-Signature']).not.toBe(signed.headers['X-BluePax-Signature']);
    expect(await verifyWebhook(retry, { secret, store, now })).toMatchObject({ duplicate: true });

    const fresh = () => ({ secret, store: memoryDeliveryStore(), now });
    // Tampered body, other secret, stale timestamp.
    expect(
      await verifyWebhook({ ...signed, body: signed.body.replace('new', 'evil') }, fresh()),
    ).toMatchObject({ ok: false, reason: 'invalid_signature' });
    expect(await verifyWebhook(signed, { ...fresh(), secret: 'bpxw_rotated' })).toMatchObject({
      ok: false,
      reason: 'invalid_signature',
    });
    expect(
      await verifyWebhook(signed, { ...fresh(), now: new Date(now.getTime() + 301_000) }),
    ).toMatchObject({ ok: false, reason: 'expired' });
  });
});
