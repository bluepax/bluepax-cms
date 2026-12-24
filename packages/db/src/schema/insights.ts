// Tables of the insights module, see docs/spec/README.md chapters 14 ("看板") and 24 and
// docs/adr/0056, 0057: the scans of the live content behind the content audit and content
// readiness panels — a scan reads local tables only; its counts stay for the trend, the
// problems themselves are kept for the latest finished scan only — and what the frontend
// reports through the Event API: visits of crawlers and hits of 301 entries. From
// docs/adr/0058 on also the state of the data sources a worker reads on a schedule and what
// it brings back from Google Search Console, and from docs/adr/0059 on from GA4; from
// docs/adr/0060 on citation monitoring: its questions, runs, results and monthly cost.
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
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
  (t) => [
    index('crawler_visits_at_idx').on(t.at.desc()),
    // The list of visits filtered by crawler, newest first (docs/adr/0062).
    index('crawler_visits_crawler_at_idx').on(t.crawler, t.at.desc()),
  ],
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

export const DATA_SOURCE_SYNC_STATUSES = ['idle', 'queued', 'running'] as const;
export type DataSourceSyncStatus = (typeof DATA_SOURCE_SYNC_STATUSES)[number];

/**
 * How the sync of one data source is doing (chapter 24, `data_source_syncs`; chapter 19,
 * "数据源同步"): one row per source (`gsc`, later `ga4`, …), written by its worker. A row exists
 * from the moment the source is set up; removing the credentials removes it.
 */
export const dataSourceSyncs = pgTable(
  'data_source_syncs',
  {
    key: text('key').primaryKey(),
    status: text('status').$type<DataSourceSyncStatus>().notNull().default('idle'),
    /** When the source was set up or last changed: lateness counts from here until a success. */
    configuredAt: timestamptz('configured_at').notNull().defaultNow(),
    lastAttemptAt: timestamptz('last_attempt_at'),
    lastSuccessAt: timestamptz('last_success_at'),
    /** The error code of the latest attempt when it failed. */
    error: text('error'),
    /** What the latest success covered; each source keeps its own shape here. */
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    /** Last progress of a waiting or running sync; one without any is treated as interrupted. */
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('data_source_syncs_status_check', sql`${t.status} in ('idle', 'queued', 'running')`),
  ],
);

/**
 * Search Console's totals per day (Google's Pacific-time day), country and device (chapter 24,
 * `gsc_daily`; chapter 14). `country` is an ISO 3166-1 alpha-2 code in capitals, `ZZ` for what
 * Google could not place. `positionSum` is position × impressions, so an average over any
 * selection is a weighted one.
 */
export const gscDaily = pgTable(
  'gsc_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    country: text('country').notNull(),
    /** `desktop`, `mobile` or `tablet`. */
    device: text('device').notNull(),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
    positionSum: doublePrecision('position_sum').notNull(),
  },
  (t) => [uniqueIndex('gsc_daily_unique').on(t.day, t.country, t.device)],
);

/**
 * The queries with the most clicks of a day (`gsc_queries_daily`): once for all countries
 * (`country` empty) and once more for the dashboards' default country when one is set.
 */
export const gscQueriesDaily = pgTable(
  'gsc_queries_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    country: text('country').notNull(),
    query: text('query').notNull(),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
    positionSum: doublePrecision('position_sum').notNull(),
  },
  (t) => [uniqueIndex('gsc_queries_daily_unique').on(t.country, t.day, t.query)],
);

/**
 * The pages with the most clicks of a day (`gsc_pages_daily`), by country like the queries.
 * `locale` is the content language of the page when the sitemap listed its address at the
 * time of the sync: Search Console has no language of its own.
 */
export const gscPagesDaily = pgTable(
  'gsc_pages_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    country: text('country').notNull(),
    page: text('page').notNull(),
    locale: text('locale'),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
    positionSum: doublePrecision('position_sum').notNull(),
  },
  (t) => [uniqueIndex('gsc_pages_daily_unique').on(t.country, t.day, t.page)],
);

/**
 * Queries with their pages over the latest 28 days Google has final data for
 * (`gsc_query_pages`): a snapshot every sync replaces, so the opportunities can name a page.
 */
export const gscQueryPages = pgTable(
  'gsc_query_pages',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    country: text('country').notNull(),
    query: text('query').notNull(),
    page: text('page').notNull(),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
  },
  (t) => [uniqueIndex('gsc_query_pages_unique').on(t.country, t.query, t.page)],
);

