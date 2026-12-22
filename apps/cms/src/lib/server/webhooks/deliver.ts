// One attempt of a webhook delivery, run by the `webhook` queue (docs/spec/README.md chapter 18;
// docs/adr/0022). Every attempt uses the webhook URL and secret as they are now, is signed with
// the time it is sent, takes at most 10 seconds from DNS to the last byte read, follows no
// redirect and keeps at most the first 1024 bytes of the response. 2xx delivers; 410, a URL that
// is not (or no longer) allowed and a switched-off webhook fail at once; anything else is retried
// by the queue until its last retry.
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { schema, type Database, type WebhookAttempt } from '@bluepax/db';
import { WEBHOOK_RETRY_LIMIT, WEBHOOK_TIMEOUT_SECONDS } from '@bluepax/jobs';
import { and, eq, sql } from 'drizzle-orm';
import { decrypt } from '../security/crypto.ts';
import { signedRequest, type SignedRequest } from './signing.ts';
import { resolveTarget, systemResolver, type ResolvedAddress, type Resolver } from './target.ts';

/** At most this much of a response body is read and kept. */
export const RESPONSE_BODY_BYTES = 1024;

/** Why an attempt failed. */
export type AttemptError =
  | 'not_configured'
  | 'invalid_url'
  | 'address_not_allowed'
  | 'dns_failed'
  | 'connection_failed'
  | 'tls_failed'
  | 'timeout'
  | 'redirect'
  | 'gone'
  | 'http_status'
  | 'abandoned';

/** Failures that retrying cannot fix: the delivery fails at once. */
const FINAL_ERRORS: ReadonlySet<string> = new Set([
  'not_configured',
  'invalid_url',
  'address_not_allowed',
  'gone',
]);

export interface PostResult {
  status: number | null;
  error: AttemptError | null;
  body: string | null;
}

function errorCode(error: unknown): AttemptError {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return 'connection_failed';
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR') return 'timeout';
  if (
    code.startsWith('ERR_TLS') ||
    code.startsWith('ERR_SSL') ||
    code.includes('CERT') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  ) {
    return 'tls_failed';
  }
  return 'connection_failed';
}

/** Reads at most `max` bytes of a response, then hangs up. */
function readStart(res: IncomingMessage, max = RESPONSE_BODY_BYTES): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => resolve(Buffer.concat(chunks).subarray(0, max).toString());
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= max) {
        res.destroy();
        done();
      }
    });
    res.on('end', done);
    res.on('close', done);
    res.on('error', done);
  });
}

/**
 * Posts a signed request to checked addresses only: the connection's `lookup` answers with the
 * addresses `resolveTarget` checked, never asking DNS again.
 */
export function postWebhook(
  url: URL,
  addresses: readonly ResolvedAddress[],
  signed: SignedRequest,
  timeoutMs: number,
  /** How much of the response is read; inquiry pushes read more to find the platform's code. */
  maxBytes = RESPONSE_BODY_BYTES,
): Promise<PostResult> {
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all)
      callback(
        null,
        addresses.map((a) => ({ ...a })),
      );
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  };
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: PostResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const req = send(
      url,
      {
        method: 'POST',
        headers: { ...signed.headers, 'Content-Length': Buffer.byteLength(signed.body) },
        lookup,
        // A fresh connection per attempt: nothing is reused past a change of URL or address.
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? null;
        void readStart(res, maxBytes).then((body) => {
          const error: AttemptError | null =
            status === null
              ? 'connection_failed'
              : status >= 200 && status < 300
                ? null
                : status === 410
                  ? 'gone'
                  : status >= 300 && status < 400
                    ? 'redirect'
                    : 'http_status';
          finish({ status, error, body });
        });
      },
    );
    const timer = setTimeout(() => {
      finish({ status: null, error: 'timeout', body: null });
      req.destroy();
    }, timeoutMs);
    req.on('error', (error) => finish({ status: null, error: errorCode(error), body: null }));
    req.end(signed.body);
  });
}

export interface DeliveryServices {
  db: Database;
  /** ENCRYPTION_KEY, which the webhook secret is stored with. */
  key: Buffer;
  /** `BluePax-CMS-Webhook/<version>`. */
  userAgent: string;
  resolve?: Resolver;
  /** Tests shorten it. */
  timeoutMs?: number;
  now?: () => Date;
}

/** Thrown to have the queue retry the delivery; says nothing about the secret or signature. */
export class WebhookAttemptFailed extends Error {
  override name = 'WebhookAttemptFailed';
}

/** Runs one attempt of a delivery: the handler of the `webhook` queue. */
export async function runWebhookDelivery(
  services: DeliveryServices,
  job: { data: { deliveryId: string }; retryCount: number },
): Promise<void> {
  const { db } = services;
  const now = services.now ?? (() => new Date());
  const d = schema.webhookDeliveries;
  const [delivery] = await db.select().from(d).where(eq(d.id, job.data.deliveryId));
  // Deleted by the cleanup, or finished by an earlier run of this job.
  if (!delivery || delivery.status !== 'pending') return;

  const started = now();
  const startedMs = Date.now();
  const timeoutMs = services.timeoutMs ?? WEBHOOK_TIMEOUT_SECONDS * 1000;
  const [frontend] = await db.select().from(schema.frontends);
  let result: PostResult;
  if (!frontend?.webhookUrl || !frontend.webhookSecret) {
    result = { status: null, error: 'not_configured', body: null };
  } else {
    const secret = decrypt(frontend.webhookSecret, services.key);
    let timer: NodeJS.Timeout | undefined;
    const target = await Promise.race([
      resolveTarget(
        frontend.webhookUrl,
        frontend.webhookAllowPrivate,
        services.resolve ?? systemResolver,
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (target === 'timeout') {
      result = { status: null, error: 'timeout', body: null };
    } else if (!target.ok) {
      result = { status: null, error: target.error, body: null };
    } else {
      const signed = signedRequest(delivery, secret, {
        now: now(),
        userAgent: services.userAgent,
      });
      const left = Math.max(1, timeoutMs - (Date.now() - startedMs));
      result = await postWebhook(target.url, target.addresses, signed, left);
    }
  }

  const attempt: WebhookAttempt = {
    n: delivery.attemptCount + 1,
    at: started.toISOString(),
    ms: Date.now() - startedMs,
    status: result.status,
    error: result.error,
    body: result.body,
  };
  const delivered = result.error === null;
  const final =
    delivered || FINAL_ERRORS.has(result.error!) || job.retryCount >= WEBHOOK_RETRY_LIMIT;
  const at = now();
  await db
    .update(d)
    .set({
      attempts: sql`${d.attempts} || ${JSON.stringify([attempt])}::jsonb`,
      attemptCount: sql`${d.attemptCount} + 1`,
      responseStatus: result.status,
      error: result.error,
      lastAttemptAt: started,
      ...(final && delivered && { status: 'delivered' as const, deliveredAt: at }),
      ...(final && !delivered && { status: 'failed' as const, failedAt: at }),
    })
    .where(and(eq(d.id, delivery.id), eq(d.status, 'pending')));
  if (!final) {
    throw new WebhookAttemptFailed(
      `webhook delivery attempt ${attempt.n} failed: ${result.error}${
        result.status === null ? '' : ` (${result.status})`
      }`,
    );
  }
}
