// What the frontend reports for the dashboards (docs/spec/README.md chapters 14 and 17;
// docs/adr/0057): visits of crawlers and hits of 301 entries, both through the Event API and
// only while the module is on.
//
// A visit is counted per crawler, path, status code, verification result and UTC day, without
// any address, and kept 400 days; a day keeps a limited number of such rows, visits past it add
// to rows of the path `*`. Next to the counts the recent visits are kept one by one with the
// address the frontend reported — 30 days, a limited number per day — for the admins' look at
// why a visit counts as unverified. A hit of a 301 entry is counted per path and UTC day.
import { matchCrawler, normalizeAddress } from '@bluepax/cms-client';
import { schema, type Database, type Executor } from '@bluepax/db';
import type { InsightsRange } from '@bluepax/presets';
import { and, desc, eq, gte, lt, ne, sql, type SQL } from 'drizzle-orm';
import { countedCrawlers, type CountedCrawler } from '../seo/crawlers.ts';
import { crawlerVerifier, type CrawlerVerifier, type VerifyReason } from '../seo/crawler-verify.ts';
import { utcDay } from '../seo/not-found.ts';
import { countablePath, normalizeRequestPath, normalizeSource } from '../seo/paths.ts';

/** Days the daily counts of crawler visits and of 301 hits are kept (chapter 25; fixed). */
export const COUNTS_KEEP_DAYS = 400;
/** Days the visits are kept one by one (chapter 25; fixed). */
export const VISITS_KEEP_DAYS = 30;
/** Different rows of counts one UTC day keeps; visits past it only add to the totals. */
export const MAX_COMBINATIONS_PER_DAY = 20_000;
/** Visits kept one by one per UTC day; further ones are only counted. */
export const MAX_VISITS_PER_DAY = 50_000;
/** The path of the rows that count a day's visits past its limit of rows. */
export const OVERFLOW_PATH = '*';
/** An event's own time is used when it lies within this long before the report. */
export const EVENT_TIME_WINDOW_MS = 24 * 60 * 60 * 1000;
/** …or this little after it (clocks differ). */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_USER_AGENT = 500;
const DAY_MS = 86_400_000;

export interface CrawlerVisitEvent {
  path: string;
  status?: number | null | undefined;
  userAgent?: string | null | undefined;
  ip?: string | null | undefined;
  at?: string | null | undefined;
}

export interface RedirectHitEvent {
  path: string;
  at?: string | null | undefined;
}

/** When an event happened: its own time if that is plausible, else the time of the report. */
export function eventTime(at: string | null | undefined, now: Date): Date {
  if (!at) return now;
  const time = Date.parse(at);
  if (Number.isNaN(time)) return now;
  const age = now.getTime() - time;
  if (age > EVENT_TIME_WINDOW_MS || age < -CLOCK_SKEW_MS) return now;
  return age < 0 ? now : new Date(time);
}

function userAgentOf(value: string): string {
  return value
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, MAX_USER_AGENT);
}

/**
 * The rows of a many-row upsert in the order of their keys (docs/adr/0062). Two requests that
 * report the same pages at the same moment each lock the rows they update; in the order the
 * events arrived, one can hold `/a` and wait for `/b` while the other holds `/b` and waits
 * for `/a`, and PostgreSQL ends one of them. In one order for everybody, they queue.
 */
