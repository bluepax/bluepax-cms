// r2 driver (docs/spec/README.md chapter 10; docs/adr/0027): Cloudflare R2 through its S3
// compatible API. Requests are signed with AWS Signature V4 by `aws4fetch` (MIT, no
// dependencies) and sent with `fetch`; the few XML answers are read by xml.ts. Keys are used
// path-style (`<endpoint>/<bucket>/<key>`), exactly as the local driver lays out its files.
// R2 keeps `Content-Type`, `Cache-Control`, `Content-Disposition` and the object's SHA-256
// (`x-amz-meta-sha256`) with every object, so the public domain serves the right headers and a
// later check can compare checksums without downloading.
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { AwsV4Signer } from 'aws4fetch';
import {
  assertValidKey,
  StorageError,
  StorageKeyError,
  type ByteRange,
  type ObjectHeaders,
  type ObjectInfo,
  type PutOptions,
  type StorageDriver,
} from './driver.ts';
import { withoutTrailingSlashes } from './local.ts';
import { xmlElements, xmlText } from './xml.ts';

/** Jurisdictions of R2 buckets that have their own S3 endpoint (chapter 10). */
export const R2_JURISDICTIONS = ['default', 'eu', 'fedramp'] as const;
export type R2Jurisdiction = (typeof R2_JURISDICTIONS)[number];

/** R2 signs with this region; `us-east-1` and empty are aliases of it. */
const REGION = 'auto';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;
const EMPTY_SHA256 = createHash('sha256').digest('hex');

/** A Cloudflare account ID: 32 lowercase hex digits. */
export function isR2AccountId(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value);
}

/** R2 bucket names: 3–63 lowercase letters, digits and hyphens, not starting or ending with `-`. */
export function isR2BucketName(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value);
}

