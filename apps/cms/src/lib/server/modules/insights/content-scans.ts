// Running the content scan and reading its results (docs/spec/README.md chapter 14, "看板";
// docs/adr/0056). The worker scans once a day at 03:00 of the site's time zone; whoever may
// view the dashboards can start one more at any time. One scan at a time. The pages read the
// latest finished scan and the counts of the earlier ones; nothing is worked out when a page
// opens. Scans are kept 90 days, the problems themselves only of the latest finished scan.
import type { ModuleId, ModuleRegistry } from '@bluepax/core';
import { schema, type Database } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { textDirection, type InsightsRange } from '@bluepax/presets';
import { and, desc, eq, gt, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import {
  CONTENT_AUDIT_CATEGORIES,
  CONTENT_LIMITS,
  CONTENT_READINESS_CATEGORIES,
  type ContentCategory,
} from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import { daysBefore, editHref, zonedDay, type ContentKind } from '../../dashboard.ts';
import { activeModules, instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import type { Actor } from '../site/settings.ts';
import { scanContent } from './content-scan.ts';

/** A scan that made no progress for this long is treated as interrupted. */
export const SCAN_STALE_MS = 10 * 60_000;

/** The daily scan: 03:00 in the site's time zone. */
export const SCAN_SCHEDULE = { key: 'daily', cron: '0 3 * * *' } as const;

const SCAN_LOCK = 'insights.content_scan';
/** Rows of one insert. */
const INSERT_SLICE = 500;

export class ScanRunningError extends Error {
  override name = 'ScanRunningError';
}

const s = schema.contentScans;
const i = schema.contentIssues;
const active = () => inArray(s.status, ['queued', 'running']);
const fresh = () => gt(s.updatedAt, sql`now() - make_interval(secs => ${SCAN_STALE_MS / 1000})`);

/** Scans left behind without progress are recorded as interrupted. Inside the lock. */
async function endStale(tx: Parameters<Parameters<Database['transaction']>[0]>[0]) {
  await tx
    .update(s)
    .set({ status: 'failed', error: 'interrupted', finishedAt: sql`now()`, updatedAt: sql`now()` })
    .where(active());
}

/**
 * Starts a scan someone asked for: refused with ScanRunningError while another one waits or
 * runs. The click is audited. Returns the new scan's ID.
 */
export async function requestContentScan(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<string> {
  const id = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SCAN_LOCK}))`);
    const [running] = await tx.select({ id: s.id }).from(s).where(and(active(), fresh())).limit(1);
    if (running) throw new ScanRunningError();
    await endStale(tx);
    const [created] = await tx
      .insert(s)
      .values({ source: 'manual', requestedBy: actor.id })
      .returning({ id: s.id });
    await audit(tx, {
      action: 'insights.content_scan',
      actorId: actor.id,
      targetType: 'content_scan',
      targetId: created!.id,
      ip: actor.ip,
    });
    return created!.id;
  });
  // After the commit, so the job finds its row. Should this fail, the row counts as
  // interrupted after SCAN_STALE_MS and a new scan can start.
  await jobs.send('content-scan', { scanId: id });
  return id;
}

export interface ScanContext {
  db: Database;
  registry: ModuleRegistry;
  now?: Date;
}

/**
 * Runs one scan: the one a job names, or — for the daily job, which names none — a new one,
 * unless a scan is waiting or running already. Returns the scan's ID, or null when there was
 * nothing to do. A scan that fails is recorded as failed and the error is thrown on.
 */
export async function runContentScan(
  ctx: ScanContext,
  data: { scanId?: string },
): Promise<string | null> {
  const { db } = ctx;
  let id: string | undefined;
  if (data.scanId) {
    const [claimed] = await db
      .update(s)
      .set({ status: 'running', startedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(s.id, data.scanId), eq(s.status, 'queued')))
      .returning({ id: s.id });
    id = claimed?.id;
  } else {
    id = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SCAN_LOCK}))`);
      const [running] = await tx
        .select({ id: s.id })
        .from(s)
        .where(and(active(), fresh()))
        .limit(1);
      if (running) return undefined;
      await endStale(tx);
      const [created] = await tx
        .insert(s)
        .values({ source: 'schedule', status: 'running', startedAt: sql`now()` })
        .returning({ id: s.id });
      return created!.id;
    });
  }
  if (!id) return null;
  const scanId = id;
  try {
    const settings = await instanceSettings(db);
    const modules = await activeModules(db, ctx.registry);
    const outcome = await scanContent(db, { settings, active: modules, now: ctx.now });
    await db.transaction(async (tx) => {
      // Only while it is still this scan's turn: one recorded as interrupted writes nothing.
      const [done] = await tx
        .update(s)
        .set({
          status: 'done',
          scanned: outcome.scanned,
          counts: outcome.counts,
          finishedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(s.id, scanId), eq(s.status, 'running')))
        .returning({ id: s.id });
      if (!done) return;
      for (let start = 0; start < outcome.issues.length; start += INSERT_SLICE) {
        await tx.insert(i).values(
          outcome.issues.slice(start, start + INSERT_SLICE).map((issue, offset) => ({
            scanId,
            category: issue.category,
            entityType: issue.entityType,
            entityId: issue.entityId,
            locale: issue.locale,
            title: issue.title,
            detail: issue.detail,
            position: start + offset,
          })),
        );
      }
      // The problems of earlier scans are replaced; their counts stay for the trend.
      await tx.delete(i).where(ne(i.scanId, scanId));
      await tx
        .delete(s)
        .where(
          and(
            ne(s.id, scanId),
            sql`${s.createdAt} < now() - make_interval(days => ${CONTENT_LIMITS.keepDays})`,
          ),
        );
    });
    return scanId;
  } catch (error) {
    await db
      .update(s)
      .set({ status: 'failed', error: 'error', finishedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(s.id, scanId), eq(s.status, 'running')));
    log('error', 'content scan failed', {
      scan: scanId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Keeps the daily schedule at 03:00 of the site's time zone: written when it is missing or the
 * time zone changed. An instance that is not set up yet has no schedule.
 */
export async function syncScanSchedule(
  db: Database,
  jobs: Pick<Jobs, 'schedule' | 'getSchedule'>,
): Promise<void> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, 'site'));
  const tz = (row?.value as { timezone?: unknown } | undefined)?.timezone;
  if (typeof tz !== 'string' || tz === '') return;
  const current = await jobs.getSchedule('content-scan', SCAN_SCHEDULE.key);
  if (current?.cron === SCAN_SCHEDULE.cron && current.tz === tz) return;
  await jobs.schedule(
    'content-scan',
    SCAN_SCHEDULE.cron,
    {},
    { key: SCAN_SCHEDULE.key, tz, singletonKey: SCAN_SCHEDULE.key, missed: 'once' },
  );
}