function inKeyOrder<T>(rows: Map<string, T>): T[] {
  return [...rows.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
}

interface Visit {
  at: Date;
  day: string;
  crawler: string;
  path: string;
  status: number;
  userAgent: string;
  ip: string | null;
  verified: boolean;
  reason: VerifyReason;
}

export interface RecordOptions {
  now?: Date;
  verifier?: CrawlerVerifier;
}

/**
 * Stores the crawler visits of one request and returns how many were counted. The User-Agent
 * is compared with the list again — the frontend's copy may be an hour old —, and a visit of
 * no counted crawler, without a usable path or status code is skipped. Each visit is verified
 * here (`crawler-verify.ts`). The limits per day are checked before writing, so concurrent
 * requests can pass them by a few rows.
 */
export async function recordCrawlerVisits(
  db: Database,
  events: readonly CrawlerVisitEvent[],
  options: RecordOptions = {},
): Promise<number> {
  if (events.length === 0) return 0;
  const now = options.now ?? new Date();
  const verifier = options.verifier ?? crawlerVerifier();
  const crawlers = await countedCrawlers(db);
  if (crawlers.length === 0) return 0;
  const found: { event: CrawlerVisitEvent; crawler: CountedCrawler; path: string }[] = [];
  for (const event of events) {
    const crawler = matchCrawler(event.userAgent, crawlers);
    const path = normalizeRequestPath(event.path);
    const status = event.status;
    if (!crawler || path === null || path === OVERFLOW_PATH) continue;
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
      continue;
    }
    found.push({ event, crawler, path });
  }
  if (found.length === 0) return 0;
  // Side by side: a batch waits for the slowest DNS answer once, not for each in turn.
  const visits: Visit[] = await Promise.all(
    found.map(async ({ event, crawler, path }) => {
      const verdict = await verifier.verify(crawler, event.ip);
      const at = eventTime(event.at, now);
      return {
        at,
        day: utcDay(at),
        crawler: crawler.token,
        path,
        status: event.status as number,
        userAgent: userAgentOf(event.userAgent ?? ''),
        ip: normalizeAddress(event.ip),
        ...verdict,
      };
    }),
  );
  const h = schema.crawlerHitsDaily;
  const v = schema.crawlerVisits;
  await db.transaction(async (tx) => {
    // Days and rows in a fixed order: see `inKeyOrder`.
    for (const day of [...new Set(visits.map((visit) => visit.day))].sort()) {
      const ofDay = visits.filter((visit) => visit.day === day);
      await countVisits(tx, day, ofDay);
      const start = new Date(`${day}T00:00:00Z`);
      const [kept] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(v)
        .where(and(gte(v.at, start), lt(v.at, new Date(start.getTime() + DAY_MS))));
      const room = Math.max(0, MAX_VISITS_PER_DAY - (kept?.n ?? 0));
      const rows = ofDay.slice(0, room);
      if (rows.length > 0) {
        await tx.insert(v).values(
          rows.map((visit) => ({
            at: visit.at,
            crawler: visit.crawler,
            path: visit.path,
            status: visit.status,
            ip: visit.ip,
            userAgent: visit.userAgent,
            verified: visit.verified,
            reason: visit.reason,
          })),
        );
      }
    }
  });
  return visits.length;

  async function countVisits(tx: Executor, day: string, ofDay: Visit[]): Promise<void> {
    const keyOf = (row: { crawler: string; path: string; status: number; verified: boolean }) =>
      JSON.stringify([row.crawler, row.path, row.status, row.verified]);
    const counts = new Map<
      string,
      {
        crawler: string;
        path: string;
        status: number;
        verified: boolean;
        hits: number;
        last: Date;
      }
    >();
    const add = (visit: Visit, path: string) => {
      const key = keyOf({ ...visit, path });
      const entry = counts.get(key);
      if (entry) {
        entry.hits += 1;
        if (visit.at > entry.last) entry.last = visit.at;
      } else {
        counts.set(key, {
          crawler: visit.crawler,
          path,
          status: visit.status,
          verified: visit.verified,
          hits: 1,
          last: visit.at,
        });
      }
    };
    const paths = [...new Set(ofDay.map((visit) => visit.path))];
    const known = new Set(
      (
        await tx
          .select({ crawler: h.crawler, path: h.path, status: h.status, verified: h.verified })
          .from(h)
          .where(and(eq(h.day, day), sql`${h.path} = any(${sql.param(paths)}::text[])`))
      ).map(keyOf),
    );
    const [existing] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(h)
      .where(and(eq(h.day, day), ne(h.path, OVERFLOW_PATH)));
    let room = MAX_COMBINATIONS_PER_DAY - (existing?.n ?? 0);
    for (const visit of ofDay) {
      const key = keyOf(visit);
      if (known.has(key)) add(visit, visit.path);
      else if (room > 0) {
        room -= 1;
        known.add(key);
        add(visit, visit.path);
      } else add(visit, OVERFLOW_PATH);
    }
    await tx
      .insert(h)
      .values(
        inKeyOrder(counts).map((entry) => ({
          day,
          crawler: entry.crawler,
          path: entry.path,
          status: entry.status,
          verified: entry.verified,
          hits: entry.hits,
          lastSeenAt: entry.last,
        })),
      )
      .onConflictDoUpdate({
        target: [h.day, h.crawler, h.path, h.status, h.verified],
        set: {
          hits: sql`${h.hits} + excluded.hits`,
          lastSeenAt: sql`greatest(${h.lastSeenAt}, excluded.last_seen_at)`,
        },
      });
  }
}

