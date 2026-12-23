// Tables of the insights module, see docs/spec/README.md chapters 14 ("看板") and 24 and
// docs/adr/0056: the scans of the live content behind the content audit and content readiness
// panels. A scan reads local tables only. Its counts stay for the trend; the problems
// themselves are kept for the latest finished scan only.
import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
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
