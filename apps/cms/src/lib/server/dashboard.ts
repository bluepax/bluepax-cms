// The admin home (chapter 5, "仪表盘"; docs/adr/0050): read only, worked out when the page is
// opened. Cards: language versions in review, scheduled publications, recent publications and
// the inquiries of the last seven days; and reminders of what keeps inquiries from reaching
// anyone or the system from running well, each for those who can fix it. Since 1.1 the insights
// module adds three cards of its own (chapter 14, "仪表盘上的看板卡片"; docs/adr/0061): they
// are worked out by the module (`modules/insights/cards.ts`) and only placed here.
//
// Which cards appear depends only on the active modules and the account's permissions: a kind
// of content shows up for those who may open its list, a switched-off module is neither shown
// nor queried. The site type only orders the cards. Every number equals what the linked list
// shows with the same filter: the queries below use the lists' own rules (see the tests).
//
// Every query has a bound: counts read an index per content language, lists stop at
// `DASHBOARD_LIST_SIZE`, recent publications walk the revisions newest first and stop after
// `RECENT_SCAN_LIMIT` rows; the insights cards read a fixed number of sums and short lists.
import type { ModuleId } from '@bluepax/core';
import type { Database } from '@bluepax/db';
import { PRESETS, textDirection, type SiteType } from '@bluepax/presets';
import { sql, type SQL } from 'drizzle-orm';
import { SCHEDULE_OVERDUE_MS } from './content/schedules.ts';
import { mailEnabled } from './mail/outbox.ts';
import { API_MANAGE } from './modules/api/manifest.ts';
import { CATALOG_EDIT } from './modules/catalog/manifest.ts';
import { listInquiries } from './modules/inquiries/inquiries.ts';
import { INQUIRIES_MANAGE, INQUIRIES_VIEW } from './modules/inquiries/manifest.ts';
import { defaultRuleEmpty } from './modules/inquiries/routing.ts';
import type { InsightsCards } from './modules/insights/cards.ts';
import { INSIGHTS_MANAGE, INSIGHTS_VIEW } from './modules/insights/settings.ts';
import { failedInquiryDeliveries } from './modules/inquiries/webhooks/addresses.ts';
import { PAGES_EDIT } from './modules/pages/manifest.ts';
import { POSTS_EDIT } from './modules/posts/manifest.ts';
import { can, type AuthUser } from './modules/users/auth.ts';

/** Entries listed on a card. */
export const DASHBOARD_LIST_SIZE = 5;
/** Days of inquiries on the inquiries card, today included (the viewer's time zone). */
export const INQUIRY_DAYS = 7;
/** Revisions read in one step while looking for recent publications. */
export const RECENT_BATCH = 50;
/** Revisions read at most for recent publications, whatever is found. */
export const RECENT_SCAN_LIMIT = 500;

