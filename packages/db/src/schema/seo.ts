// Tables of the seo module, see docs/spec/README.md chapters 16, 17 and 24 and docs/adr/0023:
// the redirect table (301 and 410 entries) and the 404 log the frontend reports through the
// Event API. Neither references content rows: an entry outlives the content it came from.
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './core.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

/** Status of a redirect entry: a 301 to `to_path`, or 410 Gone (chapter 16). */
export const REDIRECT_STATUSES = [301, 410] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];

/**
 * Who wrote an entry: `auto` — a moved or deleted address (slug, route templates, permanent
 * deletion, the replay of the audit log); `manual` — an editor in the admin; `import` — a CSV
 * import. Only informative: every entry can be edited.
 */
export const REDIRECT_SOURCES = ['auto', 'manual', 'import'] as const;
export type RedirectSource = (typeof REDIRECT_SOURCES)[number];

/**
 * The redirect table (chapter 24, `redirects`; chapter 16). `from_path` is a frontend path in its
 * normal form (lowercase, decoded, no trailing slash); `to_path` a frontend path in the same form
 * or an absolute http(s) URL, null for 410. No entry's target is another entry's `from_path`:
 * chains are collapsed when written (docs/adr/0023).
 */
export const redirects = pgTable(
  'redirects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fromPath: text('from_path').notNull(),
    toPath: text('to_path'),
    status: integer('status').$type<RedirectStatus>().notNull(),
    source: text('source').$type<RedirectSource>().notNull(),
    /** The content whose address it was (auto entries), for the admin's information only. */
    contentType: text('content_type'),
    contentId: uuid('content_id'),
    locale: text('locale'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('redirects_from_path_unique').on(t.fromPath),
    index('redirects_to_path_idx').on(t.toPath),
    index('redirects_updated_idx').on(t.updatedAt.desc()),
    check('redirects_status_check', sql`${t.status} in (301, 410)`),
    check(
      'redirects_target_check',
      sql`(${t.status} = 301 and ${t.toPath} is not null) or (${t.status} = 410 and ${t.toPath} is null)`,
    ),
    check('redirects_source_check', sql`${t.source} in ('auto', 'manual', 'import')`),
  ],
);

/**
 * The 404 log (chapter 24, `not_found_log`; chapter 17, "SEO 数据与事件"): one row per path and
 * UTC day with the number of reports, the first and latest time and the latest referrer and user
 * agent; no visitor IP. The path `*` counts the reports of a day past its limit of distinct
 * paths. Kept `logs.notFoundDays` days.
 */
export const notFoundLog = pgTable(
  'not_found_log',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    path: text('path').notNull(),
    hits: integer('hits').notNull().default(0),
    firstSeenAt: timestamptz('first_seen_at').notNull().defaultNow(),
    lastSeenAt: timestamptz('last_seen_at').notNull().defaultNow(),
    lastReferrer: text('last_referrer'),
    lastUserAgent: text('last_user_agent'),
  },
  (t) => [
    uniqueIndex('not_found_log_day_path_unique').on(t.day, t.path),
    index('not_found_log_path_idx').on(t.path),
  ],
);
