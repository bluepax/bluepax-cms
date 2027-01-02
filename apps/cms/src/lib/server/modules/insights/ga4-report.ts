// What the two GA4 panels show (docs/spec/README.md chapter 14, "看板"; docs/adr/0059):
// traffic and conversions, and the referrals of AI assistants — and the popular posts, which
// the dashboard's card reads too. Everything comes from the local tables the sync fills; a
// page that opens never asks Google.
import { schema, type Database } from '@bluepax/db';
import type { InsightsRange } from '@bluepax/presets';
import { and, desc, eq, gte, ne, or, sql, type SQL } from 'drizzle-orm';
import { AI_ASSISTANTS, GA4_LIMITS, aiAssistantOf } from '#lib/insights.ts';
import { daysBefore, zonedDay } from '../../dashboard.ts';
import { ga4Property, ga4SyncState, storedGa4 } from './ga4.ts';

/** Where the GA4 data stands, for the note under a panel and for its empty state. */
export interface Ga4Standing {
  /** GA4 is set up completely; without it nothing new arrives. */
  configured: boolean;
  /** The latest day the latest sync brought back. */
  dataThrough: string | null;
  lastSuccessAt: Date | null;
  /** The error code of the latest attempt when it failed. */
  error: string | null;
  /** The property's reporting time zone: the days are days of it. */
  timeZone: string;
}

export async function ga4Standing(db: Database, now = new Date()): Promise<Ga4Standing> {
  const [property, state, stored] = await Promise.all([
    ga4Property(db),
    ga4SyncState(db, now),
    storedGa4(db),
  ]);
  // Once the property or the authorization is gone, the sync's own record is too: the data says how far
  // it reaches.
  let dataThrough = state?.details.dataThrough ?? null;
  if (dataThrough === null) {
    const [last] = await db
      .select({ day: sql<string | null>`max(${schema.ga4Daily.day})` })
      .from(schema.ga4Daily);
    dataThrough = last?.day ?? null;
  }
  return {
    configured: property !== null,
    dataThrough,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    error: state?.error ?? null,
    timeZone: state?.details.timeZone ?? stored.timeZone ?? 'UTC',
  };
}

/** The days of a range, today of the property's time zone included, oldest first. */
function rangeOf(days: number, now: Date, timeZone: string): { first: string; all: string[] } {
  const today = zonedDay(now, timeZone);
  return {
    first: daysBefore(today, days - 1),
    all: Array.from({ length: days }, (_, i) => daysBefore(today, days - 1 - i)),
  };
}

const total = (column: unknown) => sql<number>`coalesce(sum(${column}), 0)::int`;

export interface SessionMetrics {
  sessions: number;
  engagedSessions: number;
  keyEvents: number;
}

export interface PopularPost {
  postId: string;
  locale: string;
  /** The title the post has now. */
  title: string;
  /**
   * The path with the most views over the whole range among those that were this post's
   * address; of several with as many, the first by name (docs/adr/0090).
   */
  path: string;
  views: number;
}

export interface PopularPostsInput {
  /** Days back from today of the property's time zone, today included. */
  days: number;
  limit: number;
  now?: Date;
}

/**
 * The posts with the most views in the range, the most first: only language versions that are
 * live now, under the title they have now. Also what the dashboard's "popular posts" card
 * shows, so its numbers are the panel's (chapter 28). Empty while GA4 brought nothing back.
 */
export async function popularPosts(db: Database, input: PopularPostsInput): Promise<PopularPost[]> {
  const now = input.now ?? new Date();
  const { timeZone } = await ga4Standing(db, now);
  return popularPostsSince(db, rangeOf(input.days, now, timeZone).first, input.limit);
}

async function popularPostsSince(
  db: Database,
  first: string,
  limit: number,
): Promise<PopularPost[]> {
  const rows = (
    await db.execute(sql`
      select p.post_id as "postId", p.locale, t.title,
             (array_agg(p.page order by p.views desc, p.page))[1] as path,
             sum(p.views)::int as views
        from (select post_id, locale, page, sum(views) as views
                from ga4_pages_daily
               where day >= ${first}::date and post_id is not null
               group by post_id, locale, page) p
        join posts_translations t
          on t.entity_id = p.post_id and t.locale = p.locale and t.status = 'published'
       group by p.post_id, p.locale, t.title
       order by sum(p.views) desc, t.title, p.post_id, p.locale
       limit ${limit}`)
  ).rows as unknown as PopularPost[];
  return rows;
}

