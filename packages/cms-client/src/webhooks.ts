// Checks a webhook delivery from the CMS (docs/spec/README.md chapter 18, "接收端校验"; docs/adr/0022).
// The CMS posts JSON with four headers: `X-BluePax-Event`, `X-BluePax-Delivery-Id` (one per
// delivery, the same on every retry), `X-BluePax-Timestamp` (Unix seconds) and
// `X-BluePax-Signature: sha256=<hex>`, the HMAC-SHA256 of `{timestamp}.{raw body}` keyed with the
// webhook secret (its UTF-8 bytes), signed anew for every attempt. A receiver checks the signature
// in constant time, refuses timestamps more than 5 minutes away from its clock, and handles each
// delivery ID once within 24 hours: a repeated delivery gets a 2xx and is not processed again.
// Web Crypto only, so it runs in Node.js, Deno, Bun and edge runtimes.
import type { WebhookPayload } from './contract.ts';
import { WEBHOOK_HEADERS, WEBHOOK_SIGNATURE_PREFIX } from './webhook-events.ts';

export {
  WEBHOOK_CONTENT_TYPES,
  WEBHOOK_EVENTS,
  WEBHOOK_HEADERS,
  WEBHOOK_SIGNATURE_PREFIX,
  type WebhookContentType,
  type WebhookEvent,
} from './webhook-events.ts';

/** Largest accepted clock difference, in seconds (chapter 25: 5 minutes). */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;
/** How long a delivery ID is remembered, in seconds (chapter 25: 24 hours). */
export const WEBHOOK_DEDUPE_SECONDS = 24 * 60 * 60;
/** Larger bodies are refused unread; the CMS's are a few kilobytes. */
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

/**
 * Remembers delivery IDs that were handled, so a repeated delivery is recognised. The store counts
 * the lifetime on its own clock, so it never compares a time taken from one clock with another
 * (`verifyWebhook`'s `now` only checks the timestamp). `claim` must be atomic when several
 * processes share the store (e.g. Redis `SET key 1 NX EX <ttlSeconds>`).
 */
export interface WebhookDeliveryStore {
  /**
   * Records `id` for the next `ttlSeconds` of the store's own clock; false when it is already
   * recorded and not expired.
   */
  claim(id: string, ttlSeconds: number): boolean | Promise<boolean>;
  /** Forgets `id`, so the CMS's next retry of that delivery is handled again. */
  release(id: string): void | Promise<void>;
}

/**
 * An in-process store of the most recent `maxEntries` delivery IDs (default 10 000). Its clock is
 * `now` (default `Date.now`, milliseconds). A frontend that runs several processes or instances
 * needs a shared store instead.
 */
export function memoryDeliveryStore(
  options: { maxEntries?: number; now?: () => number } = {},
): WebhookDeliveryStore & { readonly size: number } {
  const max = options.maxEntries ?? 10_000;
  if (!Number.isInteger(max) || max < 1)
    throw new RangeError('maxEntries must be a positive integer');
  const now = options.now ?? Date.now;
  // ID → expiry (ms). verifyWebhook claims every ID for the same lifetime, so insertion order is
  // expiry order and pruning stops at the first live entry; an ID claimed for a shorter time
  // behind a longer one is pruned later but already counts as expired in `claim`.
  const entries = new Map<string, number>();
  const prune = () => {
    const at = now();
    for (const [id, expires] of entries) {
      if (expires > at) break;
      entries.delete(id);
    }
  };
  return {
    claim(id, ttlSeconds) {
      if (!(ttlSeconds > 0)) throw new RangeError('ttlSeconds must be positive');
      prune();
      const at = now();
      const current = entries.get(id);
      if (current !== undefined && current > at) return false;
      entries.delete(id);
      entries.set(id, at + ttlSeconds * 1000);
      while (entries.size > max) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      return true;
    },
    release(id) {
      entries.delete(id);
    },
    get size() {
      prune();
      return entries.size;
    },
  };
}

let defaultStore: WebhookDeliveryStore | undefined;

/** A webhook request: a Fetch `Request`, or its headers and raw body. */
export type WebhookRequest =
  | Request
  | {
      headers: Headers | Record<string, string | string[] | undefined>;
      /** The raw body exactly as received; a parsed and re-serialised body fails the signature. */
      body: string | Uint8Array;
    };

export interface VerifyWebhookOptions {
  /** The webhook secret from the CMS's "接入与 API" page. */
  secret: string;
  /** Where handled delivery IDs are kept; an in-process store by default. */
  store?: WebhookDeliveryStore;
  toleranceSeconds?: number;
  /**
   * The time the timestamp is checked against (default: the current time). The store remembers
   * delivery IDs on its own clock, so this does not move the 24 hours of deduplication.
   */
  now?: Date;
}

export type WebhookRejection =
  'missing_headers' | 'invalid_signature' | 'expired' | 'invalid_payload';