/** The account's S3 endpoint for a jurisdiction, e.g. `https://<id>.eu.r2.cloudflarestorage.com`. */
export function r2Endpoint(accountId: string, jurisdiction: R2Jurisdiction = 'default'): string {
  if (!isR2AccountId(accountId)) throw new Error('invalid R2 account ID');
  const zone = jurisdiction === 'default' ? '' : `.${jurisdiction}`;
  return `https://${accountId}${zone}.r2.cloudflarestorage.com`;
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3ConnectionOptions extends S3Credentials {
  /** Base URL of the S3 API, without a bucket. */
  endpoint: string;
  fetch?: typeof fetch | undefined;
  /** How long to wait for an answer, in ms (default 30 s); uploads get a second more per MB. */
  timeoutMs?: number | undefined;
  /** Extra attempts for requests that can be sent again (5xx, 429, no answer); default 2. */
  retries?: number | undefined;
}

interface RequestOptions {
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** A byte array is signed (its SHA-256 goes into the signature); a stream is sent unsigned. */
  body?: Uint8Array | ReadableStream<Uint8Array>;
  /** Keep the timeout running until the body is read (all but object downloads). */
  readBody?: boolean;
  timeoutMs?: number;
}

export interface S3Response {
  status: number;
  headers: Headers;
  /** The body as text when `readBody` was set. */
  text: string;
  /** The unread body of a download. */
  body: ReadableStream<Uint8Array> | null;
}

/** RFC 3986 encoding as SigV4 expects it: `encodeURIComponent` plus `!'()*`. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Signed requests to one S3 endpoint, with a timeout and retries. Used by the r2 driver and by
 * the test helpers (bucket set-up); not part of the package's public API.
 */
export class S3Connection {
  readonly endpoint: string;
  readonly #credentials: S3Credentials;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #retries: number;
  /** Signing keys per day, as aws4fetch caches them. */
  readonly #cache = new Map<string, ArrayBuffer>();

  constructor(options: S3ConnectionOptions) {
    this.endpoint = withoutTrailingSlashes(options.endpoint);
    this.#credentials = {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
    };
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retries = options.retries ?? DEFAULT_RETRIES;
  }

  /** `path` is `/<bucket>` or `/<bucket>/<key>`, already safe to put in a URL. */
  async request(method: string, path: string, options: RequestOptions = {}): Promise<S3Response> {
    const query = Object.entries(options.query ?? {})
      .map(([k, v]) => (v === '' ? encodeRfc3986(k) : `${encodeRfc3986(k)}=${encodeRfc3986(v)}`))
      .join('&');
    const url = `${this.endpoint}${path}${query ? `?${query}` : ''}`;
    const body = options.body;
    const stream = body instanceof ReadableStream;
    const headers = new Headers(options.headers);
    if (!stream) {
      const hash = body ? createHash('sha256').update(body).digest('hex') : EMPTY_SHA256;
      headers.set('x-amz-content-sha256', hash);
    } else {
      headers.set('x-amz-content-sha256', 'UNSIGNED-PAYLOAD');
    }
    // A stream can be read only once; everything else may be sent again.
    const retries = stream ? 0 : this.#retries;
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;

    for (let attempt = 0; ; attempt++) {
      const signer = new AwsV4Signer({
        method,
        url,
        headers,
        body: stream ? null : ((body as RequestInit['body']) ?? null),
        ...this.#credentials,
        service: 's3',
        region: REGION,
        cache: this.#cache,
      });
      const signed = await signer.sign();
      // Cloudflare compresses some types (SVG, ICO, text) for a client that accepts gzip, and
      // `fetch` accepts it unless told otherwise: a HEAD then has no Content-Length, so a size
      // check fails (found on real R2, docs/adr/0033). Ask for the stored bytes. The header stays
      // out of the signature: a proxy may rewrite it.
      const sent = new Headers(signed.headers);
      sent.set('accept-encoding', 'identity');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await this.#fetch(signed.url, {
          method,
          headers: sent,
          body: (body as RequestInit['body']) ?? null,
          signal: controller.signal,
          ...(stream ? { duplex: 'half' } : {}),
        } as RequestInit);
        const retry = (response.status >= 500 || response.status === 429) && attempt < retries;
        if (retry) {
          await response.body?.cancel();
          await wait(backoff(attempt));
          continue;
        }
        const text = options.readBody || response.status >= 300 ? await response.text() : '';
        return {
          status: response.status,
          headers: response.headers,
          text,
          body: options.readBody || response.status >= 300 ? null : response.body,
        };
      } catch (error) {
        if (error instanceof StorageError) throw error;
        if (attempt < retries) {
          await wait(backoff(attempt));
          continue;
        }
        const timedOut = controller.signal.aborted;
        throw new StorageError(
          `${method} ${path}: ${timedOut ? 'no answer in time' : 'request failed'}`,
          timedOut ? 'timeout' : 'network',
          null,
          { cause: error },
        );
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

/** 200 ms, 400 ms, 800 ms … with jitter. */
function backoff(attempt: number): number {
  return 200 * 2 ** attempt * (0.5 + Math.random() / 2);
}

/** The error a failed answer stands for: the service's code and message when it sent them. */
export function s3Error(method: string, path: string, response: S3Response): StorageError {
  const code = xmlText(response.text, 'Code') ?? `http_${response.status}`;
  const message = xmlText(response.text, 'Message') ?? '';
  return new StorageError(
    `${method} ${path}: ${code}${message ? ` (${message})` : ''}`,
    code,
    response.status,
  );
}

export interface R2DriverOptions extends S3Credentials {
  accountId: string;
  jurisdiction?: R2Jurisdiction;
  bucket: string;
  /**
   * Public domain the bucket is served at, e.g. `https://media.example.com`. A private bucket
   * (the off-site backups, docs/adr/0032) has none: `publicUrl` then throws.
   */
  publicBaseUrl?: string | undefined;
  /**
   * S3 endpoint used instead of the account's R2 endpoint. Development and tests only: a local
   * S3 emulator (docs/adr/0027).
   */
  endpoint?: string | undefined;
  fetch?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  retries?: number | undefined;
}

/** Characters a key or list prefix may contain (see assertValidKey). */
function assertValidPrefix(prefix: string): void {
  if (prefix === '') return;
  // The prefix may end in `/` or in the middle of a segment; its complete segments must be valid.
  const complete = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  try {
    assertValidKey(complete);
  } catch {
    throw new StorageKeyError(`invalid prefix "${prefix}"`);
  }
}

function headersInfo(key: string, headers: Headers): ObjectInfo {
  const info: ObjectInfo = {
    key,
    size: Number(headers.get('content-length') ?? 0),
    modifiedAt: new Date(headers.get('last-modified') ?? Date.now()),
  };
  const contentType = headers.get('content-type');
  const cacheControl = headers.get('cache-control');
  const contentDisposition = headers.get('content-disposition');
  const sha256 = headers.get('x-amz-meta-sha256');
  if (contentType) info.contentType = contentType;
  if (cacheControl) info.cacheControl = cacheControl;
  if (contentDisposition) info.contentDisposition = contentDisposition;
  if (sha256) info.sha256 = sha256;
  return info;
}

function objectHeaders(headers: ObjectHeaders): Record<string, string> {
  return {
    'content-type': headers.contentType,
    ...(headers.cacheControl ? { 'cache-control': headers.cacheControl } : {}),
    ...(headers.contentDisposition ? { 'content-disposition': headers.contentDisposition } : {}),
    ...(headers.sha256 ? { 'x-amz-meta-sha256': headers.sha256 } : {}),
  };
}

export function createR2Driver(options: R2DriverOptions): StorageDriver {
  if (!isR2BucketName(options.bucket)) throw new Error(`invalid R2 bucket "${options.bucket}"`);
  const connection = new S3Connection({
    endpoint: options.endpoint ?? r2Endpoint(options.accountId, options.jurisdiction),
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
    retries: options.retries,
  });
  const base =
    options.publicBaseUrl === undefined ? null : withoutTrailingSlashes(options.publicBaseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bucketPath = `/${options.bucket}`;
  const pathOf = (key: string) => {
    assertValidKey(key);
    return `${bucketPath}/${key.split('/').map(encodeRfc3986).join('/')}`;
  };

  async function head(key: string): Promise<ObjectInfo | null> {
    const path = pathOf(key);
    const response = await connection.request('HEAD', path, { readBody: true });
    if (response.status === 404) return null;
    if (response.status !== 200) throw s3Error('HEAD', path, response);
    return headersInfo(key, response.headers);
  }

  return {
    name: 'r2',

    async put(key, body, putOptions: PutOptions) {
      const path = pathOf(key);
      let payload: Uint8Array | ReadableStream<Uint8Array>;
      let size: number;
      let sha256 = putOptions.sha256;
      if (body instanceof Readable) {
        if (putOptions.size === undefined) throw new Error('r2: a stream body needs its size');
        size = putOptions.size;
        payload = Readable.toWeb(body) as ReadableStream<Uint8Array>;
      } else {
        size = body.byteLength;
        payload = body;
        const actual = createHash('sha256').update(body).digest('hex');
        if (sha256 && sha256 !== actual) throw new Error(`r2: sha256 of "${key}" does not match`);
        sha256 = actual;
      }
      const headers = objectHeaders({ ...putOptions, ...(sha256 ? { sha256 } : {}) });
      if (body instanceof Readable) headers['content-length'] = String(size);
      const response = await connection.request('PUT', path, {
        body: payload,
        headers,
        readBody: true,
        // A second for every MB on top of the usual wait, so large videos are not cut off.
        timeoutMs: timeoutMs + Math.ceil(size / 1_000_000) * 1000,
      });
      if (response.status !== 200) throw s3Error('PUT', path, response);
      const info: ObjectInfo = {
        key,
        size,
        modifiedAt: new Date(),
        contentType: putOptions.contentType,
      };
      if (putOptions.cacheControl) info.cacheControl = putOptions.cacheControl;
      if (putOptions.contentDisposition) info.contentDisposition = putOptions.contentDisposition;
      if (sha256) info.sha256 = sha256;
      return info;
    },

    async get(key, range?: ByteRange) {
      const path = pathOf(key);
      const response = await connection.request('GET', path, {
        headers: range ? { range: `bytes=${range.start}-${range.end}` } : {},
      });
      if (response.status === 404) return null;
      if (response.status !== 200 && response.status !== 206) throw s3Error('GET', path, response);
      return response.body ?? new Response(new Uint8Array()).body!;
    },

    stat: head,

    async delete(key) {
      const path = pathOf(key);
      const response = await connection.request('DELETE', path, { readBody: true });
      // S3 answers 204 even for a missing key; some services answer 404.
      if (response.status === 404 || (response.status >= 200 && response.status < 300)) return;
      throw s3Error('DELETE', path, response);
    },

    async exists(key) {
      return (await head(key)) !== null;
    },

    async *list(prefix = '') {
      assertValidPrefix(prefix);
      let token: string | null = null;
      do {
        const query: Record<string, string> = { 'list-type': '2', 'max-keys': '1000' };
        if (prefix) query.prefix = prefix;
        if (token) query['continuation-token'] = token;
        const response = await connection.request('GET', bucketPath, { query, readBody: true });
        if (response.status !== 200) throw s3Error('GET', bucketPath, response);
        for (const entry of xmlElements(response.text, 'Contents')) {
          const key = xmlText(entry, 'Key');
          if (key === null) continue;
          yield {
            key,
            size: Number(xmlText(entry, 'Size') ?? 0),
            modifiedAt: new Date(xmlText(entry, 'LastModified') ?? 0),
          };
        }
        token =
          xmlText(response.text, 'IsTruncated') === 'true'
            ? xmlText(response.text, 'NextContinuationToken')
            : null;
      } while (token);
    },

    publicUrl(key) {
      assertValidKey(key);
      if (base === null) throw new Error(`r2: bucket "${options.bucket}" has no public domain`);
      return `${base}/${key}`;
    },

    async setHeaders(key, headers) {
      const path = pathOf(key);
      const response = await connection.request('PUT', path, {
        headers: {
          ...objectHeaders(headers),
          'x-amz-copy-source': path,
          'x-amz-metadata-directive': 'REPLACE',
        },
        readBody: true,
      });
      // A copy can fail after the 200 status went out; the body then holds an <Error>.
      if (response.status !== 200 || xmlText(response.text, 'Code') !== null) {
        throw s3Error('PUT', path, response);
      }
    },
  };
}

/** A key no media object can have, for connection tests (chapter 10, "测试连接"). */
export function connectionTestKey(): string {
  return `_bluepax/connection-test/${randomUUID()}.txt`;
}
