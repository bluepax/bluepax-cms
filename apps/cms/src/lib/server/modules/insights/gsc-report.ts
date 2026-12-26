// What the three Search Console panels show (docs/spec/README.md chapter 14, "看板";
// docs/adr/0058): search performance, opportunities and the index status. Everything is read
// from the local tables the sync fills; a page that opens never asks Google.
import { schema, type Database } from '@bluepax/db';
import type { InsightsRange } from '@bluepax/presets';
import { and, asc, desc, eq, gte, sql, type SQL } from 'drizzle-orm';
import { GSC_LIMITS, INDEX_REASONS, OPPORTUNITY_RULES, type IndexReason } from '#lib/insights.ts';
import { daysBefore, zonedDay } from '../../dashboard.ts';
import { mentionedTerms } from './geo-judge.ts';
import { GSC_TIME_ZONE, gscProperty, gscSyncState, type GscSyncState } from './gsc.ts';

/** Where a panel's data stands, for the note under it and for the empty state. */
export interface GscStanding {
  /** Search Console is set up completely; without it nothing new arrives. */
  configured: boolean;
  /** The latest day Google had final data for at the latest sync. */
  dataThrough: string | null;
  lastSuccessAt: Date | null;
  /** The error code of the latest attempt when it failed. */
  error: string | null;
}

export async function gscStanding(db: Database, now = new Date()): Promise<GscStanding> {
  const [property, state] = await Promise.all([gscProperty(db), gscSyncState(db, now)]);
  return standingOf(db, property !== null, state);
}

async function standingOf(
  db: Database,
  configured: boolean,
  state: GscSyncState | null,
): Promise<GscStanding> {
  // Once the authorization or the property is gone, the sync's own record is too: the data says how far
  // it reaches, as with GA4 (docs/adr/0062).
  let dataThrough = state?.details.dataThrough ?? null;
  if (dataThrough === null) {
    const [last] = await db
      .select({ day: sql<string | null>`max(${schema.gscDaily.day})` })
      .from(schema.gscDaily);
    dataThrough = last?.day ?? null;
  }
  return {
    configured,
    dataThrough,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    error: state?.error ?? null,
  };
}

export interface SearchMetrics {
  clicks: number;
  impressions: number;
  /** Clicks per impression, 0 to 1; null without impressions. */
  ctr: number | null;
  /** The average position weighted by impressions; null without impressions. */
  position: number | null;
}

interface Sums {
  clicks: number;
  impressions: number;
  positionSum: number;
}

export function metricsOf(sums: Sums): SearchMetrics {
  return {
    clicks: sums.clicks,
    impressions: sums.impressions,
    ctr: sums.impressions > 0 ? sums.clicks / sums.impressions : null,
    position: sums.impressions > 0 ? sums.positionSum / sums.impressions : null,
  };
}

const sums = (t: { clicks: SQL | unknown; impressions: unknown; positionSum: unknown }) => ({
  clicks: sql<number>`coalesce(sum(${t.clicks}), 0)::int`,
  impressions: sql<number>`coalesce(sum(${t.impressions}), 0)::int`,
  positionSum: sql<number>`coalesce(sum(${t.positionSum}), 0)::float8`,
});

export interface SearchPerformance {
  standing: GscStanding;
  /** The country the numbers are for (alpha-2), or empty for all countries. */
  country: string;
  /** Countries that have rows in the range, for the filter. */
  countries: string[];
  totals: SearchMetrics;
  /** One entry per day of the range; null where Google had no final data yet. */
  daily: { day: string; clicks: number | null; impressions: number | null }[];
  /**
   * Queries, pages and languages exist for all countries and for the default country only:
   * null when another country is chosen.
   */
  queries: ({ query: string } & SearchMetrics)[] | null;
  pages: ({ page: string } & SearchMetrics)[] | null;
  languages: ({ locale: string | null } & SearchMetrics)[] | null;
  byCountry: ({ country: string } & SearchMetrics)[];
  devices: ({ device: string } & SearchMetrics)[];
}

export interface SearchInput {
  days: InsightsRange;
  /** Alpha-2 in capitals, or empty for all countries. */
  country: string;
  now?: Date;
}

function rangeOf(days: InsightsRange, now: Date): { first: string; all: string[] } {
  const today = zonedDay(now, GSC_TIME_ZONE);
  const first = daysBefore(today, days - 1);
  return { first, all: Array.from({ length: days }, (_, i) => daysBefore(today, days - 1 - i)) };
}