export type WebhookVerification =
  | {
      ok: true;
      duplicate: false;
      deliveryId: string;
      /** Signing time of this attempt. */
      timestamp: Date;
      payload: WebhookPayload;
      /**
       * Call when handling failed, before answering with a 5xx: the delivery ID is forgotten, so
       * the CMS's retry is handled again instead of being taken for a duplicate.
       */
      release(): Promise<void>;
    }
  | { ok: true; duplicate: true; deliveryId: string; timestamp: Date }
  | {
      ok: false;
      reason: WebhookRejection;
      /** Status to answer with: 401 for a bad signature, else 400. */
      status: 400 | 401;
    };

const reject = (reason: WebhookRejection): WebhookVerification => ({
  ok: false,
  reason,
  status: reason === 'invalid_signature' ? 401 : 400,
});

function header(headers: WebhookRequest['headers'], name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (Array.isArray(value)) return value.length === 1 ? (value[0] ?? null) : null;
    return value ?? null;
  }
  return null;
}

/** 32 bytes from 64 hex digits; null for anything else. */
function hexBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function rawBody(request: WebhookRequest): Promise<Uint8Array<ArrayBuffer> | null> {
  if (request instanceof Request) {
    const length = Number(request.headers.get('content-length') ?? '0');
    if (length > WEBHOOK_MAX_BODY_BYTES) return null;
    const bytes = new Uint8Array(await request.arrayBuffer());
    return bytes.length > WEBHOOK_MAX_BODY_BYTES ? null : bytes;
  }
  const bytes =
    typeof request.body === 'string'
      ? new TextEncoder().encode(request.body)
      : new Uint8Array(request.body);
  return bytes.length > WEBHOOK_MAX_BODY_BYTES ? null : bytes;
}

/** A light check of the body; unknown events and extra fields pass (v1 only adds). */
function payloadOf(text: string, event: string): WebhookPayload | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const p = data as Record<string, unknown>;
  const nullableString = (v: unknown) => v === null || typeof v === 'string';
  if (
    p.event !== event ||
    typeof p.occurredAt !== 'string' ||
    !nullableString(p.contentType) ||
    !nullableString(p.contentId) ||
    !nullableString(p.locale) ||
    !Array.isArray(p.paths) ||
    !p.paths.every((path) => typeof path === 'string') ||
    typeof p.allPaths !== 'boolean' ||
    (p.pathChange !== null && (typeof p.pathChange !== 'object' || Array.isArray(p.pathChange)))
  ) {
    return null;
  }
  return p as unknown as WebhookPayload;
}

/**
 * Checks a webhook request from the CMS: the four headers, the signature (in constant time), the
 * timestamp (within `toleranceSeconds`, default 5 minutes) and the body, then claims the delivery
 * ID in `store` for 24 hours. Answer a repeated delivery (`duplicate: true`) with a 2xx without
 * handling it again, and a rejection with its `status`.
 */
export async function verifyWebhook(
  request: WebhookRequest,
  options: VerifyWebhookOptions,
): Promise<WebhookVerification> {
  const { secret } = options;
  if (!secret) throw new TypeError('verifyWebhook needs the webhook secret');
  const now = options.now ?? new Date();
  const tolerance = options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;

  const event = header(request.headers, WEBHOOK_HEADERS.event);
  const deliveryId = header(request.headers, WEBHOOK_HEADERS.deliveryId);
  const timestamp = header(request.headers, WEBHOOK_HEADERS.timestamp);
  const signature = header(request.headers, WEBHOOK_HEADERS.signature);
  if (!event || !deliveryId || !timestamp || !signature || deliveryId.length > 200) {
    return reject('missing_headers');
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) return reject('missing_headers');

  const body = await rawBody(request);
  if (!body) return reject('invalid_payload');

  const given = signature.startsWith(WEBHOOK_SIGNATURE_PREFIX)
    ? hexBytes(signature.slice(WEBHOOK_SIGNATURE_PREFIX.length))
    : null;
  if (!given) return reject('invalid_signature');
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  if (!(await crypto.subtle.verify('HMAC', key, given, message))) {
    return reject('invalid_signature');
  }

  const signedAt = Number(timestamp);
  if (Math.abs(now.getTime() / 1000 - signedAt) > tolerance) return reject('expired');

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return reject('invalid_payload');
  }
  const payload = payloadOf(text, event);
  if (!payload) return reject('invalid_payload');

  // Only now, with signature and time checked, may the ID be taken: a forged request cannot
  // occupy it.
  const store = options.store ?? (defaultStore ??= memoryDeliveryStore());
  const fresh = await store.claim(deliveryId, WEBHOOK_DEDUPE_SECONDS);
  const at = new Date(signedAt * 1000);
  if (!fresh) return { ok: true, duplicate: true, deliveryId, timestamp: at };
  return {
    ok: true,
    duplicate: false,
    deliveryId,
    timestamp: at,
    payload,
    release: async () => {
      await store.release(deliveryId);
    },
  };
}
