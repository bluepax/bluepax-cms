// The calls to the GA4 Data API the dashboards need (docs/adr/0059), as the API reference
// describes them on 2026-12-24: `properties.runReport` for the connection test and
// `properties.batchRunReports` for the reports of one day. Answers are read defensively: a
// field that is missing or of another type becomes its neutral value, a row that makes no
// sense is skipped.
import { GOOGLE_SCOPES, googleCall, type GoogleContext, type GoogleResult } from './google.ts';

const scope = GOOGLE_SCOPES.analytics;

/** Reports of one `batchRunReports` call: Google takes five at most. */
export const GA4_BATCH_MAX = 5;

/** A property ID is a number; the measurement ID (`G-…`) is something else. */
export function ga4PropertyId(value: string): string | null {
  const id = value.trim().replace(/^properties\//, '');
  return /^[1-9]\d{3,19}$/.test(id) ? id : null;
}

export type Ga4Dimension =
  'sessionDefaultChannelGroup' | 'sessionSource' | 'landingPage' | 'pagePath' | 'eventName';
export type Ga4Metric =
  'sessions' | 'engagedSessions' | 'totalUsers' | 'screenPageViews' | 'keyEvents';

export interface Ga4Report {
  /** One day or more, `YYYY-MM-DD` in the property's time zone, both included. */
  startDate: string;
  endDate: string;
  dimensions: Ga4Dimension[];
  metrics: Ga4Metric[];
  /** The metric the rows are sorted by, the most first. */
  orderBy?: Ga4Metric;
  /** 1 to 250,000; rows beyond it are left out. */
  limit?: number;
  /** Also asks for the totals over all rows. */
  totals?: boolean;
}

export interface Ga4Row {
  /** One value per dimension asked for, in that order. */
  dimensions: string[];
  /** One number per metric asked for, in that order. */
  metrics: number[];
}

export interface Ga4Answer {
  rows: Ga4Row[];
  /** The totals over all rows when asked for; zeros when Google sent none. */
  totals: number[];
  /** The property's reporting time zone (IANA), when the answer names it. */
  timeZone: string | null;
}

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null)
    : [];
const count = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};
const values = (value: unknown): unknown[] =>
  list(value).map((entry) => (entry as { value?: unknown }).value);

function bodyOf(report: Ga4Report): Record<string, unknown> {
  return {
    dateRanges: [{ startDate: report.startDate, endDate: report.endDate }],
    dimensions: report.dimensions.map((name) => ({ name })),
    metrics: report.metrics.map((name) => ({ name })),
    ...(report.orderBy && {
      orderBys: [{ metric: { metricName: report.orderBy }, desc: true }],
    }),
    // int64 fields travel as strings.
    ...(report.limit !== undefined && { limit: String(report.limit) }),
    ...(report.totals && { metricAggregations: ['TOTAL'] }),
  };
}

function answerOf(report: Ga4Report, data: Record<string, unknown>): Ga4Answer {
  const rows = list(data.rows).flatMap((row) => {
    const dimensions = values(row.dimensionValues);
    const metrics = values(row.metricValues);
    if (
      dimensions.length !== report.dimensions.length ||
      metrics.length !== report.metrics.length ||
      dimensions.some((value) => typeof value !== 'string')
    ) {
      return [];
    }
    return [{ dimensions: dimensions as string[], metrics: metrics.map(count) }];
  });
  const totals = values(list(data.totals)[0]?.metricValues).map(count);
  const timeZone = (data.metadata as { timeZone?: unknown } | undefined)?.timeZone;
  return {
    rows,
    totals: report.metrics.map((_, i) => totals[i] ?? 0),
    timeZone: typeof timeZone === 'string' && timeZone !== '' ? timeZone : null,
  };
}

const propertyUrl = (ctx: GoogleContext, propertyId: string, method: string) =>
  `${ctx.endpoints.analyticsData}/properties/${encodeURIComponent(propertyId)}:${method}`;

/** One report. The connection test asks for yesterday's sessions with it. */
export async function runReport(
  ctx: GoogleContext,
  propertyId: string,
  report: Ga4Report,
): Promise<GoogleResult<Ga4Answer>> {
  const result = await googleCall(ctx, {
    scope,
    method: 'POST',
    url: propertyUrl(ctx, propertyId, 'runReport'),
    body: bodyOf(report),
  });
  if (!result.ok) return result;
  return { ok: true, data: answerOf(report, result.data as Record<string, unknown>) };
}

/** Up to five reports in one call, answered in the order asked. */
export async function batchRunReports(
  ctx: GoogleContext,
  propertyId: string,
  reports: Ga4Report[],
): Promise<GoogleResult<Ga4Answer[]>> {
  if (reports.length === 0 || reports.length > GA4_BATCH_MAX) {
    throw new RangeError(`a batch takes 1 to ${GA4_BATCH_MAX} reports`);
  }
  const result = await googleCall(ctx, {
    scope,
    method: 'POST',
    url: propertyUrl(ctx, propertyId, 'batchRunReports'),
    body: { requests: reports.map(bodyOf) },
  });
  if (!result.ok) return result;
  const answers = list((result.data as { reports?: unknown }).reports);
  if (answers.length !== reports.length) return { ok: false, error: 'invalid_response' };
  return { ok: true, data: reports.map((report, i) => answerOf(report, answers[i]!)) };
}
