// Storage abstraction, see docs/spec/README.md chapter 10 ("驱动接口"). Every file read or write
// goes through a StorageDriver; business code never touches paths or object storage SDKs.
// Built-in drivers: `local` and `r2` (docs/adr/0027). A new driver only implements this interface
// and registers its factory in `DRIVERS`.
import type { Readable } from 'node:stream';

export interface ObjectInfo {
  key: string;
  size: number;
  modifiedAt: Date;
  /** Drivers that store response headers with the object (R2) return them; local does not. */
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  /** SHA-256 (hex) recorded with the object at `put`, when the driver stores it (R2). */
  sha256?: string;
}

export interface PutOptions {
  /** MIME type the object is served with. */
  contentType: string;
  /** `Cache-Control` for drivers that store response headers with the object (R2). */
  cacheControl?: string;
  /**
   * `Content-Disposition` for drivers that store response headers with the object (R2), e.g.
   * `attachment` for SVG files on a mirror (docs/adr/0029).
   */
  contentDisposition?: string;
  /**
   * Length of a stream body in bytes. Drivers that send the body over HTTP (R2) need it for a
   * stream; a byte array carries its own length.
   */
  size?: number;
  /** SHA-256 of the body (hex), stored with the object where the driver can (R2). */
  sha256?: string;
}

/** The response headers a driver stores with an object (R2); see `StorageDriver.setHeaders`. */
export interface ObjectHeaders {
  contentType: string;
  cacheControl?: string;
  contentDisposition?: string;
  sha256?: string;
}

/** Inclusive byte range, as in an HTTP `Range` header. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface StorageDriver {
  /** Driver name as recorded in `media_objects.driver`, e.g. `local`. */
  readonly name: string;
  /** Writes an object, replacing any object with the same key. */
  put(key: string, body: Uint8Array | Readable, options: PutOptions): Promise<ObjectInfo>;
  /** The object's bytes (or a range of them), or null when it does not exist. */
  get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array> | null>;
  stat(key: string): Promise<ObjectInfo | null>;
  /** Removes an object; removing a missing object is not an error. */
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  /** Objects whose key starts with `prefix`, in key order. */
  list(prefix?: string): AsyncIterable<ObjectInfo>;
  /** URL the object is served at by this driver. */
  publicUrl(key: string): string;
  /**
   * Replaces the response headers stored with an existing object without sending its bytes
   * again, e.g. a new `Cache-Control` after the media cache lifetime changed (chapter 10).
   * Only drivers that store headers have it; the local source sets them per request.
   */
  setHeaders?(key: string, headers: ObjectHeaders): Promise<void>;
}

export class StorageKeyError extends Error {
  override name = 'StorageKeyError';
}

/**
 * A storage request that failed. `code` is the service's error code (e.g. `AccessDenied`,
 * `NoSuchBucket`, `SignatureDoesNotMatch`), or `network`, `timeout` or `http_<status>` when the
 * service gave none; `status` is the HTTP status, null when no response arrived.
 */
export class StorageError extends Error {
  override name = 'StorageError';
  readonly code: string;
  readonly status: number | null;

  constructor(message: string, code: string, status: number | null, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.status = status;
  }
}

const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * Checks that a key is a relative path of safe segments, so no driver can be made to read or
 * write outside its root: no leading slash, no `.` or `..`, no backslashes or empty segments.
 */
export function assertValidKey(key: string): void {
  if (key.length === 0 || key.length > 512) throw new StorageKeyError(`invalid key "${key}"`);
  for (const segment of key.split('/')) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
      throw new StorageKeyError(`invalid key "${key}"`);
    }
  }
}