// ---------------------------------------------------------------------------------------------
// Reading

/**
 * Whether a scan is waiting or running now, by the newest scan alone: what a panel asks while
 * it waits for one, so the whole dashboard is not read again every two seconds
 * (docs/adr/0062). The same rule as `contentReport`'s `running`.
 */
export async function scanRunning(db: Database, now = new Date()): Promise<boolean> {
  const [newest] = await db
    .select({ status: s.status, updatedAt: s.updatedAt })
    .from(s)
    .orderBy(desc(s.createdAt), desc(s.id))
    .limit(1);
  return (
    !!newest &&
    (newest.status === 'queued' || newest.status === 'running') &&
    now.getTime() - newest.updatedAt.getTime() <= SCAN_STALE_MS
  );
}

export type ContentPanel = 'audit' | 'readiness';

const PANEL_CATEGORIES: Record<ContentPanel, readonly ContentCategory[]> = {
  audit: CONTENT_AUDIT_CATEGORIES,
  readiness: CONTENT_READINESS_CATEGORIES,
};

export interface IssueView {
  id: string;
  kind: ContentKind;
  locale: string;
  dir: 'ltr' | 'rtl';
  title: string;
  /** The editor of that language version; null when the account may not open it. */
  href: string | null;
  detail: Record<string, unknown>;
}

export interface CategoryView {
  category: ContentCategory;
  count: number;
  /** The first ones, at most `CONTENT_LIMITS.listed`. */
  issues: IssueView[];
}

export interface ContentReport {
  /** The latest finished scan; null before the first one. */
  scan: { id: string; finishedAt: Date; scanned: number; source: string } | null;
  /** A scan is waiting or running now. */
  running: boolean;
  /** The newest scan failed, so what is shown is older than it should be. */
  failed: boolean;
  /** The categories the latest scan checked, in the panel's order. */
  categories: CategoryView[];
  total: number;
  /** Problems of this panel per day of the site, from each day's last scan; null without one. */
  trend: { day: string; count: number | null }[];
}

export interface ReportInput {
  db: Database;
  panel: ContentPanel;
  active: ReadonlySet<ModuleId>;
  /** Kinds whose editors the account may open (`visibleKinds`). */
  editable: readonly ContentKind[];
  timeZone: string;
  languages: readonly { code: string; dir?: 'ltr' | 'rtl' }[];
  days: InsightsRange;
  now?: Date;
}

const KIND_MODULE: Record<ContentKind, ModuleId> = {
  page: 'pages',
  post: 'posts',
  catalog_item: 'catalog',
};

/**
 * What a panel shows: the latest finished scan's problems of its categories, and the trend of
 * their number over the chosen range. Four statements. Problems of a kind whose module is off
 * now are left out; a link to an editor is only given for kinds the account may edit.
 */
