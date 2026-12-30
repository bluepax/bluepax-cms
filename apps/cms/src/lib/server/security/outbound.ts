// Requests the CMS sends to addresses an admin entered, other than webhooks: the R2 public domain
// in "测试连接" (docs/adr/0027), later the frontend pages of the origin check (chapter 10) and the
// providers of AI writing and translation, which are sent a POST (docs/adr/0074). The same
// rules as for webhooks apply (webhooks/target.ts): http(s) only, every address the host resolves
// to is checked, the connection uses only the checked addresses (no DNS rebinding), no redirects
// are followed, the answer is read only up to a limit and everything ends after a timeout.
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { resolveTarget, systemResolver, type Resolver } from '../webhooks/target.ts';

export type OutboundError =
  | 'invalid_url'
  | 'dns_failed'
  | 'address_not_allowed'
  | 'timeout'
  | 'tls_failed'
  | 'connection_failed';

export interface OutboundResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** At most `maxBytes` of the body. */
  body: Buffer;
  /** The body was longer than `maxBytes`. */
  truncated: boolean;
}

export type OutboundResult =
  { ok: true; response: OutboundResponse } | { ok: false; error: OutboundError };

export interface OutboundOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  /** The body of a POST, sent as it is. */
  body?: string;
  /** Loopback and private networks; only for development set-ups. */
  allowPrivate: boolean;
  timeoutMs: number;
  maxBytes: number;
  headers?: Record<string, string>;
  resolve?: Resolver;
}

function errorOf(error: unknown): OutboundError {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return 'connection_failed';
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR') return 'timeout';
  if (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code.includes('CERT')) {
    return 'tls_failed';
  }
  if (code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') return 'tls_failed';
  return 'connection_failed';
}

/** Sends one checked request; never throws. */
export async function fetchChecked(
  value: string,
  options: OutboundOptions,
): Promise<OutboundResult> {
  const deadline = Date.now() + options.timeoutMs;
  const target = await resolveTarget(
    value,
    options.allowPrivate,
    options.resolve ?? systemResolver,
  );
  if (!target.ok) return { ok: false, error: target.error };
  const { url, addresses } = target;
  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all)
      callback(
        null,
        addresses.map((a) => ({ ...a })),
      );
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  };
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: OutboundResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const req = send(
      url,
      {
        method: options.method ?? 'GET',
        headers: {
          'user-agent': 'BluePax CMS',
          ...options.headers,
          ...(options.body !== undefined && {
            'content-length': String(Buffer.byteLength(options.body)),
          }),
        },
        lookup,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const done = () =>
          finish({
            ok: true,
            response: {
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).subarray(0, options.maxBytes),
              truncated,
            },
          });
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > options.maxBytes) {
            truncated = true;
            res.destroy();
            done();
          }
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', done);
      },
    );
    const timer = setTimeout(
      () => {
        finish({ ok: false, error: 'timeout' });
        req.destroy();
      },
      Math.max(0, deadline - Date.now()),
    );
    req.on('error', (error) => finish({ ok: false, error: errorOf(error) }));
    req.end(options.body);
  });
}

/** A response header as one string (Node gives repeated headers as arrays). */
export function headerValue(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name.toLowerCase()];
  if (value === undefined) return null;
  return Array.isArray(value) ? value.join(', ') : value;
}
