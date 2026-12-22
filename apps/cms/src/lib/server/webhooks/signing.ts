// Signing of webhook deliveries (docs/spec/README.md chapter 18; docs/adr/0022). Every attempt is
// signed anew with the time it is sent: `X-BluePax-Signature: sha256=<hex>`, the HMAC-SHA256 of
// `{timestamp}.{body}` keyed with the webhook secret's UTF-8 bytes. `verifyWebhook()` of
// @bluepax/cms-client checks exactly this (webhooks.test.ts runs it on requests signed here).
import { createHmac } from 'node:crypto';
import { WEBHOOK_SIGNATURE_PREFIX } from '@bluepax/cms-client';

/** Webhook secrets start with this, so they are easy to recognise. */
export const WEBHOOK_SECRET_PREFIX = 'bpxw_';

export function webhookSignature(secret: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
  return `${WEBHOOK_SIGNATURE_PREFIX}${mac}`;
}

export interface SignedRequest {
  headers: Record<string, string>;
  body: string;
}

/** The headers and body of one attempt of a delivery. */
export function signedRequest(
  delivery: { id: string; event: string; payload: unknown },
  secret: string,
  options: { now?: Date; userAgent: string },
): SignedRequest {
  const body = JSON.stringify(delivery.payload);
  const timestamp = Math.floor((options.now ?? new Date()).getTime() / 1000);
  return {
    body,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': options.userAgent,
      'X-BluePax-Event': delivery.event,
      'X-BluePax-Delivery-Id': delivery.id,
      'X-BluePax-Timestamp': String(timestamp),
      'X-BluePax-Signature': webhookSignature(secret, timestamp, body),
    },
  };
}