/**
 * The country scope the query and page rows exist for: all countries, or the default country
 * the latest sync stored rows for. Null for any other country.
 */
function scopeOf(country: string, state: GscSyncState | null): string | null {
  if (country === '') return '';
  return state?.details.country === country ? country : null;
}

export async function searchPerformance(
  db: Database,
  input: SearchInput,
): Promise<SearchPerformance> {
  const now = input.now ?? new Date();
  const { first, all } = rangeOf(input.days, now);
  const [property, state] = await Promise.all([gscProperty(db), gscSyncState(db, now)]);
  const d = schema.gscDaily;
  const inRange = gte(d.day, first);
  const mine = input.country ? and(inRange, eq(d.country, input.country)) : inRange;
  const perDay = await db
    .select({ day: d.day, ...sums(d) })
    .from(d)
    .where(mine)
    .groupBy(d.day);
  const byDay = new Map(perDay.map((row) => [row.day, row]));
  const total = perDay.reduce(
    (sum, row) => ({
      clicks: sum.clicks + row.clicks,
      impressions: sum.impressions + row.impressions,
      positionSum: sum.positionSum + row.positionSum,
    }),
    { clicks: 0, impressions: 0, positionSum: 0 },
  );
  const clicks = sql`sum(${d.clicks})`;
  const byCountry = await db
    .select({ country: d.country, ...sums(d) })
    .from(d)
    .where(inRange)
    .groupBy(d.country)
    .orderBy(desc(clicks), desc(sql`sum(${d.impressions})`), d.country);
  const devices = await db
    .select({ device: d.device, ...sums(d) })
    .from(d)
    .where(mine)
    .groupBy(d.device)
    .orderBy(desc(clicks), d.device);

  const scope = scopeOf(input.country, state);
  let queries: SearchPerformance['queries'] = null;
  let pages: SearchPerformance['pages'] = null;
  let languages: SearchPerformance['languages'] = null;
  if (scope !== null) {
    const q = schema.gscQueriesDaily;
    const p = schema.gscPagesDaily;
    const foundQueries = await db
      .select({ query: q.query, ...sums(q) })
      .from(q)
      .where(and(eq(q.country, scope), gte(q.day, first)))
      .groupBy(q.query)
      .orderBy(desc(sql`sum(${q.clicks})`), desc(sql`sum(${q.impressions})`), q.query)
      .limit(GSC_LIMITS.listed);
    const foundPages = await db
      .select({ page: p.page, ...sums(p) })
      .from(p)
      .where(and(eq(p.country, scope), gte(p.day, first)))
      .groupBy(p.page)
      .orderBy(desc(sql`sum(${p.clicks})`), desc(sql`sum(${p.impressions})`), p.page)
      .limit(GSC_LIMITS.listed);
    const foundLanguages = await db
      .select({ locale: p.locale, ...sums(p) })
      .from(p)
      .where(and(eq(p.country, scope), gte(p.day, first)))
      .groupBy(p.locale)
      .orderBy(desc(sql`sum(${p.clicks})`), desc(sql`sum(${p.impressions})`), asc(p.locale))
      .limit(GSC_LIMITS.listed);
    queries = foundQueries.map((row) => ({ query: row.query, ...metricsOf(row) }));
    pages = foundPages.map((row) => ({ page: row.page, ...metricsOf(row) }));
    languages = foundLanguages.map((row) => ({ locale: row.locale, ...metricsOf(row) }));
  }
  return {
    standing: await standingOf(db, property !== null, state),
    country: input.country,
    countries: byCountry.map((row) => row.country).sort(),
    totals: metricsOf(total),
    daily: all.map((day) => {
      const row = byDay.get(day);
      return { day, clicks: row?.clicks ?? null, impressions: row?.impressions ?? null };
    }),
    queries,
    pages,
    languages,
    byCountry: byCountry
      .slice(0, GSC_LIMITS.listed)
      .map((row) => ({ country: row.country, ...metricsOf(row) })),
    devices: devices.map((row) => ({ device: row.device, ...metricsOf(row) })),
  };
}

export interface SearchSummary {
  standing: GscStanding;
  /** The country the numbers are for (alpha-2), or empty for all countries. */
  country: string;
  /** Some day of the range has data: what the panel asks before it shows numbers. */
  hasData: boolean;
  totals: SearchMetrics;
}

/**
 * The totals of the search performance panel alone, for the dashboard's card (chapter 14,
 * "仪表盘上的看板卡片"; docs/adr/0061): the same rows and the same range as
 * `searchPerformance`, in one statement beside the two of the standing.
 */