export interface TrafficReport {
  standing: Ga4Standing;
  totals: SessionMetrics & {
    views: number;
    /** Engaged sessions per session, 0 to 1; null without sessions. */
    engagementRate: number | null;
    /** Users per day on average over the days that have data; users do not add up over days. */
    averageUsers: number | null;
  };
  /** One entry per day of the range; null where no data was brought back. */
  daily: { day: string; sessions: number | null; keyEvents: number | null }[];
  channels: ({ channel: string } & SessionMetrics)[];
  landingPages: ({ page: string } & SessionMetrics)[];
  posts: PopularPost[];
  events: { event: string; keyEvents: number }[];
}

export interface Ga4ReportInput {
  days: InsightsRange;
  now?: Date;
}

export async function trafficReport(db: Database, input: Ga4ReportInput): Promise<TrafficReport> {
  const now = input.now ?? new Date();
  const standing = await ga4Standing(db, now);
  const { first, all } = rangeOf(input.days, now, standing.timeZone);
  const d = schema.ga4Daily;
  const l = schema.ga4LandingPagesDaily;
  const e = schema.ga4EventsDaily;
  const perDay = await db
    .select({
      day: d.day,
      sessions: d.sessions,
      engagedSessions: d.engagedSessions,
      users: d.users,
      views: d.views,
      keyEvents: d.keyEvents,
    })
    .from(d)
    .where(and(gte(d.day, first), eq(d.channel, '')));
  const byDay = new Map(perDay.map((row) => [row.day, row]));
  const sum = (pick: (row: (typeof perDay)[number]) => number) =>
    perDay.reduce((n, row) => n + pick(row), 0);
  const sessions = sum((row) => row.sessions);
  const engagedSessions = sum((row) => row.engagedSessions);
  const channels = await db
    .select({
      channel: d.channel,
      sessions: total(d.sessions),
      engagedSessions: total(d.engagedSessions),
      keyEvents: total(d.keyEvents),
    })
    .from(d)
    .where(and(gte(d.day, first), ne(d.channel, '')))
    .groupBy(d.channel)
    .orderBy(desc(sql`sum(${d.sessions})`), d.channel)
    .limit(GA4_LIMITS.listed);
  const landingPages = await db
    .select({
      page: l.page,
      sessions: total(l.sessions),
      engagedSessions: total(l.engagedSessions),
      keyEvents: total(l.keyEvents),
    })
    .from(l)
    .where(gte(l.day, first))
    .groupBy(l.page)
    .orderBy(desc(sql`sum(${l.sessions})`), l.page)
    .limit(GA4_LIMITS.listed);
  const events = await db
    .select({ event: e.event, keyEvents: total(e.keyEvents) })
    .from(e)
    .where(gte(e.day, first))
    .groupBy(e.event)
    .orderBy(desc(sql`sum(${e.keyEvents})`), e.event)
    .limit(GA4_LIMITS.listed);
  return {
    standing,
    totals: {
      sessions,
      engagedSessions,
      keyEvents: sum((row) => row.keyEvents),
      views: sum((row) => row.views),
      engagementRate: sessions > 0 ? engagedSessions / sessions : null,
      averageUsers: perDay.length > 0 ? sum((row) => row.users) / perDay.length : null,
    },
    daily: all.map((day) => ({
      day,
      sessions: byDay.get(day)?.sessions ?? null,
      keyEvents: byDay.get(day)?.keyEvents ?? null,
    })),
    channels,
    landingPages,
    posts: await popularPostsSince(db, first, GA4_LIMITS.listed),
    events,
  };
}

export interface Ga4Summary {
  standing: Ga4Standing;
  /** Some day of the range has data: what the panel asks before it shows numbers. */
  hasData: boolean;
  sessions: number;
  keyEvents: number;
  /** The key events with the most occurrences, the most first. */
  events: { event: string; keyEvents: number }[];
  posts: PopularPost[];
}

export interface Ga4SummaryInput extends Ga4ReportInput {
  /** How many key events and posts to list. */
  events: number;
  posts: number;
}

/**
 * What the dashboard's conversion and popular posts cards show (chapter 14, "仪表盘上的看板
 * 卡片"; docs/adr/0061): the sessions, key events, top key events and top posts of the
 * traffic panel for the same range, without the rest of the panel.
 */
