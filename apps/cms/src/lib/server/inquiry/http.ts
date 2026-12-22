// The Inquiry API's HTTP layer (docs/spec/README.md chapters 11 and 15; docs/adr/0044): the
// frontend's server submits with the form key. Order matters: the module switch first (404, as if
// there were no such API), then the key, and only then are the visitor's address and browser
// read from the headers. No CORS: a browser request from another origin is refused.
import {
  CLIENT_IP_HEADER,
  CLIENT_UA_HEADER,
  INQUIRY_API_PREFIX,
  MAX_INQUIRY_BODY_BYTES,
} from '@bluepax/cms-client';
import { inquiryRequestSchema } from '@bluepax/cms-client/contract';
import type { ModuleRegistry } from '@bluepax/core';
import type { Database } from '@bluepax/db';
import type { InquiriesConfig } from '@bluepax/presets';
import { bearer, errorResponse, jsonResponse, rateLimited } from '../api-http.ts';
import { activeModules, instanceSettings } from '../instance.ts';
import { log } from '../log.ts';
import { validFormKey } from '../modules/api/frontend.ts';
import { receiveInquiry, type Submission } from '../modules/inquiries/receive.ts';
import type { TurnstileOptions } from '../modules/inquiries/turnstile.ts';
import { SlidingWindowLimiter } from '../security/rate-limit.ts';
import { databaseReachable } from '../system/status.ts';
import { canonicalIp, limitKey } from './client-ip.ts';
import { inquiryOpenApiDocument } from './openapi.ts';

export const INQUIRY_PREFIX = INQUIRY_API_PREFIX;
/** Requests with an unknown key per client address and minute, against guessing. */
export const INVALID_KEY_LIMIT = 60;
/**
 * Requests per visitor and window, whatever becomes of them, as a multiple of the submissions
 * allowed: a visitor who corrects mistakes never gets there.
 */
export const ATTEMPTS_FACTOR = 10;

/** The limiters of one process; new ones when an admin changes the limit. */
export class InquiryLimiters {
  readonly invalid = new SlidingWindowLimiter(INVALID_KEY_LIMIT, 60_000);
  #submissions: SlidingWindowLimiter | undefined;
  #attempts: SlidingWindowLimiter | undefined;

  for({ max, windowMinutes }: InquiriesConfig['rateLimit']) {
    const windowMs = windowMinutes * 60_000;
    if (this.#submissions?.limit !== max || this.#submissions.windowMs !== windowMs) {
      this.#submissions = new SlidingWindowLimiter(max, windowMs);
      this.#attempts = new SlidingWindowLimiter(max * ATTEMPTS_FACTOR, windowMs);
    }
    return { submissions: this.#submissions!, attempts: this.#attempts! };
  }
}

const processLimiters = new InquiryLimiters();

export interface InquiryDeps {
  db: Database;
  registry: ModuleRegistry;
  /** The CMS's own origin: the only one a browser may call from. */
  origin: string;
  /** Who connects, normally the frontend's server. */
  clientIp: string | null;
  turnstile: TurnstileOptions;
  now?: Date;
  /** Defaults to the process-wide limiters; tests pass their own. */
  limiters?: InquiryLimiters;
}

/** Deeper than anything a form has; a body nested thousands of times would exhaust the stack. */
const MAX_DEPTH = 10;

/** A copy of a JSON value with every text replaced by what `change` makes of it. */
function mapTexts(value: unknown, change: (text: string) => string, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new SyntaxError('nested too deeply');
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((item) => mapTexts(item, change, depth + 1));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [change(key), mapTexts(item, change, depth + 1)]),
  );
}

/**
 * Texts PostgreSQL can store (docs/adr/0046). Half a character — a lone surrogate, as left by a
 * script that cuts a text in an emoji — is nothing the visitor could correct: it becomes U+FFFD.
 * U+0000 is no accident and refuses the body, except in what only says where the visitor came
 * from, which never stands in the way of an inquiry.
 */
function readBody(text: string): unknown {
  const body: unknown = JSON.parse(text);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const { attribution, sourceUrl, ...rest } = body as Record<string, unknown>;
  const origin = mapTexts({ attribution, sourceUrl }, (value) =>
    value.replaceAll('\0', '').toWellFormed(),
  );
  const inquiry = mapTexts(rest, (value) => {
    if (value.includes('\0')) throw new SyntaxError('U+0000 in JSON');
    return value.toWellFormed();
  });
  return { ...(inquiry as object), ...(origin as object) };
}