export async function searchSummary(db: Database, input: SearchInput): Promise<SearchSummary> {
  const now = input.now ?? new Date();
  const { first } = rangeOf(input.days, now);
  const d = schema.gscDaily;
  const inRange = gte(d.day, first);
  const [[row], property, state] = await Promise.all([
    db
      .select({ ...sums(d), days: sql<number>`count(distinct ${d.day})::int` })
      .from(d)
      .where(input.country ? and(inRange, eq(d.country, input.country)) : inRange),
    gscProperty(db),
    gscSyncState(db, now),
  ]);
  const found = row ?? { clicks: 0, impressions: 0, positionSum: 0, days: 0 };
  return {
    standing: await standingOf(db, property !== null, state),
    country: input.country,
    hasData: found.days > 0,
    totals: metricsOf(found),
  };
}

export interface Opportunity extends SearchMetrics {
  query: string;
  /** The page with the most clicks for the query (the most impressions on a tie), if known. */
  page: string | null;
}

export interface Opportunities {
  standing: GscStanding;
  /** False when another country than the default one is chosen: there are no query rows. */
  available: boolean;
  /** Impressions a query needs in this range. */
  minImpressions: number;
  total: number;
  listed: Opportunity[];
}

/**
 * Whether a query names the brand: by the rule citation monitoring finds a brand term in an
 * answer with — whatever the case or width, as a whole word where the script has spaces, so
 * "Acme" is not found in "acmeology" (docs/adr/0062).
 */
export function namesBrand(query: string, brandTerms: readonly string[]): boolean {
  return mentionedTerms(query, brandTerms).length > 0;
}

/**
 * Queries worth working on (chapter 14, "机会词"): an average position of 5 to 20, enough
 * impressions, a click-through rate under 3% and no brand term; by impressions.
 */
export async function opportunities(
  db: Database,
  input: SearchInput & { brandTerms: readonly string[] },
): Promise<Opportunities> {
  const now = input.now ?? new Date();
  const { first } = rangeOf(input.days, now);
  const [property, state] = await Promise.all([gscProperty(db), gscSyncState(db, now)]);
  const standing = await standingOf(db, property !== null, state);
  const minImpressions =
    input.days === 7 ? OPPORTUNITY_RULES.minImpressionsWeek : OPPORTUNITY_RULES.minImpressions;
  const scope = scopeOf(input.country, state);
  if (scope === null) return { standing, available: false, minImpressions, total: 0, listed: [] };
  const q = schema.gscQueriesDaily;
  const impressions = sql`sum(${q.impressions})`;
  const position = sql`sum(${q.positionSum}) / nullif(sum(${q.impressions}), 0)`;
  const found = await db
    .select({ query: q.query, ...sums(q) })
    .from(q)
    .where(and(eq(q.country, scope), gte(q.day, first)))
    .groupBy(q.query)
    .having(
      and(
        sql`${impressions} >= ${minImpressions}`,
        sql`${position} >= ${OPPORTUNITY_RULES.minPosition}`,
        sql`${position} <= ${OPPORTUNITY_RULES.maxPosition}`,
        sql`sum(${q.clicks})::float8 / nullif(sum(${q.impressions}), 0) < ${OPPORTUNITY_RULES.maxCtr}`,
      ),
    )
    .orderBy(desc(impressions), q.query);
  const kept = found.filter((row) => !namesBrand(row.query, input.brandTerms));
  const listed = kept.slice(0, OPPORTUNITY_RULES.listed);
  const qp = schema.gscQueryPages;
  const pages =
    listed.length === 0
      ? []
      : await db
          .selectDistinctOn([qp.query], { query: qp.query, page: qp.page })
          .from(qp)
          .where(
            and(
              eq(qp.country, scope),
              sql`${qp.query} = any(${sql.param(listed.map((row) => row.query))}::text[])`,
            ),
          )
          .orderBy(qp.query, desc(qp.clicks), desc(qp.impressions), qp.page);
  const pageOf = new Map(pages.map((row) => [row.query, row.page]));
  return {
    standing,
    available: true,
    minImpressions,
    total: kept.length,
    listed: listed.map((row) => ({
      query: row.query,
      page: pageOf.get(row.query) ?? null,
      ...metricsOf(row),
    })),
  };
}

export interface InspectionResult {
  url: string;
  verdict: string | null;
  robotsTxtState: string | null;
  indexingState: string | null;
  pageFetchState: string | null;
  googleCanonical: string | null;
}

