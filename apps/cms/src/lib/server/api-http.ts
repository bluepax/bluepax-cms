// What the token APIs (Delivery and Management, docs/spec/README.md chapter 15, "约定"; docs/adr/
// 0012, 0025) answer alike: JSON errors `{ error: { code, message, details } }`, the bearer token
// of a request, 429 with `Retry-After`, and JSON bodies with an `ETag` and 304 on `If-None-Match`.
import { createHash } from 'node:crypto';

export function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: { code, message, ...(details && { details }) } }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

/**
 * The token of `Authorization: Bearer …`: null without the header, empty when the header is not
 * a single bearer token.
 */
export function bearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const [scheme, value, ...rest] = header.trim().split(/ +/);
  if (rest.length > 0 || !value || scheme?.toLowerCase() !== 'bearer') return '';
  return value;
}

export function etagOf(body: string): string {
  return `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
}

export function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((v) => v.trim().replace(/^W\//, ''))
    .some((v) => v === etag || v === '*');
}

export function rateLimited(retryAfterMs: number, headers: Record<string, string>): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return errorResponse(
    429,
    'rate_limited',
    'Too many requests',
    { retryAfter: seconds },
    { ...headers, 'Retry-After': String(seconds) },
  );
}

/** A JSON response, by default with an ETag and 304 when the client already has this body. */
export function jsonResponse(
  request: Request,
  body: unknown,
  headers: Record<string, string>,
  conditional = true,
  status = 200,
): Response {
  const text = JSON.stringify(body);
  const all: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  };
  if (conditional) {
    const etag = etagOf(text);
    all.ETag = etag;
    if (matchesEtag(request.headers.get('if-none-match'), etag)) {
      delete all['Content-Type'];
      return new Response(null, { status: 304, headers: all });
    }
  }
  return new Response(request.method === 'HEAD' ? null : text, { status, headers: all });
}
