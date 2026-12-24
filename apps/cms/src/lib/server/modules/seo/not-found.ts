// The 404 log (docs/spec/README.md chapter 17, "SEO 数据与事件"; docs/adr/0023): the frontend
// reports paths it answered 404 for through the Event API. One row per path and UTC day with
// the number of reports, the first and latest time and the latest referrer and user agent; no
// visitor IP. A day keeps at most MAX_PATHS_PER_DAY paths; reports of further paths only add to
// the day's `*` row. Kept `logs.notFoundDays` days (cleanup queue).
import { schema, type Database, type Executor } from '@bluepax/db';
import { and, desc, eq, gte, lt, ne, sql, type SQL } from 'drizzle-orm';
import { escapeLike } from '../../content/status.ts';
import { countablePath, normalizeSource } from './paths.ts';

export const MAX_PATHS_PER_DAY = 10_000;
/** The row of a day that counts the reports past its limit of paths. */
export const OVERFLOW_PATH = '*';
const MAX_REFERRER = 1000;
const MAX_USER_AGENT = 500;

export interface NotFoundEvent {
  path: string;
  referrer?: string | null | undefined;
  userAgent?: string | null | undefined;
}

/** `YYYY-MM-DD` of a time in UTC. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** A referrer worth keeping: an http(s) URL, at most MAX_REFERRER characters. */
function referrerOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed) || trimmed.length > MAX_REFERRER) return null;
  // No browser sends control characters, and PostgreSQL cannot store U+0000.
  if (/\p{Cc}/u.test(trimmed)) return null;
  return trimmed;
}

function userAgentOf(value: string | null | undefined): string | null {
  if (!value) return null;
  // Control characters never belong in a user agent.
  const clean = value.replace(/\p{Cc}/gu, ' ').trim();
  return clean ? clean.slice(0, MAX_USER_AGENT) : null;
}