export async function contentReport(input: ReportInput): Promise<ContentReport> {
  const { db, timeZone, days } = input;
  const now = input.now ?? new Date();
  const wanted = PANEL_CATEGORIES[input.panel];
  const last = zonedDay(now, timeZone);
  const first = daysBefore(last, days - 1);

  const [newest] = await db
    .select({ status: s.status, updatedAt: s.updatedAt })
    .from(s)
    .orderBy(desc(s.createdAt))
    .limit(1);
  const history = await db
    .select({
      id: s.id,
      finishedAt: s.finishedAt,
      scanned: s.scanned,
      source: s.source,
      counts: s.counts,
      day: sql<string>`(${s.finishedAt} at time zone ${timeZone})::date::text`,
    })
    .from(s)
    .where(
      and(
        eq(s.status, 'done'),
        isNotNull(s.finishedAt),
        sql`${s.finishedAt} >= (${first}::date::timestamp at time zone ${timeZone})`,
      ),
    )
    .orderBy(desc(s.finishedAt));
  // The latest finished scan may be older than the range.
  const [latest] =
    history.length > 0
      ? history
      : await db
          .select({
            id: s.id,
            finishedAt: s.finishedAt,
            scanned: s.scanned,
            source: s.source,
            counts: s.counts,
            day: sql<string>`''`,
          })
          .from(s)
          .where(and(eq(s.status, 'done'), isNotNull(s.finishedAt)))
          .orderBy(desc(s.finishedAt))
          .limit(1);

  const sum = (counts: Record<string, number>) =>
    wanted.reduce((total, category) => total + (counts[category] ?? 0), 0);
  const byDay = new Map<string, number>();
  // Newest first: the first scan seen of a day is that day's last one.
  for (const scan of history) if (!byDay.has(scan.day)) byDay.set(scan.day, sum(scan.counts));
  const trend: ContentReport['trend'] = [];
  const end = Date.parse(`${last}T00:00:00Z`);
  for (let at = Date.parse(`${first}T00:00:00Z`); at <= end; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    trend.push({ day, count: byDay.get(day) ?? null });
  }

  const running =
    !!newest &&
    (newest.status === 'queued' || newest.status === 'running') &&
    now.getTime() - newest.updatedAt.getTime() <= SCAN_STALE_MS;
  const failed = !!newest && !running && newest.status !== 'done';
  if (!latest) return { scan: null, running, failed, categories: [], total: 0, trend };

  const checked = wanted.filter((category) => category in latest.counts);
  const kinds = (Object.keys(KIND_MODULE) as ContentKind[]).filter((kind) =>
    input.active.has(KIND_MODULE[kind]),
  );
  const rows =
    checked.length > 0 && kinds.length > 0
      ? (
          await db.execute<{
            id: string;
            category: ContentCategory;
            entity_type: ContentKind;
            entity_id: string;
            locale: string;
            title: string;
            detail: Record<string, unknown>;
            total: number;
          }>(sql`
            select id, category, entity_type, entity_id, locale, title, detail, total
              from (select content_issues.*,
                           row_number() over (partition by category order by position) as n,
                           count(*) over (partition by category)::int as total
                      from content_issues
                     where scan_id = ${latest.id}
                       and category in (${sql.join(
                         checked.map((category) => sql`${category}`),
                         sql`, `,
                       )})
                       and entity_type in (${sql.join(
                         kinds.map((kind) => sql`${kind}`),
                         sql`, `,
                       )})) listed
             where n <= ${CONTENT_LIMITS.listed}
             order by position`)
        ).rows
      : [];
  const dirs = new Map(
    input.languages.map((language) => [
      language.code,
      language.dir ?? textDirection(language.code),
    ]),
  );
  const dirOf = (locale: string) => dirs.get(locale) ?? textDirection(locale);
  const categories: CategoryView[] = checked.map((category) => {
    const mine = rows.filter((row) => row.category === category);
    return {
      category,
      count: mine[0]?.total ?? 0,
      issues: mine.map((row) => ({
        id: row.id,
        kind: row.entity_type,
        locale: row.locale,
        dir: dirOf(
          typeof row.detail.titleLocale === 'string' ? row.detail.titleLocale : row.locale,
        ),
        title: row.title,
        href: input.editable.includes(row.entity_type)
          ? editHref(row.entity_type, row.entity_id, row.locale)
          : null,
        detail: row.detail,
      })),
    };
  });
  return {
    scan: {
      id: latest.id,
      finishedAt: latest.finishedAt!,
      scanned: latest.scanned,
      source: latest.source,
    },
    running,
    failed,
    categories,
    total: categories.reduce((total, category) => total + category.count, 0),
    trend,
  };
}
