// The Delivery API client of this frontend. Server-only: the token comes from `$app/env/private`
// and `$lib/server` cannot be imported by browser code (SvelteKit refuses to build that).
import {
  createClientAddressResolver,
  createCmsClient,
  memoryCache,
  type CmsClient,
} from '@bluepax/cms-client';
import { BLUEPAX_CMS_URL, BLUEPAX_DELIVERY_TOKEN } from '$app/env/private';
import { notFoundReporter } from './not-found-reports.ts';
import { pathTracker } from './webhook-cache.ts';

let client: CmsClient | undefined;
const cache = memoryCache({ maxEntries: 1000 });
/** Which cached responses each page used, for the webhook endpoint (api/bluepax-webhook). */
const tracker = pathTracker(cache);

function create(): CmsClient {
  if (!BLUEPAX_CMS_URL || !BLUEPAX_DELIVERY_TOKEN) {
    throw new Error('Set BLUEPAX_CMS_URL and BLUEPAX_DELIVERY_TOKEN (see .env.example)');
  }
  return createCmsClient({
    baseUrl: BLUEPAX_CMS_URL,
    token: BLUEPAX_DELIVERY_TOKEN,
    // Revalidates with ETags, and keeps serving cached pages while the CMS is unreachable
    // (chapter 20, frontend checklist step 7).
    cache,
    staleIfError: true,
    onStale: ({ url, error }) => console.warn(`[cms] ${error.code}: serving the cached ${url}`),
  });
}

/**
 * The client for one request, sending through that request's `event.fetch`. With the page's
 * `path`, the responses it uses are recorded, so a webhook naming that path can drop them.
 */
export function cms(fetch: typeof globalThis.fetch, path?: string): CmsClient {
  client ??= create();
  return client.withFetch(path ? tracker.fetchFor(path, fetch) : fetch);
}

/**
 * The 404s this frontend answered, sent to the CMS's 404 log in batches through the Event API
 * (the token needs the `events:write` scope besides `delivery:read`).
 */
const notFound = notFoundReporter((events) => {
  client ??= create();
  return client.reportEvents(events);
});

export function reportNotFound(request: Request, url: URL): void {
  notFound.report({
    path: `${url.pathname}${url.search}`,
    referrer: request.headers.get('referer'),
    userAgent: request.headers.get('user-agent'),
  });
}

let resolveVisitor: ReturnType<typeof createClientAddressResolver> | undefined;

/**
 * The visitor's address, for the inquiry the server passes on. `getClientAddress` gives the
 * connection's address, or the one in the header ADDRESS_HEADER names (a gateway on the same
 * machine); when that address is one of Cloudflare's, the visitor is the one Cloudflare reports
 * in `CF-Connecting-IP`. The ranges come from the CMS and are kept for an hour.
 */
export async function visitorAddress(
  getClientAddress: () => string,
  request: Request,
): Promise<string | null> {
  client ??= create();
  resolveVisitor ??= createClientAddressResolver(client);
  let address: string | null;
  try {
    address = getClientAddress();
  } catch {
    // ADDRESS_HEADER names a header this request does not carry.
    address = null;
  }
  return (await resolveVisitor({ address, headers: request.headers })).address;
}

/** Drops the cached responses of the paths a webhook names (all of them for `allPaths`). */
export function forgetCached(change: { paths: readonly string[]; allPaths: boolean }): number {
  return tracker.forget(change);
}

/** The CMS's origin, for the Content-Security-Policy (media URLs start with it). */
export function cmsOrigin(): string | null {
  return BLUEPAX_CMS_URL ? new URL(BLUEPAX_CMS_URL).origin : null;
}