/** A reported path in the normal form of the redirect table, without query or fragment. */
export function notFoundPath(value: string): string | null {
  const cut = value.search(/[?#]/);
  return countablePath(normalizeSource(cut === -1 ? value : value.slice(0, cut)));
}

/**
 * Stores reports of one request. Returns how many were stored (paths that are not paths are
 * skipped). The limit of paths per day is checked before writing, so concurrent requests can
 * pass it by a few rows.
 */
export async function recordNotFound(
  db: Database,
  events: readonly NotFoundEvent[],
  now = new Date(),
): Promise<number> {
  const byPath = new Map<
    string,
    { hits: number; referrer: string | null; userAgent: string | null }
  >();
  for (const event of events) {
    const path = notFoundPath(event.path);
    if (path === null) continue;
    const entry = byPath.get(path) ?? { hits: 0, referrer: null, userAgent: null };
    entry.hits++;
    // The latest report of a path wins, but an empty one keeps the earlier values.
    entry.referrer = referrerOf(event.referrer) ?? entry.referrer;
    entry.userAgent = userAgentOf(event.userAgent) ?? entry.userAgent;
    byPath.set(path, entry);
  }
  if (byPath.size === 0) return 0;
  const day = utcDay(now);
  const n = schema.notFoundLog;
  const paths = [...byPath.keys()];
  return db.transaction(async (tx) => {
    const known = new Set(
      (
        await tx
          .select({ path: n.path })
          .from(n)
          .where(and(eq(n.day, day), sql`${n.path} = any(${sql.param(paths)}::text[])`))
      ).map((row) => row.path),
    );
    const [counted] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(n)
      .where(and(eq(n.day, day), ne(n.path, OVERFLOW_PATH)));
    let room = MAX_PATHS_PER_DAY - (counted?.n ?? 0);
    const rows: {
      path: string;
      hits: number;
      referrer: string | null;
      userAgent: string | null;
    }[] = [];
    let overflow = 0;
    for (const [path, entry] of byPath) {
      if (known.has(path) || room > 0) {
        if (!known.has(path)) room--;
        rows.push({ path, ...entry });
      } else {
        overflow += entry.hits;
      }
    }
    if (overflow > 0)
      rows.push({ path: OVERFLOW_PATH, hits: overflow, referrer: null, userAgent: null });
    await tx
      .insert(n)
      .values(
        rows.map((row) => ({
          day,
          path: row.path,
          hits: row.hits,
          firstSeenAt: now,
          lastSeenAt: now,
          lastReferrer: row.referrer,
          lastUserAgent: row.userAgent,
        })),
      )
      .onConflictDoUpdate({
        target: [n.day, n.path],
        set: {
          hits: sql`${n.hits} + excluded.hits`,
          lastSeenAt: sql`greatest(${n.lastSeenAt}, excluded.last_seen_at)`,
          lastReferrer: sql`coalesce(excluded.last_referrer, ${n.lastReferrer})`,
          lastUserAgent: sql`coalesce(excluded.last_user_agent, ${n.lastUserAgent})`,
        },
      });
    return [...byPath.values()].reduce((sum, entry) => sum + entry.hits, 0);
  });
}

export const NOT_FOUND_RANGES = [1, 7, 30, 90] as const;
export const NOT_FOUND_PAGE_SIZE = 50;

export interface NotFoundRow {
  path: string;
  hits: number;
  days: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastReferrer: string | null;
  lastUserAgent: string | null;
  /** The redirect entry starting at the path, if one was added since. */
  redirect: { id: string; to: string | null; status: number } | null;
}

/**
 * Paths reported in the last `days` days (today included), most reports first: per path the
 * total, the days it was reported on, first and latest time and the latest referrer and user
 * agent. `overflow` counts the reports past the daily limit.
 */
export async function listNotFound(
  db: Database,
  options: { days: number; q?: string; page?: number; pageSize?: number },
  now = new Date(),
): Promise<{
  items: NotFoundRow[];
  total: number;
  overflow: number;
  page: number;
  pageSize: number;
}> {
  const n = schema.notFoundLog;
  const r = schema.redirects;
  const since = utcDay(new Date(now.getTime() - (options.days - 1) * 86_400_000));
  const page = Math.max(options.page ?? 1, 1);
  const pageSize = Math.min(Math.max(options.pageSize ?? NOT_FOUND_PAGE_SIZE, 1), 200);
  const q = options.q?.trim().toLowerCase();
  const where: SQL = and(
    gte(n.day, since),
    ne(n.path, OVERFLOW_PATH),
    q ? sql`${n.path} like ${`%${escapeLike(q)}%`}` : undefined,
  )!;
  const [summary] = await db
    .select({ total: sql<number>`count(distinct ${n.path})::int` })
    .from(n)
    .where(where);
  const [overflowRow] = await db
    .select({ hits: sql<number>`coalesce(sum(${n.hits}), 0)::int` })
    .from(n)
    .where(and(gte(n.day, since), eq(n.path, OVERFLOW_PATH)));
  const hits = sql<number>`sum(${n.hits})::int`;
  const lastSeen = sql<Date>`max(${n.lastSeenAt})`;
  const rows = await db
    .select({
      path: n.path,
      hits,
      days: sql<number>`count(*)::int`,
      firstSeenAt: sql<Date>`min(${n.firstSeenAt})`,
      lastSeenAt: lastSeen,
      lastReferrer: sql<
        string | null
      >`(array_agg(${n.lastReferrer} order by ${n.lastSeenAt} desc) filter (where ${n.lastReferrer} is not null))[1]`,
      lastUserAgent: sql<
        string | null
      >`(array_agg(${n.lastUserAgent} order by ${n.lastSeenAt} desc) filter (where ${n.lastUserAgent} is not null))[1]`,
    })
    .from(n)
    .where(where)
    .groupBy(n.path)
    .orderBy(desc(hits), desc(lastSeen), n.path)
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  const entries =
    rows.length === 0
      ? []
      : await db
          .select({ id: r.id, from: r.fromPath, to: r.toPath, status: r.status })
          .from(r)
          .where(sql`${r.fromPath} = any(${sql.param(rows.map((row) => row.path))}::text[])`);
  const byFrom = new Map(entries.map((e) => [e.from, e]));
  return {
    items: rows.map((row) => {
      const entry = byFrom.get(row.path);
      return {
        ...row,
        firstSeenAt: new Date(row.firstSeenAt),
        lastSeenAt: new Date(row.lastSeenAt),
        redirect: entry ? { id: entry.id, to: entry.to, status: entry.status } : null,
      };
    }),
    total: summary?.total ?? 0,
    overflow: overflowRow?.hits ?? 0,
    page,
    pageSize,
  };
}

export interface LogCleanup {
  notFound: number;
  audit: number;
}

/**
 * Deletes 404 log rows older than `notFoundDays` (by UTC day) and audit entries older than
 * `auditDays` (chapter 25: 90 and 365 days by default; the `logs` configuration section).
 */
export async function cleanupLogs(
  db: Executor,
  retention: { notFoundDays: number; auditDays: number },
  now = new Date(),
): Promise<LogCleanup> {
  const n = schema.notFoundLog;
  const a = schema.auditLog;
  const firstKept = utcDay(new Date(now.getTime() - (retention.notFoundDays - 1) * 86_400_000));
  const notFound = await db.delete(n).where(lt(n.day, firstKept));
  const audit = await db
    .delete(a)
    .where(lt(a.at, new Date(now.getTime() - retention.auditDays * 86_400_000)));
  return { notFound: notFound.rowCount ?? 0, audit: audit.rowCount ?? 0 };
}
