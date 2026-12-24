// Tables of the insights module, see docs/spec/README.md chapters 14 ("看板") and 24 and
// docs/adr/0056, 0057: the scans of the live content behind the content audit and content
// readiness panels — a scan reads local tables only; its counts stay for the trend, the
// problems themselves are kept for the latest finished scan only — and what the frontend
// reports through the Event API: visits of crawlers and hits of 301 entries.
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './core.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

/** `schedule`: the daily job; `manual`: someone pressed "scan again". */
export const CONTENT_SCAN_SOURCES = ['schedule', 'manual'] as const;
export type ContentScanSource = (typeof CONTENT_SCAN_SOURCES)[number];

export const CONTENT_SCAN_STATUSES = ['queued', 'running', 'done', 'failed'] as const;
export type ContentScanStatus = (typeof CONTENT_SCAN_STATUSES)[number];

/** One scan of the live content (chapter 24, `content_scans`). */
export const contentScans = pgTable(
  'content_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status').$type<ContentScanStatus>().notNull().default('queued'),
    source: text('source').$type<ContentScanSource>().notNull(),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    /** Live language versions the scan looked at. */
    scanned: integer('scanned').notNull().default(0),
    /** Problems per category; a category that was not checked (module off) is left out. */
    counts: jsonb('counts').$type<Record<string, number>>().notNull().default({}),
    error: text('error'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    startedAt: timestamptz('started_at'),
    finishedAt: timestamptz('finished_at'),
    /** Last progress; a scan that makes none for a while is treated as interrupted. */
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('content_scans_finished_idx').on(t.finishedAt.desc()),
    check(
      'content_scans_status_check',
      sql`${t.status} in ('queued', 'running', 'done', 'failed')`,
    ),
    check('content_scans_source_check', sql`${t.source} in ('schedule', 'manual')`),
  ],
);

/**
 * One problem of one language version (chapter 24, `content_issues`). No foreign key to the
 * content: the row says what the scan saw, and the next scan replaces it.
 */
export const contentIssues = pgTable(
  'content_issues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scanId: uuid('scan_id')
      .notNull()
      .references(() => contentScans.id, { onDelete: 'cascade' }),
    /** E.g. `missing-meta`; the list is in the cms app (`lib/insights.ts`). */
    category: text('category').notNull(),
    /** `page`, `post` or `catalog_item`. */
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    /** The language version; for a missing translation, the language that is missing. */
    locale: text('locale').notNull(),
    /** The content's title when it was scanned. */
    title: text('title').notNull(),
    /** What exactly is wrong, by category: links, images, lengths, missing fields. */
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    /** Order within the scan: the order the scan found them in. */
    position: integer('position').notNull(),
  },
  (t) => [index('content_issues_scan_idx').on(t.scanId, t.category, t.position)],
);

/**
 * Visits of crawlers per UTC day (chapter 24, `crawler_hits_daily`; chapter 14, "AI 爬虫统计"):
 * one row per crawler, path, status code and verification result, without any address.
 * `crawler` is the crawler's token, not a key: the counts outlive an entry an admin deletes.
 * A day keeps a limited number of rows; visits past it add to the rows of the path `*`.
 */
export const crawlerHitsDaily = pgTable(
  'crawler_hits_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    crawler: text('crawler').notNull(),
    path: text('path').notNull(),
    status: integer('status').notNull(),
    verified: boolean('verified').notNull(),
    hits: integer('hits').notNull().default(0),
    lastSeenAt: timestamptz('last_seen_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('crawler_hits_daily_unique').on(t.day, t.crawler, t.path, t.status, t.verified),
  ],
);

/**
 * Recent visits of crawlers one by one, with the address the frontend reported (chapter 24,
 * `crawler_visits`): what an admin looks at to see why a visit counts as unverified. Kept 30
 * days, at most a fixed number per UTC day.
 */
export const crawlerVisits = pgTable(
  'crawler_visits',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamptz('at').notNull(),
    crawler: text('crawler').notNull(),
    path: text('path').notNull(),
    status: integer('status').notNull(),
    /** Normal form; null when the event carried none or something that is no address. */
    ip: text('ip'),
    userAgent: text('user_agent').notNull(),
    verified: boolean('verified').notNull(),
    /** Why: `ip_range`, `reverse_dns`, `not_in_ranges`, `dns_mismatch`, `dns_timeout`, … */
    reason: text('reason').notNull(),
  },
  (t) => [index('crawler_visits_at_idx').on(t.at.desc())],
);

/**
 * Hits of 301 entries per UTC day (chapter 24, `redirect_hits_daily`; chapter 14, the
 * technical health panel): one row per requested path, which was the `from_path` of a 301
 * entry when the hit was reported.
 */
export const redirectHitsDaily = pgTable(
  'redirect_hits_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    path: text('path').notNull(),
    hits: integer('hits').notNull().default(0),
    lastHitAt: timestamptz('last_hit_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('redirect_hits_daily_unique').on(t.day, t.path),
    index('redirect_hits_daily_path_idx').on(t.path),
  ],
);
