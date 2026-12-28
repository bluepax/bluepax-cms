// The Delivery API client of this frontend. Server-only: the token comes from `$app/env/private`
// and `$lib/server` cannot be imported by browser code (SvelteKit refuses to build that).
import {
  crawlerVisitEvent,
  createClientAddressResolver,
  createCmsClient,
  createCrawlerMatcher,
  memoryCache,
  redirectHitEvent,
  type CmsClient,
  type CrawlerMatcher,
} from '@bluepax/cms-client';
import { BLUEPAX_CMS_URL, BLUEPAX_DELIVERY_TOKEN } from '$app/env/private';
import { eventReporter, notFoundEvent } from './event-reports.ts';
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
 * What this frontend reports to the CMS, sent in batches through the Event API (the token needs
 * the `events:write` scope besides `delivery:read`): the 404s it answered, the requests of
 * crawlers and the hits of 301 entries.
 */
const reports = eventReporter((events) => {
  client ??= create();
  return client.reportEvents(events);
});

/** A 404 this frontend answered, for the CMS's 404 log. */
export function reportNotFound(request: Request, url: URL): void {
  reports.report(
    notFoundEvent({
      path: `${url.pathname}${url.search}`,
      referrer: request.headers.get('referer'),
      userAgent: request.headers.get('user-agent'),
    }),
  );
}

let crawlerMatcher: CrawlerMatcher | undefined;

/** The crawlers the CMS counts, read from it and kept for an hour. */
function crawlers(): CrawlerMatcher {
  client ??= create();
  return (crawlerMatcher ??= createCrawlerMatcher(client));
}

/**
 * Tells the CMS about an answered request when it came from a crawler the CMS counts ("看板 →
 * GEO → AI 爬虫访问"), and about a 301 the redirect table gave ("看板 → SEO → 技术健康 → 301 命中").
 * Nothing is sent while the CMS does not record these (insights off, or a CMS older than 1.1).
 * Call it without awaiting: it runs after the response and never throws.
 */
export async function reportVisit(visit: {
  request: Request;
  url: URL;
  status: number;
  /** The answer is a 301 from the CMS's redirect table. */
  redirectHit: boolean;
  getClientAddress: () => string;
}): Promise<void> {
  try {
    const { request, url, status } = visit;
    const at = new Date();
    if (visit.redirectHit && (await crawlers().reporting())) {
      reports.report(redirectHitEvent({ path: url.pathname, at }));
    }
    const userAgent = request.headers.get('user-agent');
    if (!userAgent || !(await crawlers().match(userAgent))) return;
    const ip = await visitorAddress(visit.getClientAddress, request);
    reports.report(
      crawlerVisitEvent({ path: `${url.pathname}${url.search}`, status, userAgent, ip, at }),
    );
  } catch (cause) {
    console.warn(`[events] a visit was not reported: ${String(cause)}`);
  }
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
