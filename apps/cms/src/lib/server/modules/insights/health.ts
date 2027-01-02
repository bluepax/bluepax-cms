// The technical health panel of the SEO dashboard (docs/spec/README.md chapter 14, "看板";
// docs/adr/0055): the 404 ranking from the log the frontend reports to (`seo`), and the recent
// publications from the revisions. Read-only, from local tables, bounded by the chosen range.
// The 404 log counts by UTC day (that is how it is stored); publications by the viewer's day.
// "301 命中" joins with the crawler statistics, which add the events it needs to the Event API.
import type { ModuleId } from '@bluepax/core';
import { schema, type Database } from '@bluepax/db';
import { textDirection, type InsightsRange } from '@bluepax/presets';
import { gte, sql } from 'drizzle-orm';
import {
  activeKinds,
  daysBefore,
  latestPublications,
  zonedDay,
  type ContentKind,
  type DashboardEntry,
} from '../../dashboard.ts';
import { listNotFound, utcDay, type NotFoundRow } from '../seo/not-found.ts';

/** Rows of the 404 ranking and of the publication list. */
export const HEALTH_LIST_SIZE = 10;

export interface DayCount {
  /** `YYYY-MM-DD`. */
  day: string;
  count: number;
}

/** Every day from `first` to `last` with its count, 0 where nothing was counted. */
function fillDays(first: string, last: string, counted: Map<string, number>): DayCount[] {
  const days: DayCount[] = [];
  const end = Date.parse(`${last}T00:00:00Z`);
  for (let at = Date.parse(`${first}T00:00:00Z`); at <= end; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    days.push({ day, count: counted.get(day) ?? 0 });
  }
  return days;
}

export interface NotFoundHealth {
  /** The addresses reported most in the range. */
  top: NotFoundRow[];
  /** Different addresses reported in the range. */
  paths: number;
  /** Reports in the range, those past the daily limit of addresses included. */
  hits: number;
  /** Reports per UTC day, every day of the range. */
  daily: DayCount[];
}

export async function notFoundHealth(
  db: Database,
  days: InsightsRange,
  now = new Date(),
): Promise<NotFoundHealth> {
  const n = schema.notFoundLog;
  const last = utcDay(now);
  const first = utcDay(new Date(now.getTime() - (days - 1) * 86_400_000));
  const list = await listNotFound(db, { days, pageSize: HEALTH_LIST_SIZE }, now);
  const rows = await db
    .select({ day: n.day, hits: sql<number>`sum(${n.hits})::int` })
    .from(n)
    .where(gte(n.day, first))
    .groupBy(n.day);
  const counted = new Map(rows.map((row) => [row.day, row.hits]));
  const daily = fillDays(first, last, counted);
  return {
    top: list.items,
    paths: list.total,
    hits: daily.reduce((sum, day) => sum + day.count, 0),
    daily,
  };
}

export interface PublishedEntry extends Omit<DashboardEntry, 'href'> {
  /** The editor of that language version; null when the account may not open it. */
  href: string | null;
}

export interface PublishingHealth {
  /** The newest publications of the range that are still live, one per language version. */
  latest: PublishedEntry[];
  /** Publications in the range, repeated ones of the same language version included. */
  total: number;
  /** Publications per day of the viewer, every day of the range. */
  daily: DayCount[];
}

export interface PublishingInput {
  db: Database;
  active: ReadonlySet<ModuleId>;
  /** Kinds whose editors the account may open (`visibleKinds`). */
  editable: readonly ContentKind[];
  timeZone: string;
  languages: readonly { code: string; dir?: 'ltr' | 'rtl' }[];
  days: InsightsRange;
  now?: Date;
}

/**
 * Publications of pages, posts and catalog items (of the active modules) in the range. The
 * titles are those of live content, so everyone who may see the dashboards sees them all; the
 * link to an editor is only given for kinds the account may edit.
 */
export async function publishingHealth(input: PublishingInput): Promise<PublishingHealth> {
  const { db, timeZone, days } = input;
  const now = input.now ?? new Date();
  const kinds = activeKinds(input.active);
  const locales = input.languages.map((language) => language.code);
  const last = zonedDay(now, timeZone);
  const first = daysBefore(last, days - 1);
  if (kinds.length === 0 || locales.length === 0) {
    return { latest: [], total: 0, daily: fillDays(first, last, new Map()) };
  }
  // The first instant of the first day in the viewer's zone.
  const since = sql`(${first}::date::timestamp at time zone ${timeZone})`;
  const text = (values: readonly string[]) =>
    sql.join(
      values.map((value) => sql`${value}`),
      sql`, `,
    );
  const counts = await db.execute<{ day: string; n: number }>(sql`
    select (r.published_at at time zone ${timeZone})::date::text as day, count(*)::int as n
      from revisions r
     where r.published_at >= ${since}
       and r.entity_type in (${text(kinds)}) and r.locale in (${text(locales)})
     group by 1`);
  const daily = fillDays(first, last, new Map(counts.rows.map((row) => [row.day, row.n])));
  const [start] = (
    await db.execute<{ at: number }>(
      sql`select (extract(epoch from ${since}) * 1000)::float8 as at`,
    )
  ).rows;
  const latest = await latestPublications(
    {
      db,
      locales,
      dirs: new Map(
        input.languages.map((language) => [
          language.code,
          language.dir ?? textDirection(language.code),
        ]),
      ),
    },
    kinds,
    { limit: HEALTH_LIST_SIZE, since: new Date(start?.at ?? 0) },
  );
  return {
    latest: latest.map((entry) => ({
      ...entry,
      href: input.editable.includes(entry.kind) ? entry.href : null,
    })),
    total: daily.reduce((sum, day) => sum + day.count, 0),
    daily,
  };
}