/**
 * Stores the hits of 301 entries of one request and returns how many were counted: only paths
 * that are the source of a 301 entry right now (chapter 14) — anything else, a 410 entry's
 * path included, is skipped, so the table cannot be filled with made-up paths.
 */
export async function recordRedirectHits(
  db: Database,
  events: readonly RedirectHitEvent[],
  now = new Date(),
): Promise<number> {
  const hits: { day: string; path: string; at: Date }[] = [];
  for (const event of events) {
    const cut = event.path.search(/[?#]/);
    const path = countablePath(normalizeSource(cut === -1 ? event.path : event.path.slice(0, cut)));
    if (path === null) continue;
    const at = eventTime(event.at, now);
    hits.push({ day: utcDay(at), path, at });
  }
  if (hits.length === 0) return 0;
  const r = schema.redirects;
  const d = schema.redirectHitsDaily;
  const paths = [...new Set(hits.map((hit) => hit.path))];
  return db.transaction(async (tx) => {
    const entries = new Set(
      (
        await tx
          .select({ from: r.fromPath })
          .from(r)
          .where(and(eq(r.status, 301), sql`${r.fromPath} = any(${sql.param(paths)}::text[])`))
      ).map((row) => row.from),
    );
    const counts = new Map<string, { day: string; path: string; hits: number; last: Date }>();
    let recorded = 0;
    for (const hit of hits) {
      if (!entries.has(hit.path)) continue;
      recorded += 1;
      const key = `${hit.day} ${hit.path}`;
      const entry = counts.get(key);
      if (entry) {
        entry.hits += 1;
        if (hit.at > entry.last) entry.last = hit.at;
      } else counts.set(key, { day: hit.day, path: hit.path, hits: 1, last: hit.at });
    }
    if (recorded === 0) return 0;
    await tx
      .insert(d)
      .values(
        inKeyOrder(counts).map((entry) => ({
          day: entry.day,
          path: entry.path,
          hits: entry.hits,
          lastHitAt: entry.last,
        })),
      )
      .onConflictDoUpdate({
        target: [d.day, d.path],
        set: {
          hits: sql`${d.hits} + excluded.hits`,
          lastHitAt: sql`greatest(${d.lastHitAt}, excluded.last_hit_at)`,
        },
      });
    return recorded;
  });
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface DayCount {
  /** `YYYY-MM-DD` (UTC). */
  day: string;
  count: number;
}

function daysOf(days: number, now: Date): { first: string; all: string[] } {
  const all: string[] = [];
  for (let back = days - 1; back >= 0; back -= 1) {
    all.push(utcDay(new Date(now.getTime() - back * DAY_MS)));
  }
  return { first: all[0]!, all };
}

export const CRAWLER_TOP_PAGES = 10;
export const CRAWLER_UNCRAWLED_LISTED = 20;

export interface CrawlerReport {
  /** Visits in the range, those past the daily limit of rows included. */
  verified: number;
  unverified: number;
  /** Every UTC day of the range. */
  days: string[];
  dailyVerified: number[];
  dailyUnverified: number[];
  /** Per crawler, most visits first. */
  crawlers: {
    crawler: string;
    verified: number;
    unverified: number;
    /** Different paths it asked for (the rows past a day's limit do not tell). */
    pages: number;
    lastSeenAt: Date;
  }[];
  /** The pages verified crawlers asked for most. */
  topPages: { path: string; hits: number; crawlers: number; lastSeenAt: Date }[];
  /** Visits by class of status code. */
  statuses: { '2xx': number; '3xx': number; '4xx': number; '5xx': number; other: number };
  /** Addresses of the sitemap no verified crawler asked for in the range. */
  uncrawled: { total: number; listed: { path: string; url: string }[]; sitemap: number };
  /** Visits counted past a day's limit of rows (they miss in the page counts). */
  overflow: number;
}

/**
 * The AI crawlers panel (chapter 14): everything of the chosen range, read from the daily
 * counts. `sitemap` gives the addresses the sitemap lists (path and full URL).
 */
export async function crawlerReport(
  db: Database,
  input: {
    days: InsightsRange;
    sitemap: () => Promise<{ path: string; url: string }[]>;
    now?: Date;
  },
): Promise<CrawlerReport> {
  const now = input.now ?? new Date();
  const { first, all } = daysOf(input.days, now);
  const h = schema.crawlerHitsDaily;
  const inRange = gte(h.day, first);
  const hits = sql<number>`coalesce(sum(${h.hits}), 0)::int`;
  const daily = await db
    .select({ day: h.day, verified: h.verified, hits })
    .from(h)
    .where(inRange)
    .groupBy(h.day, h.verified);
  const verifiedBy = new Map<string, number>();
  const unverifiedBy = new Map<string, number>();
  for (const row of daily) (row.verified ? verifiedBy : unverifiedBy).set(row.day, row.hits);
  const dailyVerified = all.map((day) => verifiedBy.get(day) ?? 0);
  const dailyUnverified = all.map((day) => unverifiedBy.get(day) ?? 0);
  const sum = (list: number[]) => list.reduce((total, n) => total + n, 0);

  const total = sql<number>`sum(${h.hits})`;
  const lastSeen = sql<Date>`max(${h.lastSeenAt})`;
  const crawlers = await db
    .select({
      crawler: h.crawler,
      verified: sql<number>`coalesce(sum(${h.hits}) filter (where ${h.verified}), 0)::int`,
      unverified: sql<number>`coalesce(sum(${h.hits}) filter (where not ${h.verified}), 0)::int`,
      pages: sql<number>`count(distinct ${h.path}) filter (where ${h.path} <> ${OVERFLOW_PATH})::int`,
      lastSeenAt: lastSeen,
    })
    .from(h)
    .where(inRange)
    .groupBy(h.crawler)
    .orderBy(desc(total), h.crawler);

  const topPages = await db
    .select({
      path: h.path,
      hits: sql<number>`sum(${h.hits})::int`,
      crawlers: sql<number>`count(distinct ${h.crawler})::int`,
      lastSeenAt: lastSeen,
    })
    .from(h)
    .where(and(inRange, eq(h.verified, true), ne(h.path, OVERFLOW_PATH)))
    .groupBy(h.path)
    .orderBy(desc(total), h.path)
    .limit(CRAWLER_TOP_PAGES);

  const classes = await db
    .select({ class: sql<number>`(${h.status} / 100)::int`, hits })
    .from(h)
    .where(inRange)
    .groupBy(sql`1`);
  const statuses = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
  for (const row of classes) {
    const key = row.class >= 2 && row.class <= 5 ? (`${row.class}xx` as '2xx') : 'other';
    statuses[key] += row.hits;
  }

  const [overflow] = await db
    .select({ hits })
    .from(h)
    .where(and(inRange, eq(h.path, OVERFLOW_PATH)));

  // The sitemap's addresses in the form the counts use, each once.
  const listed = new Map<string, { path: string; url: string }>();
  for (const entry of await input.sitemap()) {
    const path = normalizeRequestPath(entry.path);
    if (path !== null && !listed.has(path)) listed.set(path, { path, url: entry.url });
  }
  const paths = [...listed.keys()];
  const crawled =
    paths.length === 0
      ? []
      : await db
          .selectDistinct({ path: h.path })
          .from(h)
          .where(
            and(inRange, eq(h.verified, true), sql`${h.path} = any(${sql.param(paths)}::text[])`),
          );
  for (const row of crawled) listed.delete(row.path);
  const uncrawled = [...listed.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  return {
    verified: sum(dailyVerified),
    unverified: sum(dailyUnverified),
    days: all,
    dailyVerified,
    dailyUnverified,
    crawlers: crawlers.map((row) => ({ ...row, lastSeenAt: new Date(row.lastSeenAt) })),
    topPages: topPages.map((row) => ({ ...row, lastSeenAt: new Date(row.lastSeenAt) })),
    statuses,
    uncrawled: {
      total: uncrawled.length,
      listed: uncrawled.slice(0, CRAWLER_UNCRAWLED_LISTED),
      sitemap: paths.length,
    },
    overflow: overflow?.hits ?? 0,
  };
}

export const REDIRECT_TOP_RULES = 10;

export interface RedirectHitsHealth {
  /** Hits in the range. */
  hits: number;
  daily: DayCount[];
  /** The entries hit most in the range. */
  top: {
    path: string;
    hits: number;
    lastHitAt: Date;
    /** The entry, when it still exists as a 301. */
    redirect: { id: string; to: string | null } | null;
  }[];
  /** 301 entries of the table, and how many of them were never hit while counts are kept. */
  rules: number;
  neverHit: number;
}

/** The "301 命中" part of the technical health panel (chapter 14). */
export async function redirectHitsHealth(
  db: Database,
  days: InsightsRange,
  now = new Date(),
): Promise<RedirectHitsHealth> {
  const { first, all } = daysOf(days, now);
  const d = schema.redirectHitsDaily;
  const r = schema.redirects;
  const perDay = await db
    .select({ day: d.day, hits: sql<number>`sum(${d.hits})::int` })
    .from(d)
    .where(gte(d.day, first))
    .groupBy(d.day);
  const byDay = new Map(perDay.map((row) => [row.day, row.hits]));
  const daily = all.map((day) => ({ day, count: byDay.get(day) ?? 0 }));
  const total = sql<number>`sum(${d.hits})`;
  const top = await db
    .select({
      path: d.path,
      hits: sql<number>`sum(${d.hits})::int`,
      lastHitAt: sql<Date>`max(${d.lastHitAt})`,
    })
    .from(d)
    .where(gte(d.day, first))
    .groupBy(d.path)
    .orderBy(desc(total), d.path)
    .limit(REDIRECT_TOP_RULES);
  const entries =
    top.length === 0
      ? []
      : await db
          .select({ id: r.id, from: r.fromPath, to: r.toPath })
          .from(r)
          .where(
            and(
              eq(r.status, 301),
              sql`${r.fromPath} = any(${sql.param(top.map((row) => row.path))}::text[])`,
            ),
          );
  const byFrom = new Map(entries.map((entry) => [entry.from, entry]));
  const [rules] = await db
    .select({
      rules: sql<number>`count(*)::int`,
      neverHit: sql<number>`count(*) filter (where not exists (select 1 from ${d} where ${d.path} = ${r.fromPath}))::int`,
    })
    .from(r)
    .where(eq(r.status, 301));
  return {
    hits: daily.reduce((sum, day) => sum + day.count, 0),
    daily,
    top: top.map((row) => {
      const entry = byFrom.get(row.path);
      return {
        ...row,
        lastHitAt: new Date(row.lastHitAt),
        redirect: entry ? { id: entry.id, to: entry.to } : null,
      };
    }),
    rules: rules?.rules ?? 0,
    neverHit: rules?.neverHit ?? 0,
  };
}

export const VISITS_PAGE_SIZE = 50;
/** Pages of the list of visits, and the visits they hold: the latest 10,000 that match. */
export const VISITS_PAGES = 200;
export const VISITS_LISTED = VISITS_PAGES * VISITS_PAGE_SIZE;

export interface CrawlerVisitRow {
  id: number;
  at: Date;
  crawler: string;
  path: string;
  status: number;
  ip: string | null;
  userAgent: string;
  verified: boolean;
  reason: string;
}

/**
 * The recent visits one by one, newest first (admins only: they carry the reported address).
 * `verified` and `crawler` narrow the list.
 */
export async function listCrawlerVisits(
  db: Database,
  options: { page?: number; crawler?: string | null; verified?: boolean | null } = {},
): Promise<{
  items: CrawlerVisitRow[];
  /** How many match, counted up to `VISITS_LISTED`. */
  total: number;
  /** More match than the list goes to. */
  more: boolean;
  page: number;
  pageSize: number;
  /** The crawlers that have visits, for the filter. */
  crawlers: string[];
}> {
  const v = schema.crawlerVisits;
  const page = Math.min(Math.max(Math.trunc(options.page ?? 1) || 1, 1), VISITS_PAGES);
  const where: SQL | undefined = and(
    options.crawler ? eq(v.crawler, options.crawler) : undefined,
    typeof options.verified === 'boolean' ? eq(v.verified, options.verified) : undefined,
  );
  // The table holds up to 1.5 million rows (docs/adr/0062): nothing here reads all of them.
  // The count stops one past what the list goes to.
  const counted = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from (select 1 from ${v} ${where ? sql`where ${where}` : sql``} limit ${VISITS_LISTED + 1}) matched`,
  );
  const matched = counted.rows[0]?.n ?? 0;
  const items = await db
    .select()
    .from(v)
    .where(where)
    // As the indexes are sorted: `desc` alone means nulls first, which they cannot serve.
    .orderBy(sql`${v.at} desc nulls last`, desc(v.id))
    .limit(VISITS_PAGE_SIZE)
    .offset((page - 1) * VISITS_PAGE_SIZE);
  // The different names by hopping along the index, one look-up per name.
  const crawlers = await db.execute<{ crawler: string }>(sql`
    with recursive names as (
      (select ${v.crawler} as crawler from ${v} order by ${v.crawler} limit 1)
      union all
      select (select ${v.crawler} from ${v} where ${v.crawler} > names.crawler
              order by ${v.crawler} limit 1)
      from names where names.crawler is not null
    )
    select crawler from names where crawler is not null`);
  return {
    items,
    total: Math.min(matched, VISITS_LISTED),
    more: matched > VISITS_LISTED,
    page,
    pageSize: VISITS_PAGE_SIZE,
    crawlers: crawlers.rows.map((row) => row.crawler),
  };
}

export interface CrawlerCleanup {
  crawlerCounts: number;
  crawlerVisits: number;
  redirectHits: number;
}

/**
 * The daily clean-up: counts older than 400 days (by UTC day) and visits older than 30 days.
 * It also runs while the module is off: what was stored does not outlive its time.
 */
export async function cleanupCrawlerData(db: Executor, now = new Date()): Promise<CrawlerCleanup> {
  const h = schema.crawlerHitsDaily;
  const v = schema.crawlerVisits;
  const d = schema.redirectHitsDaily;
  const firstKept = utcDay(new Date(now.getTime() - (COUNTS_KEEP_DAYS - 1) * DAY_MS));
  const counts = await db.delete(h).where(lt(h.day, firstKept));
  const hits = await db.delete(d).where(lt(d.day, firstKept));
  const visits = await db
    .delete(v)
    .where(lt(v.at, new Date(now.getTime() - VISITS_KEEP_DAYS * DAY_MS)));
  return {
    crawlerCounts: counts.rowCount ?? 0,
    crawlerVisits: visits.rowCount ?? 0,
    redirectHits: hits.rowCount ?? 0,
  };
}