/** The sitemaps submitted for the property, as Search Console lists them (`gsc_sitemaps`). */
export const gscSitemaps = pgTable('gsc_sitemaps', {
  path: text('path').primaryKey(),
  /** Google's word: `sitemap`, `rssFeed`, `atomFeed`, `urlList`, `patternSitemap`, `notSitemap`. */
  type: text('type').notNull(),
  isIndex: boolean('is_index').notNull(),
  isPending: boolean('is_pending').notNull(),
  lastSubmittedAt: timestamptz('last_submitted_at'),
  lastDownloadedAt: timestamptz('last_downloaded_at'),
  warnings: integer('warnings').notNull(),
  errors: integer('errors').notNull(),
  /** Addresses it submits, over all content types. */
  submitted: integer('submitted').notNull(),
  fetchedAt: timestamptz('fetched_at').notNull().defaultNow(),
});

/**
 * The index status of the addresses the sitemap lists (`gsc_inspections`): one row per
 * address, there from the first sync that saw it and gone once the sitemap drops it. The
 * fields of the result are Google's enumerations as they came; `inspectedAt` is null until
 * the address had its turn.
 */
export const gscInspections = pgTable(
  'gsc_inspections',
  {
    url: text('url').primaryKey(),
    path: text('path').notNull(),
    locale: text('locale').notNull(),
    /** A home page: inspected every day. */
    home: boolean('home').notNull().default(false),
    /** When the content last changed, for the order of the first round. */
    modifiedAt: timestamptz('modified_at'),
    verdict: text('verdict'),
    coverageState: text('coverage_state'),
    robotsTxtState: text('robots_txt_state'),
    indexingState: text('indexing_state'),
    pageFetchState: text('page_fetch_state'),
    googleCanonical: text('google_canonical'),
    lastCrawlAt: timestamptz('last_crawl_at'),
    inspectedAt: timestamptz('inspected_at'),
    /** The error code of the latest attempt when Google gave no result for this address. */
    error: text('error'),
  },
  (t) => [index('gsc_inspections_inspected_idx').on(t.inspectedAt)],
);

/**
 * GA4's totals per day (the day of the property's reporting time zone) and channel (chapter
 * 24, `ga4_daily`; chapter 14; docs/adr/0059). `channel` is GA4's default channel group as
 * Google names it ("Organic Search", "Direct", …); the row with an empty channel is the whole
 * site, asked for on its own because users do not add up over channels.
 */
export const ga4Daily = pgTable(
  'ga4_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    channel: text('channel').notNull(),
    sessions: integer('sessions').notNull(),
    engagedSessions: integer('engaged_sessions').notNull(),
    users: integer('users').notNull(),
    views: integer('views').notNull(),
    keyEvents: integer('key_events').notNull(),
  },
  (t) => [uniqueIndex('ga4_daily_unique').on(t.day, t.channel)],
);

/**
 * The session sources with the most sessions of a day (`ga4_sources_daily`): what GA4 calls
 * the session source, mostly a host name (`chatgpt.com`, `google`). The AI referral panel
 * sorts them into assistants when it is shown, so a changed list also re-sorts the past.
 */
export const ga4SourcesDaily = pgTable(
  'ga4_sources_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    source: text('source').notNull(),
    sessions: integer('sessions').notNull(),
    engagedSessions: integer('engaged_sessions').notNull(),
    keyEvents: integer('key_events').notNull(),
  },
  (t) => [uniqueIndex('ga4_sources_daily_unique').on(t.day, t.source)],
);

/** The landing pages (paths) with the most sessions of a day (`ga4_landing_pages_daily`). */
export const ga4LandingPagesDaily = pgTable(
  'ga4_landing_pages_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    page: text('page').notNull(),
    sessions: integer('sessions').notNull(),
    engagedSessions: integer('engaged_sessions').notNull(),
    keyEvents: integer('key_events').notNull(),
  },
  (t) => [uniqueIndex('ga4_landing_pages_daily_unique').on(t.day, t.page)],
);

/**
 * The page paths with the most views of a day (`ga4_pages_daily`). `postId` and `locale` name
 * the post whose address the path was when the sync ran (as the sitemap lists it): the
 * popular posts are read from these rows.
 */
export const ga4PagesDaily = pgTable(
  'ga4_pages_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    page: text('page').notNull(),
    postId: uuid('post_id'),
    locale: text('locale'),
    views: integer('views').notNull(),
    users: integer('users').notNull(),
  },
  (t) => [
    uniqueIndex('ga4_pages_daily_unique').on(t.day, t.page),
    index('ga4_pages_daily_post_idx').on(t.postId, t.day),
  ],
);

/** How often each key event happened on a day (`ga4_events_daily`). */
export const ga4EventsDaily = pgTable(
  'ga4_events_daily',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    day: date('day').notNull(),
    event: text('event').notNull(),
    keyEvents: integer('key_events').notNull(),
  },
  (t) => [uniqueIndex('ga4_events_daily_unique').on(t.day, t.event)],
);