export async function ga4Summary(db: Database, input: Ga4SummaryInput): Promise<Ga4Summary> {
  const now = input.now ?? new Date();
  const standing = await ga4Standing(db, now);
  const { first } = rangeOf(input.days, now, standing.timeZone);
  const d = schema.ga4Daily;
  const e = schema.ga4EventsDaily;
  const [[sums], events, posts] = await Promise.all([
    db
      .select({
        sessions: total(d.sessions),
        keyEvents: total(d.keyEvents),
        days: sql<number>`count(*)::int`,
      })
      .from(d)
      .where(and(gte(d.day, first), eq(d.channel, ''))),
    db
      .select({ event: e.event, keyEvents: total(e.keyEvents) })
      .from(e)
      .where(gte(e.day, first))
      .groupBy(e.event)
      .orderBy(desc(sql`sum(${e.keyEvents})`), e.event)
      .limit(input.events),
    popularPostsSince(db, first, input.posts),
  ]);
  return {
    standing,
    hasData: (sums?.days ?? 0) > 0,
    sessions: sums?.sessions ?? 0,
    keyEvents: sums?.keyEvents ?? 0,
    events,
    posts,
  };
}

export interface AiReferralReport {
  standing: Ga4Standing;
  totals: SessionMetrics & {
    /** The share of all sessions of the range, 0 to 1; null without sessions. */
    share: number | null;
  };
  /** One entry per day of the range; null where no data was brought back. */
  daily: { day: string; sessions: number | null }[];
  assistants: ({ name: string } & SessionMetrics)[];
  sources: ({ source: string; assistant: string } & SessionMetrics)[];
}

/** The condition "this session source belongs to an AI assistant" for the stored sources. */
function aiSourceCondition(added: readonly string[]): SQL {
  const t = schema.ga4SourcesDaily;
  const hosts = [...new Set([...AI_ASSISTANTS.flatMap((a) => a.hosts), ...added])];
  return or(
    ...hosts.flatMap((host) => [
      eq(t.source, host),
      // `_` and `%` cannot be in a host name; the dot is literal in LIKE.
      sql`${t.source} like ${`%.${host}`}`,
    ]),
  )!;
}

/**
 * The sessions whose source is an AI assistant: `added` are the host names an admin put on
 * top of the built-in list. The sources are sorted into assistants here, so a changed list
 * re-sorts the past as well.
 */
export async function aiReferralReport(
  db: Database,
  input: Ga4ReportInput & { added: readonly string[] },
): Promise<AiReferralReport> {
  const now = input.now ?? new Date();
  const standing = await ga4Standing(db, now);
  const { first, all } = rangeOf(input.days, now, standing.timeZone);
  const t = schema.ga4SourcesDaily;
  const d = schema.ga4Daily;
  const mine = and(gte(t.day, first), aiSourceCondition(input.added));
  const perDay = await db
    .select({ day: t.day, sessions: total(t.sessions) })
    .from(t)
    .where(mine)
    .groupBy(t.day);
  const bySource = await db
    .select({
      source: t.source,
      sessions: total(t.sessions),
      engagedSessions: total(t.engagedSessions),
      keyEvents: total(t.keyEvents),
    })
    .from(t)
    .where(mine)
    .groupBy(t.source)
    .orderBy(desc(sql`sum(${t.sessions})`), t.source);
  const synced = await db
    .select({ day: d.day, sessions: d.sessions })
    .from(d)
    .where(and(gte(d.day, first), eq(d.channel, '')));
  const have = new Set(synced.map((row) => row.day));
  const allSessions = synced.reduce((n, row) => n + row.sessions, 0);
  const aiByDay = new Map(perDay.map((row) => [row.day, row.sessions]));

  const assistants = new Map<string, { name: string } & SessionMetrics>();
  const sources: AiReferralReport['sources'] = [];
  for (const row of bySource) {
    const name = aiAssistantOf(row.source, input.added);
    if (name === null) continue;
    sources.push({ ...row, assistant: name });
    const sum = assistants.get(name);
    if (sum) {
      sum.sessions += row.sessions;
      sum.engagedSessions += row.engagedSessions;
      sum.keyEvents += row.keyEvents;
    } else {
      assistants.set(name, {
        name,
        sessions: row.sessions,
        engagedSessions: row.engagedSessions,
        keyEvents: row.keyEvents,
      });
    }
  }
  const sessions = sources.reduce((n, row) => n + row.sessions, 0);
  return {
    standing,
    totals: {
      sessions,
      engagedSessions: sources.reduce((n, row) => n + row.engagedSessions, 0),
      keyEvents: sources.reduce((n, row) => n + row.keyEvents, 0),
      share: allSessions > 0 ? sessions / allSessions : null,
    },
    daily: all.map((day) => ({
      day,
      sessions: have.has(day) ? (aiByDay.get(day) ?? 0) : null,
    })),
    assistants: [...assistants.values()]
      .sort((a, b) => b.sessions - a.sessions || (a.name < b.name ? -1 : 1))
      .slice(0, GA4_LIMITS.listed),
    sources: sources.slice(0, GA4_LIMITS.listed),
  };
}
