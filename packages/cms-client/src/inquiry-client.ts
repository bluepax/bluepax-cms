// The client of the Inquiry API (docs/spec/README.md chapter 15; docs/adr/0044): the frontend's
// server passes a visitor's form on to the CMS with the form key. Server-side only, like the
// Delivery client: the key must never reach a browser.
import { apiRoot, isBrowser } from './api-root.ts';
import { DEFAULT_TIMEOUT, type FetchLike, type RequestOptions } from './client.ts';
import type { InquiryReceipt, InquiryRequest } from './contract.ts';
import { CmsError, errorFromResponse, isCmsError } from './errors.ts';
import { CLIENT_IP_HEADER, CLIENT_UA_HEADER, INQUIRY_API_PREFIX } from './inquiry-constants.ts';
import type { InquiryFieldError } from './inquiry-form.ts';

export * from './inquiry-constants.ts';

export interface InquiryClientOptions {
  /** The CMS's public URL, e.g. `https://cms.example.com`. */
  baseUrl: string;
  /** The form key from the CMS's "接入与 API" page. */
  formKey: string;
  fetch?: FetchLike | undefined;
  /** Milliseconds before a request is given up (default 10 000, 0 for none). */
  timeout?: number | undefined;
  /** For tests in a browser-like environment only. */
  dangerouslyAllowBrowser?: boolean | undefined;
}

/** Who submits, as the frontend's server sees them. */
export interface InquiryVisitor {
  /**
   * The visitor's address, as `createClientAddressResolver` finds it: the one Cloudflare
   * reports for requests from Cloudflare's addresses, otherwise the one the gateway
   * reports. Limits and Turnstile go by it, so never pass the frontend server's own.
   */
  ip: string;
  userAgent?: string | null | undefined;
}

export type InquiryResult =
  | { status: 'received'; inquiry: InquiryReceipt }
  /** Show the errors at their fields. */
  | { status: 'invalid'; errors: InquiryFieldError[] }
  /** The form has changed since: read `GET /site` again and let the visitor fill it in anew. */
  | { status: 'outdated' }
  /** Turnstile refused the visitor, or the token is missing: let them try again. */
  | { status: 'unverified' };

export class InquiryClient {
  readonly #root: string;
  readonly #key: string;
  readonly #timeout: number;
  readonly #fetch: FetchLike;

  constructor(options: InquiryClientOptions) {
    if (isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new Error(
        'The BluePax Inquiry client runs on the server only: the form key must never reach a browser',
      );
    }
    if (typeof options.formKey !== 'string' || options.formKey.trim() === '') {
      throw new TypeError('formKey is required (the form key from the CMS)');
    }
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('timeout must be >= 0');
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') throw new TypeError('no fetch function is available');
    this.#fetch = fetchFn;
    this.#root = apiRoot(options.baseUrl, INQUIRY_API_PREFIX);
    this.#key = options.formKey.trim();
    this.#timeout = timeout;
  }

  /** The API root, e.g. `https://cms.example.com/api/inquiry/v1`. */
  get apiUrl(): string {
    return this.#root;
  }

  /**
   * `POST /inquiries`. What the visitor can put right comes back as a result; everything else is
   * thrown as a `CmsError`: 429 (`kind: 'rate_limited'`, with `retryAfter`), a wrong key (401),
   * the module switched off (404), a CMS that cannot be reached. The client itself never repeats
   * it. When `inquiryMayHaveArrived` says so about the error, the inquiry may have been stored all
   * the same: with a `submissionId`, the visitor can send it again without making two of it.
   */
  async submit(
    inquiry: InquiryRequest,
    visitor: InquiryVisitor,
    options?: RequestOptions,
  ): Promise<InquiryResult> {
    const url = `${this.#root}/inquiries`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.#key}`,
      [CLIENT_IP_HEADER]: visitor.ip,
    };
    // Header values are Latin-1 without line breaks.
    const agent = (visitor.userAgent ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 1000);
    if (agent) headers[CLIENT_UA_HEADER] = agent;
    const signals: AbortSignal[] = [];
    if (options?.signal) signals.push(options.signal);
    const timer = this.#timeout > 0 ? AbortSignal.timeout(this.#timeout) : undefined;
    if (timer) signals.push(timer);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(inquiry),
        ...(signal && { signal }),
      });
      if (!response.ok) {
        const error = await errorFromResponse(response, url);
        if (response.status === 422) {
          if (error.code === 'form_outdated') return { status: 'outdated' };
          if (error.code === 'turnstile_failed') return { status: 'unverified' };
          if (error.code === 'invalid_values' && Array.isArray(error.details.errors)) {
            return { status: 'invalid', errors: error.details.errors as InquiryFieldError[] };
          }
        }
        throw error;
      }
      text = await response.text();
    } catch (cause) {
      if (cause instanceof CmsError) throw cause;
      if (options?.signal?.aborted) throw cause;
      const timedOut = timer?.aborted === true;
      throw new CmsError(
        {
          kind: timedOut ? 'timeout' : 'network',
          status: 0,
          code: timedOut ? 'timeout' : 'network_error',
          message: timedOut
            ? `No answer from the CMS within ${this.#timeout} ms`
            : 'The CMS cannot be reached',
          url,
        },
        { cause },
      );
    }
    try {
      return { status: 'received', inquiry: JSON.parse(text) as InquiryReceipt };
    } catch (cause) {
      throw new CmsError(
        {
          kind: 'invalid_response',
          status: response.status,
          code: 'invalid_response',
          message: 'The CMS answered with something that is not JSON',
          url,
        },
        { cause },
      );
    }
  }
}

/** Failures before the request is sent: no address, no connection, no certificate to trust. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
]);

/** Whether an error of `fetch`, or what caused it, says that there never was a connection. */
function neverConnected(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, syscall, cause, errors } = error as Record<string, unknown>;
  if (typeof code === 'string' && NOT_CONNECTED.has(code)) return true;
  if (syscall === 'connect' || syscall === 'getaddrinfo') return true;
  // Several addresses were tried, and each failed in its own way.
  if (Array.isArray(errors) && errors.length > 0) return errors.every(neverConnected);
  return neverConnected(cause);
}

/**
 * Whether an inquiry may have been stored although `submit` threw `error`. False when it
 * certainly was not: the CMS refused it (4xx), or there was no connection to it. True when nobody
 * can tell: no answer in time, a connection that broke, an error of the CMS or a proxy (5xx).
 */
export function inquiryMayHaveArrived(error: unknown): boolean {
  if (!isCmsError(error)) return true;
  if (error.status >= 400 && error.status < 500) return error.status === 408;
  return !(error.kind === 'network' && neverConnected(error.cause));
}

/** An Inquiry API client; see `InquiryClientOptions`. */
export function createInquiryClient(options: InquiryClientOptions): InquiryClient {
  return new InquiryClient(options);
}