/**
 * The question library of citation monitoring (chapter 24, `geo_prompts`; chapter 14;
 * docs/adr/0060): what is asked of every monitoring engine on every run, as it is written.
 * At most 50, kept by anyone who can see the dashboards.
 */
export const geoPrompts = pgTable(
  'geo_prompts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    text: text('text').notNull(),
    /** A paused question stays in the library and is not asked. */
    enabled: boolean('enabled').notNull().default(true),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [index('geo_prompts_created_idx').on(t.createdAt)],
);

/** `schedule`: the frequency came due; `manual`: an admin pressed "monitor now". */
export const GEO_RUN_SOURCES = ['schedule', 'manual'] as const;
export type GeoRunSource = (typeof GEO_RUN_SOURCES)[number];

/**
 * `done`: every question was put to every engine (single questions may have failed);
 * `stopped`: the monthly cost limit ended the run early; `failed`: no question got an answer
 * or the run broke off.
 */
export const GEO_RUN_STATUSES = ['queued', 'running', 'done', 'stopped', 'failed'] as const;
export type GeoRunStatus = (typeof GEO_RUN_STATUSES)[number];

/** One monitoring run (chapter 24, `geo_runs`). Money is in millionths of a US dollar. */
export const geoRuns = pgTable(
  'geo_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status').$type<GeoRunStatus>().notNull().default('queued'),
    source: text('source').$type<GeoRunSource>().notNull(),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    /** Questions × engines the run set out to ask. */
    planned: integer('planned').notNull().default(0),
    answered: integer('answered').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    /** Not asked: the cost limit was reached or the engine had been given up for this run. */
    skipped: integer('skipped').notNull().default(0),
    costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
    /** Why the run did not finish in the ordinary way: `cost_limit`, `no_answers`, `interrupted`, … */
    error: text('error'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    startedAt: timestamptz('started_at'),
    finishedAt: timestamptz('finished_at'),
    /** Last progress; a run that makes none for a while is treated as interrupted. */
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('geo_runs_created_idx').on(t.createdAt.desc()),
    check(
      'geo_runs_status_check',
      sql`${t.status} in ('queued', 'running', 'done', 'stopped', 'failed')`,
    ),
    check('geo_runs_source_check', sql`${t.source} in ('schedule', 'manual')`),
  ],
);

/** A link an engine gave as a source of its answer. */
export interface GeoCitation {
  url: string;
  title: string;
  /** The host name without a leading `www.`, in lower case. */
  host: string;
}

/**
 * What one engine answered to one question in one run (chapter 24, `geo_results`). The
 * verdicts — brand mentioned, site cited, competitors mentioned — are judged when the answer
 * arrives and stay 490 days; the answer's text and its links are cleared after 90. `prompt`
 * is the question as it was asked: a deleted question keeps counting in the trend.
 */
export const geoResults = pgTable(
  'geo_results',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    runId: uuid('run_id')
      .notNull()
      .references(() => geoRuns.id, { onDelete: 'cascade' }),
    promptId: uuid('prompt_id').references(() => geoPrompts.id, { onDelete: 'set null' }),
    prompt: text('prompt').notNull(),
    engine: text('engine').notNull(),
    model: text('model').notNull(),
    /** Null when an answer came back; otherwise why none did. */
    error: text('error'),
    mentioned: boolean('mentioned').notNull().default(false),
    cited: boolean('cited').notNull().default(false),
    competitors: jsonb('competitors').$type<string[]>().notNull().default([]),
    /** Null once the 90 days are over. */
    citations: jsonb('citations').$type<GeoCitation[]>(),
    answer: text('answer'),
    searches: integer('searches').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
    askedAt: timestamptz('asked_at').notNull().defaultNow(),
  },
  (t) => [
    index('geo_results_run_idx').on(t.runId),
    index('geo_results_prompt_idx').on(t.promptId, t.askedAt.desc()),
    index('geo_results_asked_idx').on(t.askedAt),
  ],
);

/**
 * The estimated cost of citation monitoring per UTC month (`geo_spend`; docs/adr/0060), in
 * millionths of a US dollar: what was spent, and what the questions being asked right now
 * have reserved. A reservation is one conditional update, so questions asked side by side
 * cannot pass the monthly limit together.
 */
export const geoSpend = pgTable(
  'geo_spend',
  {
    /** `YYYY-MM`. */
    month: text('month').primaryKey(),
    spentMicros: bigint('spent_micros', { mode: 'number' }).notNull().default(0),
    reservedMicros: bigint('reserved_micros', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [check('geo_spend_not_negative', sql`${t.spentMicros} >= 0 and ${t.reservedMicros} >= 0`)],
);
