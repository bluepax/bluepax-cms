// The four calls to Google Search Console the dashboards need (docs/adr/0058), as the API
// reference describes them on 2026-12-24: the list of sites, search analytics, the list of
// sitemaps and URL inspection. Answers are read defensively: a field that is missing or of
// another type becomes its neutral value, a row that makes no sense is skipped.
import { GOOGLE_SCOPES, googleCall, type GoogleContext, type GoogleResult } from './google.ts';

const scope = GOOGLE_SCOPES.searchConsole;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;
const count = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};
const time = (value: unknown): Date | null => {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null)
    : [];

export interface GscSite {
  /** `https://www.example.com/` (URL prefix) or `sc-domain:example.com` (domain). */
  siteUrl: string;
  /** `siteOwner`, `siteFullUser`, `siteRestrictedUser` or `siteUnverifiedUser`. */
  permissionLevel: string;
}

/** A property with search data: a URL prefix (`https://…`, `http://…`) or a domain (`sc-domain:…`). */
export const isSiteProperty = (siteUrl: string) => /^(https?:\/\/|sc-domain:)./i.test(siteUrl);

/** The site properties the authorized Google account can see. */
export async function listSites(ctx: GoogleContext): Promise<GoogleResult<GscSite[]>> {
  const result = await googleCall(ctx, {
    scope,
    method: 'GET',
    url: `${ctx.endpoints.webmasters}/sites`,
  });
  if (!result.ok) return result;
  const sites = list((result.data as { siteEntry?: unknown }).siteEntry).flatMap((entry) => {
    const siteUrl = text(entry.siteUrl);
    // Search Console also lists things that are not sites (`sc-creator-profile:…`, a creator's
    // social profile): they have no search data to read.
    return siteUrl && isSiteProperty(siteUrl)
      ? [{ siteUrl, permissionLevel: text(entry.permissionLevel) ?? '' }]
      : [];
  });
  return { ok: true, data: sites };
}

export type GscDimension = 'date' | 'query' | 'page' | 'country' | 'device';

export interface SearchAnalyticsQuery {
  /** Days in Google's Pacific time, `YYYY-MM-DD`, both included. */
  startDate: string;
  endDate: string;
  dimensions: GscDimension[];
  /** A lower-case ISO 3166-1 alpha-3 code: only searches from that country. */
  country?: string;
  /** 1 to 25,000. */
  rowLimit: number;
}

export interface SearchAnalyticsRow {
  /** One value per dimension asked for, in that order. */
  keys: string[];
  clicks: number;
  impressions: number;
  /** The average position, 1 being the top. */
  position: number;
}

/** Final web search data only: what Google no longer changes. */
export async function querySearchAnalytics(
  ctx: GoogleContext,
  siteUrl: string,
  query: SearchAnalyticsQuery,
): Promise<GoogleResult<SearchAnalyticsRow[]>> {
  const result = await googleCall(ctx, {
    scope,
    method: 'POST',
    url: `${ctx.endpoints.webmasters}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    body: {
      startDate: query.startDate,
      endDate: query.endDate,
      dimensions: query.dimensions,
      type: 'web',
      dataState: 'final',
      rowLimit: query.rowLimit,
      ...(query.country && {
        dimensionFilterGroups: [
          { filters: [{ dimension: 'country', operator: 'equals', expression: query.country }] },
        ],
      }),
    },
  });
  if (!result.ok) return result;
  const rows = list((result.data as { rows?: unknown }).rows).flatMap((row) => {
    const keys = Array.isArray(row.keys) ? row.keys.map(String) : [];
    if (keys.length !== query.dimensions.length) return [];
    const position = typeof row.position === 'number' && row.position > 0 ? row.position : 0;
    return [{ keys, clicks: count(row.clicks), impressions: count(row.impressions), position }];
  });
  return { ok: true, data: rows };
}

export interface GscSitemap {
  path: string;
  type: string;
  isIndex: boolean;
  isPending: boolean;
  lastSubmittedAt: Date | null;
  lastDownloadedAt: Date | null;
  warnings: number;
  errors: number;
  /** Addresses it submits, over all content types. */
  submitted: number;
}

/** The sitemaps submitted for the property. */
export async function listSitemaps(
  ctx: GoogleContext,
  siteUrl: string,
): Promise<GoogleResult<GscSitemap[]>> {
  const result = await googleCall(ctx, {
    scope,
    method: 'GET',
    url: `${ctx.endpoints.webmasters}/sites/${encodeURIComponent(siteUrl)}/sitemaps`,
  });
  if (!result.ok) return result;
  const sitemaps = list((result.data as { sitemap?: unknown }).sitemap).flatMap((entry) => {
    const path = text(entry.path);
    if (!path) return [];
    return [
      {
        path,
        type: text(entry.type) ?? 'sitemap',
        isIndex: entry.isSitemapsIndex === true,
        isPending: entry.isPending === true,
        lastSubmittedAt: time(entry.lastSubmitted),
        lastDownloadedAt: time(entry.lastDownloaded),
        warnings: count(entry.warnings),
        errors: count(entry.errors),
        submitted: list(entry.contents).reduce((sum, c) => sum + count(c.submitted), 0),
      },
    ];
  });
  return { ok: true, data: sitemaps };
}

/** The index status of one address; the states are Google's enumerations as they came. */
export interface UrlInspection {
  verdict: string | null;
  coverageState: string | null;
  robotsTxtState: string | null;
  indexingState: string | null;
  pageFetchState: string | null;
  googleCanonical: string | null;
  lastCrawlAt: Date | null;
}

export async function inspectUrl(
  ctx: GoogleContext,
  siteUrl: string,
  url: string,
): Promise<GoogleResult<UrlInspection>> {
  const result = await googleCall(ctx, {
    scope,
    method: 'POST',
    url: `${ctx.endpoints.searchConsole}/urlInspection/index:inspect`,
    body: { inspectionUrl: url, siteUrl, languageCode: 'en-US' },
  });
  if (!result.ok) return result;
  const status = (result.data as { inspectionResult?: { indexStatusResult?: unknown } })
    .inspectionResult?.indexStatusResult;
  if (typeof status !== 'object' || status === null) {
    return { ok: false, error: 'invalid_response' };
  }
  const s = status as Record<string, unknown>;
  return {
    ok: true,
    data: {
      verdict: text(s.verdict),
      coverageState: text(s.coverageState),
      robotsTxtState: text(s.robotsTxtState),
      indexingState: text(s.indexingState),
      pageFetchState: text(s.pageFetchState),
      googleCanonical: text(s.googleCanonical),
      lastCrawlAt: time(s.lastCrawlTime),
    },
  };
}

/**
 * Whether an address belongs to a property: under the prefix of a URL-prefix property, or on
 * the domain (any subdomain, http or https) of a domain property.
 */
export function inProperty(siteUrl: string, address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (siteUrl.startsWith('sc-domain:')) {
    const domain = siteUrl.slice('sc-domain:'.length).toLowerCase();
    const host = url.hostname.toLowerCase();
    return domain !== '' && (host === domain || host.endsWith(`.${domain}`));
  }
  let prefix: URL;
  try {
    prefix = new URL(siteUrl);
  } catch {
    return false;
  }
  return url.origin === prefix.origin && url.pathname.startsWith(prefix.pathname);
}
