// The Management API's HTTP layer (docs/spec/README.md chapter 19, "Management API"; docs/adr/
// 0025): server-side calls with a Management Token and the scope the endpoint needs, 120 requests
// a minute per token, no CORS (a browser request from another origin is refused), JSON errors
// `{ error: { code, message, details } }`. Unknown endpoints answer 404, wrong methods 405; when
// the database cannot be reached, 503. Every answer is `Cache-Control: no-store`. Operations of an
// optional module answer 404 while it is off (docs/adr/0035, 0049). The admin search has limits of
// its own: fewer searches a minute per token and few at once, so that it cannot take every
// database connection (docs/adr/0049).
import {
  MANAGEMENT_API_PREFIX,
  MANAGEMENT_RATE_LIMIT,
  MANAGEMENT_SEARCH_CONCURRENCY,
  MANAGEMENT_SEARCH_RATE_LIMIT,
} from '@bluepax/cms-client/manage';
import type { SystemStatus } from '@bluepax/cms-client/manage';
import type { Database } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { bearer, errorResponse, jsonResponse, rateLimited } from '../api-http.ts';
import { log } from '../log.ts';
import { authenticateToken } from '../modules/api/tokens.ts';
import { SlidingWindowLimiter } from '../security/rate-limit.ts';
import { activeModules } from '../instance.ts';
import { registry } from '../modules.ts';
import { databaseReachable } from '../system/status.ts';
import { ManageError } from './errors.ts';
import { manageOpenApiDocument } from './openapi.ts';
import { matchManageOperation } from './operations.ts';

export const MANAGEMENT_PREFIX = MANAGEMENT_API_PREFIX;
/** Requests with an unknown token per client address and minute, against guessing. */
export const INVALID_TOKEN_LIMIT = 60;

const tokenLimiter = new SlidingWindowLimiter(MANAGEMENT_RATE_LIMIT, 60_000);
const invalidLimiter = new SlidingWindowLimiter(INVALID_TOKEN_LIMIT, 60_000);
const searchLimiter = new SlidingWindowLimiter(MANAGEMENT_SEARCH_RATE_LIMIT, 60_000);

/** How many requests may run at once; one more is refused, not queued. */
export class ConcurrencyGate {
  #running = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }

  /** Takes a place, or null when all are taken; call the returned function when done. */
  enter(): (() => void) | null {
    if (this.#running >= this.limit) return null;
    this.#running += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.#running -= 1;
    };
  }
}

const searchGate = new ConcurrencyGate(MANAGEMENT_SEARCH_CONCURRENCY);

export interface ManageDeps {
  db: Database;
  /** The CMS's own origin: the only one a browser may call from (the admin's console). */
  origin: string;
  clientIp: string | null;
  /** Where the origin check of the frontend is queued. */
  jobs: Pick<Jobs, 'send'>;
  systemStatus: () => Promise<SystemStatus>;
  now?: Date;
  /** Defaults to the process-wide limiters; tests pass their own. */
  limiters?: {
    token: SlidingWindowLimiter;
    invalid: SlidingWindowLimiter;
    search?: SlidingWindowLimiter;
    searchGate?: ConcurrencyGate;
  };
}

/** Answers one request under `/api/manage/v1`. */
export async function handleManageRequest(request: Request, deps: ManageDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.slice(MANAGEMENT_PREFIX.length) || '/';
  try {
    // No CORS: a browser on another site gets nothing, not even a preflight.
    const origin = request.headers.get('origin');
    if (origin && origin !== deps.origin) {
      return errorResponse(403, 'origin_not_allowed', 'The Management API is for servers only');
    }

    if (path === '/openapi.json' && (request.method === 'GET' || request.method === 'HEAD')) {
      return jsonResponse(request, manageOpenApiDocument(), {
        'Cache-Control': 'public, max-age=300',
      });
    }

    const match = matchManageOperation(request.method, path);
    if (!match) return errorResponse(404, 'not_found', 'Unknown endpoint');
    if ('methods' in match) {
      return errorResponse(405, 'method_not_allowed', 'Method not allowed', undefined, {
        Allow: match.methods.join(', '),
      });
    }

    const now = deps.now ?? new Date();
    const token = bearer(request);
    if (token === null) {
      return errorResponse(401, 'unauthorized', 'A Management Token is required', undefined, {
        'WWW-Authenticate': 'Bearer',
      });
    }
    const auth = token ? await authenticateToken(deps.db, 'management', token, now) : null;
    if (!auth) {
      const limited = (deps.limiters?.invalid ?? invalidLimiter).hit(
        deps.clientIp ?? 'unknown',
        now.getTime(),
      );
      if (!limited.allowed) return rateLimited(limited.retryAfterMs, {});
      return errorResponse(
        401,
        'invalid_token',
        'The token is unknown, revoked or expired',
        undefined,
        { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
      );
    }
    const { operation, params } = match;
    if (!auth.scopes.has(operation.scope)) {
      return errorResponse(
        403,
        'insufficient_scope',
        `The token lacks the ${operation.scope} scope`,
        { scope: operation.scope },
      );
    }
    const limiter = deps.limiters?.token ?? tokenLimiter;
    const limit = limiter.hit(auth.id, now.getTime());
    if (!limit.allowed) return rateLimited(limit.retryAfterMs, {});

    const rateHeaders = {
      'X-RateLimit-Limit': String(limiter.limit),
      'X-RateLimit-Remaining': String(limit.remaining),
    };
    // Like the Delivery API: once the token is known, a module that is off has no endpoints.
    const active = await activeModules(deps.db, registry);
    if (operation.module && !active.has(operation.module)) {
      return errorResponse(404, 'not_found', 'Unknown endpoint', undefined, rateHeaders);
    }
    // PostgreSQL text cannot hold U+0000: a path parameter with one names nothing.
    if (Object.values(params).some((value) => value.includes('\0'))) {
      return errorResponse(404, 'not_found', 'Not found', undefined, rateHeaders);
    }
    let leave: (() => void) | null = null;
    if (operation.limit === 'search') {
      // Refused at the gate, a search does not count against the minute.
      leave = (deps.limiters?.searchGate ?? searchGate).enter();
      if (!leave) return rateLimited(1000, rateHeaders);
      const searches = (deps.limiters?.search ?? searchLimiter).hit(auth.id, now.getTime());
      if (!searches.allowed) {
        leave();
        return rateLimited(searches.retryAfterMs, rateHeaders);
      }
    }
    let result;
    try {
      result = await operation.handler({
        db: deps.db,
        jobs: deps.jobs,
        origin: deps.origin,
        clientIp: deps.clientIp,
        tokenId: auth.id,
        params,
        active,
        request,
        query: url.searchParams,
        systemStatus: deps.systemStatus,
      });
    } catch (error) {
      if (!(error instanceof ManageError)) throw error;
      return errorResponse(error.status, error.code, error.message, error.details, rateHeaders);
    } finally {
      leave?.();
    }
    return jsonResponse(
      request,
      result.body,
      { 'Cache-Control': 'no-store', ...rateHeaders, ...result.headers },
      operation.etag === true,
      operation.status,
    );
  } catch (error) {
    if (!(await databaseReachable(deps.db))) {
      log('warn', 'management request without a database', { path });
      return errorResponse(503, 'unavailable', 'The database cannot be reached');
    }
    log('error', 'management request failed', { path, error: String(error) });
    return errorResponse(500, 'internal_error', 'Something went wrong');
  }
}