const withoutSlash = (url: string) => url.replace(/\/+$/, '');

/**
 * Why Google does not have an address in its index, from the states of the inspection; null
 * when it has. The order matters: what forbids indexing comes before what failed.
 */
export function indexReason(row: InspectionResult): IndexReason | null {
  if (row.verdict === 'PASS') return null;
  if (row.robotsTxtState === 'DISALLOWED' || row.pageFetchState === 'BLOCKED_ROBOTS_TXT') {
    return 'robots';
  }
  if (
    row.indexingState === 'BLOCKED_BY_META_TAG' ||
    row.indexingState === 'BLOCKED_BY_HTTP_HEADER'
  ) {
    return 'noindex';
  }
  switch (row.pageFetchState) {
    case 'NOT_FOUND':
      return 'not-found';
    case 'SOFT_404':
      return 'soft-404';
    case 'SERVER_ERROR':
    case 'INTERNAL_CRAWL_ERROR':
      return 'server-error';
    case 'REDIRECT_ERROR':
      return 'redirect-error';
    case 'ACCESS_DENIED':
    case 'ACCESS_FORBIDDEN':
    case 'BLOCKED_4XX':
      return 'access-denied';
  }
  if (row.googleCanonical && withoutSlash(row.googleCanonical) !== withoutSlash(row.url)) {
    return 'canonical';
  }
  return 'other';
}

export interface IndexingReport {
  standing: GscStanding;
  sitemaps: {
    path: string;
    type: string;
    isIndex: boolean;
    isPending: boolean;
    lastSubmittedAt: Date | null;
    lastDownloadedAt: Date | null;
    warnings: number;
    errors: number;
    submitted: number;
  }[];
  /** Addresses of the sitemap the sync knows. */
  addresses: number;
  indexed: number;
  notIndexed: number;
  /** Not inspected yet, or Google gave no result at the latest attempt. */
  unchecked: number;
  /** `outside_property`, `quota` or `failed` when the latest round did not go through. */
  inspection: string | null;
  reasons: { reason: IndexReason; count: number }[];
  listed: {
    url: string;
    path: string;
    locale: string;
    reason: IndexReason;
    /** Google's own wording of the state, in English. */
    coverageState: string | null;
    lastCrawlAt: Date | null;
    inspectedAt: Date | null;
  }[];
}

export async function indexingReport(db: Database, now = new Date()): Promise<IndexingReport> {
  const [property, state] = await Promise.all([gscProperty(db), gscSyncState(db, now)]);
  const m = schema.gscSitemaps;
  const t = schema.gscInspections;
  const sitemaps = await db
    .select({
      path: m.path,
      type: m.type,
      isIndex: m.isIndex,
      isPending: m.isPending,
      lastSubmittedAt: m.lastSubmittedAt,
      lastDownloadedAt: m.lastDownloadedAt,
      warnings: m.warnings,
      errors: m.errors,
      submitted: m.submitted,
    })
    .from(m)
    .orderBy(m.path);
  const [counts] = await db
    .select({
      addresses: sql<number>`count(*)::int`,
      indexed: sql<number>`count(*) filter (where ${t.verdict} = 'PASS')::int`,
      unchecked: sql<number>`count(*) filter (where ${t.verdict} is null)::int`,
    })
    .from(t);
  const others = await db
    .select()
    .from(t)
    .where(sql`${t.verdict} is not null and ${t.verdict} <> 'PASS'`)
    .orderBy(t.path, t.url);
  const judged = others.map((row) => ({ row, reason: indexReason(row) ?? 'other' }));
  const inspection = state?.details.inspection;
  return {
    standing: await standingOf(db, property !== null, state),
    sitemaps,
    addresses: counts?.addresses ?? 0,
    indexed: counts?.indexed ?? 0,
    notIndexed: judged.length,
    unchecked: counts?.unchecked ?? 0,
    inspection: inspection && !['ok', 'none'].includes(inspection) ? inspection : null,
    reasons: INDEX_REASONS.map((reason) => ({
      reason,
      count: judged.filter((entry) => entry.reason === reason).length,
    })).filter((entry) => entry.count > 0),
    listed: judged.slice(0, GSC_LIMITS.notIndexedListed).map(({ row, reason }) => ({
      url: row.url,
      path: row.path,
      locale: row.locale,
      reason,
      coverageState: row.coverageState,
      lastCrawlAt: row.lastCrawlAt,
      inspectedAt: row.inspectedAt,
    })),
  };
}