export const CONTENT_KINDS = ['page', 'post', 'catalog_item'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

/** The cards there are; the presets order them. The last three come from `insights`. */
export const DASHBOARD_CARDS = [
  'pending-drafts',
  'new-inquiries',
  'scheduled',
  'recent-published',
  'search-summary',
  'conversion-summary',
  'popular-posts',
] as const;
export type DashboardCard = (typeof DASHBOARD_CARDS)[number];

interface KindDef {
  /** Translations table and its title column (raw names; constants, never user input). */
  table: string;
  title: string;
  /** Whether a working copy of the shared fields (`locale = ''`) puts every language in review. */
  shared: boolean;
  module: ModuleId;
  /** The permission that opens the list, and with it this kind on the dashboard. */
  permission: string;
  list: string;
}

const KINDS: Record<ContentKind, KindDef> = {
  page: {
    table: 'pages_translations',
    title: 'title',
    shared: false,
    module: 'pages',
    permission: PAGES_EDIT,
    list: '/pages',
  },
  post: {
    table: 'posts_translations',
    title: 'title',
    shared: true,
    module: 'posts',
    permission: POSTS_EDIT,
    list: '/posts',
  },
  catalog_item: {
    table: 'catalog_items_translations',
    title: 'name',
    shared: true,
    module: 'catalog',
    permission: CATALOG_EDIT,
    list: '/catalog',
  },
};

/** The list of a kind in one language with a status filter, as the list page reads it. */
export function listHref(kind: ContentKind, locale: string, status: string): string {
  return `${KINDS[kind].list}?locale=${encodeURIComponent(locale)}&status=${status}`;
}

/** The editor of a language version. */
export function editHref(kind: ContentKind, id: string, locale: string): string {
  return `${KINDS[kind].list}/${id}?locale=${encodeURIComponent(locale)}`;
}

export interface DashboardEntry {
  kind: ContentKind;
  id: string;
  locale: string;
  dir: 'ltr' | 'rtl';
  /** The title in that language; empty when it has none. */
  title: string;
  href: string;
  /** Last change (in review), publication time (recent) or scheduled time. */
  at: Date;
}

export interface DashboardCount {
  kind: ContentKind;
  locale: string;
  count: number;
  href: string;
}

export interface PendingCard {
  total: number;
  counts: DashboardCount[];
  latest: DashboardEntry[];
}

export interface ScheduledEntry extends DashboardEntry {
  status: 'scheduled' | 'failed';
  overdue: boolean;
}

export interface ScheduledCard {
  total: number;
  /** Refused when their time came, plus those still waiting long after it (no worker?). */
  trouble: number;
  counts: DashboardCount[];
  next: ScheduledEntry[];
}

export interface RecentCard {
  latest: DashboardEntry[];
  /** The list of each kind with published languages (primary language first). */
  links: { kind: ContentKind; href: string }[];
}

export interface InquiryCard {
  total: number;
  /** Days counted, today included. */
  days: number;
  /** Days in the viewer's time zone, `YYYY-MM-DD`, both included. */
  from: string;
  to: string;
  href: string;
  latest: { id: string; name: string; company: string; createdAt: Date }[];
}

export type Reminder =
  | { kind: 'system'; status: 'warn' | 'fail' }
  | { kind: 'mail_off' }
  | { kind: 'nobody_told' }
  | { kind: 'push_failed'; count: number };

export interface Dashboard {
  /** Visible cards in display order. */
  cards: DashboardCard[];
  /** Kinds of content the account sees. */
  kinds: ContentKind[];
  pending: PendingCard | null;
  scheduled: ScheduledCard | null;
  recent: RecentCard | null;
  inquiries: InquiryCard | null;
  /** The cards of the insights module; null when it is off or the account may not see it. */
  insights: InsightsCards | null;
  /** Whether the popular posts link to their editors (the account may edit posts). */
  postsEditable: boolean;
  reminders: Reminder[];
  timeZone: string;
}

export interface DashboardInput {
  db: Database;
  user: Pick<AuthUser, 'role' | 'permissions' | 'inactiveModules'>;
  active: ReadonlySet<ModuleId>;
  siteType: SiteType;
  /** The viewer's; the last days of the inquiries are counted in it. */
  timeZone: string;
  languages: readonly { code: string; dir?: 'ltr' | 'rtl' }[];
  primary: string;
  /** The overall system status, asked only for admins (`api.manage`). */
  systemStatus: () => Promise<{ status: 'ok' | 'warn' | 'fail' }>;
  /**
   * The cards of the insights module (`insightsCards`), asked only while the module is active
   * and for accounts that may see the dashboards (`insights.view`).
   */
  insights: (options: { manage: boolean; now: Date }) => Promise<InsightsCards>;
  now?: Date;
}

/** The card order of a site type; cards the preset does not name come last. */
export function cardOrder(siteType: SiteType): DashboardCard[] {
  const named = PRESETS[siteType].dashboard.filter((key): key is DashboardCard =>
    (DASHBOARD_CARDS as readonly string[]).includes(key),
  );
  return [...named, ...DASHBOARD_CARDS.filter((key) => !named.includes(key))];
}

/** Kinds of content whose module is active, whoever asks. */
export function activeKinds(active: ReadonlySet<ModuleId>): ContentKind[] {
  return CONTENT_KINDS.filter((kind) => active.has(KINDS[kind].module));
}

/** Kinds of content the account may list, among the active modules. */
export function visibleKinds(
  user: DashboardInput['user'],
  active: ReadonlySet<ModuleId>,
): ContentKind[] {
  return CONTENT_KINDS.filter((kind) => {
    const def = KINDS[kind];
    return active.has(def.module) && can(user, def.permission);
  });
}

const list = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/** The language versions in review of a kind: the language row or its working copy. */
function inReview(kind: ContentKind, locales: readonly string[]): SQL {
  const def = KINDS[kind];
  const t = sql.raw(def.table);
  const title = sql.raw(def.title);
  const copyLocale = def.shared ? sql`d.locale in (t.locale, '')` : sql`d.locale = t.locale`;
  return sql`
    select t.entity_id, t.locale, t.${title} as title, t.updated_at as changed
      from ${t} t
     where t.locale in (${list(locales)}) and t.status = 'in_review'
    union all
    select t.entity_id, t.locale, t.${title} as title, d.updated_at as changed
      from drafts d
      join ${t} t on t.entity_id = d.entity_id and ${copyLocale}
     where d.entity_type = ${kind} and d.status = 'in_review' and t.locale in (${list(locales)})`;
}

const epoch = (column: SQL) => sql`(extract(epoch from ${column}) * 1000)::float8`;

interface Context {
  db: Database;
  locales: string[];
  dirs: Map<string, 'ltr' | 'rtl'>;
}

function entry(
  ctx: Context,
  kind: ContentKind,
  row: { entity_id: string; locale: string; title: string; at: number },
): DashboardEntry {
  return {
    kind,
    id: row.entity_id,
    locale: row.locale,
    dir: ctx.dirs.get(row.locale) ?? textDirection(row.locale),
    title: row.title,
    href: editHref(kind, row.entity_id, row.locale),
    at: new Date(row.at),
  };
}

/** Counts per kind and language, in the order of kinds and content languages. */
function sortedCounts(
  ctx: Context,
  rows: { kind: ContentKind; locale: string; count: number }[],
  status: string,
): DashboardCount[] {
  const order = (row: { kind: ContentKind; locale: string }) =>
    CONTENT_KINDS.indexOf(row.kind) * 1000 + ctx.locales.indexOf(row.locale);
  return rows
    .filter((row) => row.count > 0)
    .sort((a, b) => order(a) - order(b))
    .map((row) => ({ ...row, href: listHref(row.kind, row.locale, status) }));
}

async function pendingCard(ctx: Context, kinds: ContentKind[]): Promise<PendingCard> {
  const counts: { kind: ContentKind; locale: string; count: number }[] = [];
  const latest: DashboardEntry[] = [];
  for (const kind of kinds) {
    const review = inReview(kind, ctx.locales);
    // A language whose row and copy are both in review is one entry.
    const grouped = await ctx.db.execute<{ locale: string; n: number }>(sql`
      select locale, count(*)::int as n
        from (select distinct entity_id, locale from (${review}) r) x
       group by locale`);
    counts.push(...grouped.rows.map((row) => ({ kind, locale: row.locale, count: row.n })));
    const rows = await ctx.db.execute<{
      entity_id: string;
      locale: string;
      title: string;
      at: number;
    }>(sql`
      select entity_id, locale, title, ${epoch(sql`max(changed)`)} as at
        from (${review}) r
       group by entity_id, locale, title
       order by max(changed) desc, entity_id, locale
       limit ${DASHBOARD_LIST_SIZE}`);
    latest.push(...rows.rows.map((row) => entry(ctx, kind, row)));
  }
  const sorted = sortedCounts(ctx, counts, 'in_review');
  return {
    total: sorted.reduce((sum, row) => sum + row.count, 0),
    counts: sorted,
    latest: newestFirst(latest).slice(0, DASHBOARD_LIST_SIZE),
  };
}

const newestFirst = <T extends { at: Date; id: string; locale: string }>(rows: T[]) =>
  rows.sort(
    (a, b) =>
      b.at.getTime() - a.at.getTime() ||
      a.id.localeCompare(b.id) ||
      a.locale.localeCompare(b.locale),
  );

async function scheduledCard(
  ctx: Context,
  kinds: ContentKind[],
  now: Date,
): Promise<ScheduledCard | null> {
  const counts: { kind: ContentKind; locale: string; count: number }[] = [];
  const candidates: ScheduledEntry[] = [];
  const late = new Date(now.getTime() - SCHEDULE_OVERDUE_MS);
  let trouble = 0;
  for (const kind of kinds) {
    const def = KINDS[kind];
    const t = sql.raw(def.table);
    const title = sql.raw(def.title);
    // The list filter `scheduled` is "the language row has a schedule": join the rows.
    const from = sql`
      from publish_schedules s
      join ${t} t on t.entity_id = s.entity_id and t.locale = s.locale
     where s.entity_type = ${kind} and s.locale in (${list(ctx.locales)})`;
    const grouped = await ctx.db.execute<{ locale: string; n: number; trouble: number }>(sql`
      select s.locale, count(*)::int as n,
             (count(*) filter (where s.status = 'failed' or s.publish_at < ${late}))::int as trouble
        ${from}
       group by s.locale`);
    for (const row of grouped.rows) {
      counts.push({ kind, locale: row.locale, count: row.n });
      trouble += row.trouble;
    }
    const rows = await ctx.db.execute<{
      entity_id: string;
      locale: string;
      title: string;
      at: number;
      status: 'scheduled' | 'failed';
    }>(sql`
      select s.entity_id, s.locale, t.${title} as title, s.status, ${epoch(sql`s.publish_at`)} as at
        ${from}
       order by (s.status = 'failed' or s.publish_at < ${late}) desc, s.publish_at, s.id
       limit ${DASHBOARD_LIST_SIZE}`);
    candidates.push(
      ...rows.rows.map((row) => ({
        ...entry(ctx, kind, row),
        status: row.status,
        overdue: row.status === 'scheduled' && row.at < late.getTime(),
      })),
    );
  }
  const sorted = sortedCounts(ctx, counts, 'scheduled');
  const total = sorted.reduce((sum, row) => sum + row.count, 0);
  if (total === 0) return null;
  const troubled = (e: ScheduledEntry) => e.status === 'failed' || e.overdue;
  candidates.sort(
    (a, b) =>
      Number(troubled(b)) - Number(troubled(a)) ||
      a.at.getTime() - b.at.getTime() ||
      a.id.localeCompare(b.id) ||
      a.locale.localeCompare(b.locale),
  );
  return { total, trouble, counts: sorted, next: candidates.slice(0, DASHBOARD_LIST_SIZE) };
}

/**
 * The latest publications whose language is still live, one per language version: revisions
 * newest first (one is written at every publication, scheduled ones too), in steps, until
 * enough are found or `RECENT_SCAN_LIMIT` revisions were read.
 */
async function recentCard(ctx: Context, kinds: ContentKind[]): Promise<RecentCard> {
  return {
    latest: await latestPublications(ctx, kinds, { limit: DASHBOARD_LIST_SIZE }),
    links: kinds.map((kind) => ({ kind, href: listHref(kind, ctx.locales[0]!, 'published') })),
  };
}

/**
 * The newest publications whose language is still live, one per language version, newest
 * first: at most `limit`, and with `since` only those published from then on. Also what the
 * insights dashboards list (docs/adr/0055).
 */
export async function latestPublications(
  ctx: { db: Database; locales: string[]; dirs: Map<string, 'ltr' | 'rtl'> },
  kinds: ContentKind[],
  options: { limit: number; since?: Date },
): Promise<DashboardEntry[]> {
  if (kinds.length === 0 || ctx.locales.length === 0) return [];
  const { limit, since } = options;
  const joins = kinds.map((kind, n) => {
    const def = KINDS[kind];
    const alias = sql.raw(`t${n}`);
    return {
      join: sql`left join ${sql.raw(def.table)} ${alias} on r.entity_type = ${kind}
        and ${alias}.entity_id = r.entity_id and ${alias}.locale = r.locale
        and ${alias}.status = 'published'`,
      live: sql`${alias}.entity_id is not null`,
      title: sql`${alias}.${sql.raw(def.title)}`,
    };
  });
  const found = new Map<string, DashboardEntry>();
  const seen = new Set<string>();
  let before: { cursor: string; id: string } | null = null;
  for (let read = 0; read < RECENT_SCAN_LIMIT && found.size < limit;) {
    const rows: {
      id: string;
      entity_type: ContentKind;
      entity_id: string;
      locale: string;
      title: string | null;
      live: boolean;
      at: number;
      cursor: string;
    }[] = (
      await ctx.db.execute(sql`
        select r.id, r.entity_type, r.entity_id, r.locale,
               coalesce(${sql.join(
                 joins.map((j) => j.title),
                 sql`, `,
               )}) as title,
               (${sql.join(
                 joins.map((j) => j.live),
                 sql` or `,
               )}) as live,
               ${epoch(sql`r.published_at`)} as at,
               r.published_at::text as cursor
          from revisions r
          ${sql.join(
            joins.map((j) => j.join),
            sql` `,
          )}
         where r.entity_type in (${list(kinds)}) and r.locale in (${list(ctx.locales)})
           ${since ? sql`and r.published_at >= ${since.toISOString()}::timestamptz` : sql``}
           ${
             before
               ? sql`and (r.published_at, r.id) < (${before.cursor}::timestamptz, ${before.id}::uuid)`
               : sql``
           }
         order by r.published_at desc nulls last, r.id desc nulls last
         limit ${RECENT_BATCH}`)
    ).rows as never;
    read += rows.length;
    for (const row of rows) {
      const key = `${row.entity_type}/${row.entity_id}/${row.locale}`;
      // Only the newest publication of a language version counts, live or not.
      if (seen.has(key)) continue;
      seen.add(key);
      if (row.live && found.size < limit) {
        found.set(key, entry(ctx, row.entity_type, { ...row, title: row.title ?? '' }));
      }
    }
    const last = rows.at(-1);
    if (rows.length < RECENT_BATCH || !last) break;
    // The exact stored time (microseconds), not the rounded milliseconds.
    before = { cursor: last.cursor, id: last.id };
  }
  return [...found.values()];
}

/** Today in a time zone, `YYYY-MM-DD`. */
export function zonedDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** A day `days` before `day`, both `YYYY-MM-DD`. */
export function daysBefore(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

async function inquiryCard(ctx: Context, timeZone: string, now: Date): Promise<InquiryCard> {
  const to = zonedDay(now, timeZone);
  const from = daysBefore(to, INQUIRY_DAYS - 1);
  // The list's own filter: every status but spam, so the honeypot's catches are left out.
  const listed = await listInquiries(
    ctx.db,
    { status: '', businessType: '', assignee: '', from, to, query: '' },
    timeZone,
    1,
    { pageSize: DASHBOARD_LIST_SIZE },
  );
  return {
    total: listed.total,
    days: INQUIRY_DAYS,
    from,
    to,
    href: `/inquiries?from=${from}&to=${to}`,
    latest: listed.items.map(({ id, name, company, createdAt }) => ({
      id,
      name,
      company,
      createdAt,
    })),
  };
}

async function reminders(input: DashboardInput, inquiriesOn: boolean): Promise<Reminder[]> {
  const { db, user } = input;
  const found: Reminder[] = [];
  if (can(user, API_MANAGE)) {
    const { status } = await input.systemStatus();
    if (status !== 'ok') found.push({ kind: 'system', status });
  }
  if (inquiriesOn) {
    if (can(user, 'site.manage') && !(await mailEnabled(db))) found.push({ kind: 'mail_off' });
    if (can(user, INQUIRIES_MANAGE)) {
      if (await defaultRuleEmpty(db)) found.push({ kind: 'nobody_told' });
      const failed = await failedInquiryDeliveries(
        db,
        new Date((input.now ?? new Date()).getTime() - 24 * 60 * 60 * 1000),
      );
      if (failed > 0) found.push({ kind: 'push_failed', count: failed });
    }
  }
  return found;
}

export async function dashboard(input: DashboardInput): Promise<Dashboard> {
  const now = input.now ?? new Date();
  // The primary language first, then the others in the configured order.
  const languages = [
    ...input.languages.filter((l) => l.code === input.primary),
    ...input.languages.filter((l) => l.code !== input.primary),
  ];
  const ctx: Context = {
    db: input.db,
    locales: languages.map((l) => l.code),
    dirs: new Map(languages.map((l) => [l.code, l.dir ?? textDirection(l.code)])),
  };
  const kinds = visibleKinds(input.user, input.active);
  const inquiriesOn = input.active.has('inquiries') && can(input.user, INQUIRIES_VIEW);
  const hasKinds = kinds.length > 0 && ctx.locales.length > 0;
  const pending = hasKinds ? await pendingCard(ctx, kinds) : null;
  const scheduled = hasKinds ? await scheduledCard(ctx, kinds, now) : null;
  const recent = hasKinds ? await recentCard(ctx, kinds) : null;
  const inquiries = inquiriesOn ? await inquiryCard(ctx, input.timeZone, now) : null;
  // A module that is off is neither shown nor read; neither is one the account may not see.
  const insights =
    input.active.has('insights') && can(input.user, INSIGHTS_VIEW)
      ? await input.insights({ manage: can(input.user, INSIGHTS_MANAGE), now })
      : null;
  const visible: Record<DashboardCard, boolean> = {
    'pending-drafts': pending !== null,
    scheduled: scheduled !== null,
    'recent-published': recent !== null,
    'new-inquiries': inquiries !== null,
    'search-summary': insights !== null,
    'conversion-summary': insights !== null,
    'popular-posts': insights !== null,
  };
  return {
    cards: cardOrder(input.siteType).filter((card) => visible[card]),
    kinds,
    pending,
    scheduled,
    recent,
    inquiries,
    insights,
    postsEditable: kinds.includes('post'),
    reminders: await reminders(input, input.active.has('inquiries')),
    timeZone: input.timeZone,
  };
}