/** The body, or the answer that refuses it. */
async function readSubmission(request: Request): Promise<Submission | Response> {
  const tooLarge = () => errorResponse(413, 'payload_too_large', 'The request body is too large');
  if (Number(request.headers.get('content-length') ?? 0) > MAX_INQUIRY_BODY_BYTES) {
    return tooLarge();
  }
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_INQUIRY_BODY_BYTES) return tooLarge();
  let value: unknown;
  try {
    value = readBody(text);
  } catch {
    return errorResponse(400, 'invalid_body', 'The request body is not JSON');
  }
  const parsed = inquiryRequestSchema.safeParse(value);
  if (!parsed.success) {
    return errorResponse(400, 'invalid_body', 'The request body does not match the schema', {
      fields: [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))],
    });
  }
  return parsed.data;
}

/** Answers one request under `/api/inquiry/v1`. */
export async function handleInquiryRequest(request: Request, deps: InquiryDeps): Promise<Response> {
  const path = new URL(request.url).pathname.slice(INQUIRY_PREFIX.length) || '/';
  try {
    const active = await activeModules(deps.db, deps.registry);
    if (!active.has('inquiries')) return errorResponse(404, 'not_found', 'Unknown endpoint');
    const origin = request.headers.get('origin');
    if (origin && origin !== deps.origin) {
      return errorResponse(403, 'origin_not_allowed', 'The Inquiry API is for servers only');
    }
    if (path === '/openapi.json' && (request.method === 'GET' || request.method === 'HEAD')) {
      return jsonResponse(request, inquiryOpenApiDocument(), {
        'Cache-Control': 'public, max-age=300',
      });
    }
    if (path !== '/inquiries') return errorResponse(404, 'not_found', 'Unknown endpoint');
    if (request.method !== 'POST') {
      return errorResponse(405, 'method_not_allowed', 'Method not allowed', undefined, {
        Allow: 'POST',
      });
    }

    const now = deps.now ?? new Date();
    const limiters = deps.limiters ?? processLimiters;
    const key = bearer(request);
    if (!key || !(await validFormKey(deps.db, key, now))) {
      const limited = limiters.invalid.hit(deps.clientIp ?? 'unknown', now.getTime());
      if (!limited.allowed) return rateLimited(limited.retryAfterMs, {});
      return errorResponse(
        401,
        key === null ? 'unauthorized' : 'invalid_token',
        key === null ? 'The form key is required' : 'The form key is not the current one',
        undefined,
        { 'WWW-Authenticate': key === null ? 'Bearer' : 'Bearer error="invalid_token"' },
      );
    }

    const ip = canonicalIp(request.headers.get(CLIENT_IP_HEADER));
    if (!ip) {
      return errorResponse(
        400,
        'client_ip_required',
        `${CLIENT_IP_HEADER} must be the visitor's IP address`,
      );
    }
    const config = await instanceSettings(deps.db);
    const { submissions, attempts } = limiters.for(config.inquiries.rateLimit);
    const attempt = attempts.hit(limitKey(ip), now.getTime());
    if (!attempt.allowed) return rateLimited(attempt.retryAfterMs, {});
    const submission = await readSubmission(request);
    if (submission instanceof Response) return submission;

    const outcome = await receiveInquiry(
      submission,
      { ip, userAgent: (request.headers.get(CLIENT_UA_HEADER) ?? '').trim().slice(0, 1000) },
      {
        db: deps.db,
        config,
        active,
        now,
        turnstile: deps.turnstile,
        limit: () => {
          const hit = submissions.hit(limitKey(ip), now.getTime());
          return hit.allowed ? null : { retryAfterMs: hit.retryAfterMs };
        },
      },
    );
    switch (outcome.status) {
      case 'received':
        return jsonResponse(request, outcome.inquiry, { 'Cache-Control': 'no-store' }, false, 201);
      case 'limited':
        return rateLimited(outcome.retryAfterMs, {});
      case 'invalid_locale':
        return errorResponse(400, 'invalid_locale', 'locale must be a content language', {
          languages: outcome.languages,
        });
      case 'outdated':
        return errorResponse(
          422,
          'form_outdated',
          'The form has changed: read GET /site again and let the visitor fill it in anew',
        );
      case 'turnstile':
        return errorResponse(422, 'turnstile_failed', 'Turnstile did not pass the visitor');
      case 'invalid':
        return errorResponse(422, 'invalid_values', 'Some fields are not filled in correctly', {
          errors: outcome.errors,
        });
    }
  } catch (error) {
    if (!(await databaseReachable(deps.db))) {
      log('warn', 'inquiry request without a database', { path });
      return errorResponse(503, 'unavailable', 'The database cannot be reached');
    }
    // The error can quote the query with the visitor's data: only its name is logged.
    const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : null;
    log('error', 'inquiry request failed', {
      path,
      error: error instanceof Error ? error.name : 'unknown',
      ...(typeof cause?.code === 'string' && { code: cause.code }),
    });
    return errorResponse(500, 'internal_error', 'Something went wrong');
  }
}
