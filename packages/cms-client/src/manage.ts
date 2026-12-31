// `@bluepax/cms-client/manage`: the Management API v1 (docs/spec/README.md chapter 19,
// "Management API" and "健康检查"; docs/adr/0025). Its contract, the Zod schemas of the responses
// from which the CMS generates the Management OpenAPI document and against which its tests parse
// real responses, and a small client for operations and internal systems. Apart from the root
// entry, so frontends never load it. Server-side only, like the Delivery client: a Management
// Token must never reach a browser.
//
// The schemas are registered in `managementRegistry`, not in Zod's global registry, so the
// Delivery document (generated from the global registry) does not list them. The origin check
// (`/storage/check`, docs/adr/0031) joined in M3.
import { z } from 'zod';
import { apiRoot, isBrowser } from './api-root.ts';
import { DEFAULT_TIMEOUT, type FetchLike, type RequestOptions } from './client.ts';
import { CmsError, errorFromResponse } from './errors.ts';

/** Path prefix of the Management API on the CMS. */
export const MANAGEMENT_API_PREFIX = '/api/manage/v1';
/** Requests per Management Token and minute (chapter 25). */
export const MANAGEMENT_RATE_LIMIT = 120;
/**
 * The admin search (`GET /search`) reads every language version, so it has limits of its own
 * (chapter 25; docs/adr/0049): searches per token and minute, on top of the requests above…
 */
export const MANAGEMENT_SEARCH_RATE_LIMIT = 30;
/** …and searches running at once in one CMS process; more answer 429 with Retry-After. */
export const MANAGEMENT_SEARCH_CONCURRENCY = 2;

/**
 * The Management API v1 operations the client calls, keyed by their OpenAPI `operationId`. The
 * CMS's tests compare this table with its own operations table.
 */
export const MANAGEMENT_ENDPOINTS = {
  getSystemStatus: { method: 'GET', path: '/system/status', query: [], scope: 'system:read' },
  startStorageCheck: { method: 'POST', path: '/storage/check', query: [], scope: 'storage:check' },
  getStorageCheck: {
    method: 'GET',
    path: '/storage/checks/{id}',
    query: [],
    scope: 'storage:check',
  },
  listPages: {
    method: 'GET',
    path: '/pages',
    query: ['locale', 'status', 'q', 'page', 'pageSize'],
    scope: 'content:read',
  },
  getPage: { method: 'GET', path: '/pages/{id}', query: [], scope: 'content:read' },
  listPosts: {
    method: 'GET',
    path: '/posts',
    query: ['locale', 'status', 'q', 'page', 'pageSize'],
    scope: 'content:read',
  },
  getPost: { method: 'GET', path: '/posts/{id}', query: [], scope: 'content:read' },
  listCatalogItems: {
    method: 'GET',
    path: '/catalog/items',
    query: ['locale', 'status', 'type', 'q', 'page', 'pageSize'],
    scope: 'content:read',
  },
  getCatalogItem: { method: 'GET', path: '/catalog/items/{id}', query: [], scope: 'content:read' },
  searchContent: {
    method: 'GET',
    path: '/search',
    query: ['q', 'locale', 'type', 'page', 'pageSize'],
    scope: 'content:read',
  },
  listInquiries: {
    method: 'GET',
    path: '/inquiries',
    query: ['status', 'businessType', 'assignee', 'from', 'to', 'q', 'page', 'pageSize'],
    scope: 'content:read',
  },
  getInquiry: { method: 'GET', path: '/inquiries/{id}', query: [], scope: 'content:read' },
} as const satisfies Record<
  string,
  { method: 'GET' | 'POST'; path: string; query: readonly string[]; scope: string }
>;

export type ManagementOperationId = keyof typeof MANAGEMENT_ENDPOINTS;

/** The schemas of the Management API, with their component ids. */
export const managementRegistry = z.registry<{ id: string }>();

const isoDate = z.iso.datetime({ offset: true }).describe('ISO 8601, UTC');

export const managementErrorSchema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .register(managementRegistry, { id: 'Error' });

/** States of a check and of the whole system, from best to worst. */
export const CHECK_STATUSES = ['ok', 'warn', 'fail'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

const checkStatus = z
  .enum(CHECK_STATUSES)
  .describe('`ok`, `warn` (look at it soon) or `fail` (act now)');
/** Checks that have nothing to explain yet. */
const noReasons = z.array(z.string()).max(0);
const reasons = <const T extends readonly [string, ...string[]]>(codes: T) =>
  z.array(z.enum(codes)).describe('Why the check is not `ok`; empty when it is');

export const WORKER_REASONS = ['no_worker', 'heartbeat_late'] as const;
export const QUEUES_REASONS = ['jobs_waiting', 'failed_jobs', 'failed_schedules'] as const;
export const BACKUPS_REASONS = [
  'not_configured',
  'disabled',
  'never_succeeded',
  'backup_late',
  'last_failed',
] as const;
export const DISK_REASONS = ['low_space', 'unavailable'] as const;
export const WEBHOOKS_REASONS = ['failed_deliveries', 'failed_inquiry_deliveries'] as const;
export const MAIL_REASONS = ['failed_mails'] as const;
export const STORAGE_SYNC_REASONS = [
  'not_enabled',
  'backfilling',
  'paused',
  'sync_failed',
  'sync_stalled',
  'verify_unrecoverable',
] as const;
export const OFFSITE_REASONS = [
  'not_enabled',
  'backups_disabled',
  'untested',
  'never_succeeded',
  'offsite_late',
  'last_failed',
] as const;
export const ORIGIN_CHECK_REASONS = [
  'never_checked',
  'outdated',
  'check_failed',
  'mismatch',
  'unreachable',
  'stale',
] as const;

export const databaseCheckSchema = z
  .object({
    status: checkStatus,
    reasons: noReasons,
    latencyMs: z.number().nonnegative().describe('Time of `select 1`, in milliseconds'),
  })
  .register(managementRegistry, { id: 'DatabaseCheck' });

export const workerProcessSchema = z
  .object({
    name: z.string().nullable().describe('The roles of the process, e.g. `web,worker`'),
    host: z.string(),
    pid: z.int(),
    queues: z.array(z.string()).describe('The queues it takes jobs from'),
    startedAt: isoDate,
    heartbeatAt: isoDate,
  })
  .register(managementRegistry, { id: 'WorkerProcess' });

export const workerCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(WORKER_REASONS),
    workers: z
      .array(workerProcessSchema)
      .describe('Worker processes that have not stopped, newest heartbeat first'),
    lastHeartbeatAt: isoDate.nullable(),
  })
  .register(managementRegistry, { id: 'WorkerCheck' });

export const queueStateSchema = z
  .object({
    name: z
      .string()
      .describe('The queue, e.g. `backup`, `cleanup`, `mail`, `offsite`, `publish` or `webhook`'),
    due: z.int().describe('Jobs whose start time has passed but that no worker has taken yet'),
    oldestDueAt: isoDate.nullable().describe('The earliest start time among them'),
    failed: z.int().describe('Jobs that failed for good in the last 24 hours'),
    served: z
      .boolean()
      .describe(
        'Whether a running worker takes jobs from this queue. While some worker runs, jobs waiting in a queue none of them takes (`backup` and `offsite` in processes without a backups folder) do not count toward `jobs_waiting`',
      ),
  })
  .register(managementRegistry, { id: 'QueueState' });

export const queuesCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(QUEUES_REASONS),
    queues: z.array(queueStateSchema),
    failedSchedules: z.int().describe('Scheduled publications that failed in the last 24 hours'),
  })
  .register(managementRegistry, { id: 'QueuesCheck' });

export const backupsCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(BACKUPS_REASONS).describe(
      'Why the check is not `ok`; `disabled` when an admin switched the daily backup off (its age is not judged then), `never_succeeded` before the first daily backup',
    ),
    lastSuccess: z
      .object({ finishedAt: isoDate, file: z.string().nullable(), bytes: z.int().nullable() })
      .nullable()
      .describe('The latest daily backup that succeeded'),
    lastFailure: z
      .object({ finishedAt: isoDate, error: z.string().nullable() })
      .nullable()
      .describe('The latest daily backup that failed'),
  })
  .register(managementRegistry, { id: 'BackupsCheck' });

export const offsiteCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(OFFSITE_REASONS).describe(
      'Why the check is not `ok`; also `not_enabled`, `backups_disabled` (the daily backup is switched off) and `never_succeeded` (no daily backup in R2 yet, counted from enabling)',
    ),
    enabled: z.boolean().describe('Daily backups are copied to the off-site R2 bucket'),
    bucket: z.string().nullable().describe('The off-site bucket, when one is set up'),
    newest: z
      .object({ file: z.string(), takenAt: isoDate })
      .nullable()
      .describe('The newest daily backup in the bucket, as the latest successful sync left it'),
    lastSuccess: z
      .object({ finishedAt: isoDate, uploaded: z.int() })
      .nullable()
      .describe('The latest sync that succeeded and how many backups it copied'),
    lastFailure: z
      .object({ finishedAt: isoDate, error: z.string().nullable() })
      .nullable()
      .describe('The latest sync that failed'),
  })
  .register(managementRegistry, { id: 'OffsiteCheck' });

export const diskVolumeSchema = z
  .object({
    uses: z
      .array(z.enum(['uploads', 'backups']))
      .describe('What this CMS keeps on the volume: uploaded media, backups'),
    freeBytes: z.int().describe('Space available to the CMS'),
    totalBytes: z.int(),
  })
  .register(managementRegistry, { id: 'DiskVolume' });

export const diskCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(DISK_REASONS),
    volumes: z.array(diskVolumeSchema),
  })
  .register(managementRegistry, { id: 'DiskCheck' });

export const webhooksCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(WEBHOOKS_REASONS),
    configured: z.boolean().describe('A webhook URL and secret are set'),
    last24h: z
      .object({ delivered: z.int(), failed: z.int(), pending: z.int() })
      .describe('Deliveries created in the last 24 hours, by state'),
    inquiries: z
      .object({
        addresses: z.int().describe('Enabled push addresses'),
        last24h: z
          .object({ delivered: z.int(), failed: z.int(), pending: z.int() })
          .describe('Pushes of inquiries created in the last 24 hours, by state; tests left out'),
      })
      .nullable()
      .describe(
        'Pushes of inquiries to their own addresses; null while the inquiries module is off',
      ),
  })
  .register(managementRegistry, { id: 'WebhooksCheck' });

export const mailCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(MAIL_REASONS),
    configured: z.boolean().describe('The SMTP settings are saved; without them no mail is sent'),
    last24h: z
      .object({ sent: z.int(), failed: z.int(), pending: z.int() })
      .describe('Mails written in the last 24 hours, by state; test mails do not count'),
  })
  .register(managementRegistry, { id: 'MailCheck' });

export const storageSyncCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(STORAGE_SYNC_REASONS).describe(
      'Why the check is not `ok`; also `not_enabled` (local only) and `backfilling` (older files are still being copied) while it is',
    ),
    mode: z.enum(['local', 'mirror']).describe('`local`, or `mirror` (local + Cloudflare R2)'),
    paused: z
      .boolean()
      .describe('Mirroring is on, but the current R2 settings have not passed a connection test'),
    pending: z.int().describe('Uploads, header rewrites and deletions on R2 still to do'),
    failed: z
      .int()
      .describe('Objects whose upload or deletion failed after every retry; tried again daily'),
    oldestPendingAt: isoDate.nullable(),
    lastSyncedAt: isoDate.nullable().describe('The latest upload to R2 that succeeded'),
    backfill: z
      .object({
        total: z.int().describe('Local objects that existed when mirroring was enabled'),
        synced: z.int().describe('Of those, the ones on R2'),
        completedAt: isoDate.nullable(),
      })
      .nullable()
      .describe('Copying of the files that existed when mirroring was enabled; null while off'),
    origin: z
      .enum(['local', 'r2'])
      .describe('Where media URLs point: the CMS, or R2 for the files synced there'),
    verification: z
      .object({
        at: isoDate.describe('When it finished'),
        status: z.enum(['done', 'failed']),
        unrecoverable: z
          .int()
          .nullable()
          .describe('Files bad both locally and on R2; null when the run failed'),
        orphans: z
          .int()
          .nullable()
          .describe('Objects on R2 the library does not know; null when the run failed'),
      })
      .nullable()
      .describe('The latest full verification of local storage against R2 that finished'),
  })
  .register(managementRegistry, { id: 'StorageSyncCheck' });

const storageEnd = z
  .enum(['local', 'r2'])
  .describe('`local` (the CMS, `/uploads`) or `r2` (the public domain of Cloudflare R2)');

export const storageCheckCountsSchema = z
  .object({
    addresses: z.int().describe('Distinct media addresses found, the skipped ones included'),
    local: z.int().describe('Addresses on the CMS'),
    proxied: z
      .int()
      .describe('Addresses on another domain whose answer carried `X-BluePax-Origin: local`'),
    r2: z.int().describe("Addresses on R2's public domain"),
    other: z.int().describe('Addresses on other domains, the proxied ones included'),
    mismatch: z.int().describe('Files on the other end than the APIs give now'),
    unreachable: z.int().describe('`HEAD` failed or answered other than 2xx (redirects too)'),
    stale: z.int().describe('Local or R2 addresses of files the library no longer has'),
    skipped: z.int().describe('Not checked: over 500 addresses, or the run ran out of time'),
  })
  .register(managementRegistry, { id: 'StorageCheckCounts' });

export const storageCheckPageSchema = z
  .object({
    url: z.string(),
    finalUrl: z.string().nullable().describe('Where the redirects ended; null when not fetched'),
    status: z.int().nullable(),
    error: z
      .string()
      .nullable()
      .describe(
        'Why the page could not be read: `timeout`, `dns_failed`, `address_not_allowed`, `http_<status>`, `not_html`, `redirect_foreign`, `too_many_redirects`…',
      ),
    truncated: z.boolean().describe('Only the first 2 MB were read'),
    addresses: z.int().describe('Media addresses found on the page'),
  })
  .register(managementRegistry, { id: 'StorageCheckPage' });

export const storageCheckAddressSchema = z
  .object({
    url: z.string(),
    source: z.enum(['local', 'r2', 'other']),
    proxied: z.boolean().describe('Another domain whose answer carried `X-BluePax-Origin: local`'),
    key: z.string().nullable().describe('The object key of a local or R2 address'),
    mediaId: z.string().nullable().describe('Null when the library does not know the key'),
    expected: storageEnd
      .nullable()
      .describe('Where the APIs point this file now; null for other domains and unknown keys'),
    problems: z.array(z.enum(['mismatch', 'unreachable', 'stale'])),
    method: z
      .enum(['HEAD', 'GET'])
      .nullable()
      .describe('`GET` when the server refused `HEAD`; null when not checked'),
    status: z.int().nullable(),
    error: z.string().nullable().describe('A network error, or `skipped`'),
    headers: z
      .record(z.string(), z.string())
      .describe(
        'Recorded response headers (lower case): content-type, content-length, cache-control, x-robots-tag, x-bluepax-origin, location, cf-cache-status, age, server',
      ),
    pages: z.array(z.int()).describe('Indexes into `pages`'),
  })
  .register(managementRegistry, { id: 'StorageCheckAddress' });

export const storageCheckRequestSchema = z
  .object({
    urls: z
      .array(z.string())
      .optional()
      .describe(
        'Pages to check, at most 20: absolute addresses or paths (from the frontend base URL) on the origin of the frontend base URL; without it, the default pages',
      ),
  })
  .register(managementRegistry, { id: 'StorageCheckRequest' });

export const storageCheckSchema = z
  .object({
    id: z.uuid(),
    status: z
      .enum(['queued', 'running', 'done', 'failed'])
      .describe('`done` also when addresses have problems; `failed` when no page could be read'),
    source: z.enum(['admin', 'api']).describe('Started on the storage page or with a token'),
    urls: z.array(z.string()).nullable().describe('The pages asked for; null for the defaults'),
    phase: z.enum(['pages', 'addresses']).nullable().describe('While running'),
    total: z.int().nullable().describe('Addresses to check, once the pages are read'),
    checked: z.int(),
    error: z
      .string()
      .nullable()
      .describe('Why it failed: `no_pages`, `timeout`, `interrupted` or `error`'),
    createdAt: isoDate,
    startedAt: isoDate.nullable(),
    finishedAt: isoDate.nullable(),
    basis: z
      .object({
        origin: storageEnd.describe('The media origin when the run started'),
        localBaseUrl: z.string(),
        r2BaseUrl: z.string().nullable(),
        allowPrivate: z.boolean().describe('Loopback and private network addresses were allowed'),
      })
      .nullable()
      .describe('What the addresses were judged by; null until the run starts'),
    counts: storageCheckCountsSchema.nullable(),
    pages: z.array(storageCheckPageSchema).nullable(),
    addresses: z
      .array(storageCheckAddressSchema)
      .nullable()
      .describe('Every address found (at most 500), problems or not'),
  })
  .register(managementRegistry, { id: 'StorageCheck' });

export const originCheckCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(ORIGIN_CHECK_REASONS).describe(
      'Why the check is not `ok`; also `never_checked`, and `outdated` when the media origin changed since the latest check',
    ),
    running: z.boolean().describe('A check is queued or running'),
    latest: z
      .object({
        id: z.uuid(),
        at: isoDate.describe('When it finished'),
        status: z.enum(['done', 'failed']),
        origin: storageEnd.nullable().describe('The media origin it judged by'),
        pages: z.int(),
        pagesFailed: z.int(),
        error: z.string().nullable(),
        counts: storageCheckCountsSchema.nullable(),
      })
      .nullable()
      .describe('The latest origin check of the frontend that finished'),
  })
  .register(managementRegistry, { id: 'OriginCheckCheck' });

export const DATA_SOURCE_REASONS = ['sync_failed', 'sync_late'] as const;
export const DATA_SOURCES_REASONS = ['not_configured', ...DATA_SOURCE_REASONS] as const;

export const dataSourceStatusSchema = z
  .object({
    key: z.string().describe('The data source, e.g. `gsc` or `ga4`'),
    status: z.enum(['ok', 'warn']),
    reasons: z
      .array(z.enum(DATA_SOURCE_REASONS))
      .describe(
        'sync_failed: the latest sync failed; sync_late: no successful sync for longer than the source allows',
      ),
    lastSuccessAt: isoDate.nullable().describe('When the latest successful sync finished'),
    lastAttemptAt: isoDate.nullable().describe('When the latest attempt ended'),
    error: z.string().nullable().describe('Error code of the latest attempt when it failed'),
  })
  .register(managementRegistry, { id: 'DataSourceStatus' });

export const dataSourcesCheckSchema = z
  .object({
    status: checkStatus.describe('`ok` or `warn`: the dashboards keep showing what they have'),
    reasons: z
      .array(z.enum(DATA_SOURCES_REASONS))
      .describe(
        'not_configured (with `ok`): no data source is set up; otherwise the reasons of its sources',
      ),
    sources: z.array(dataSourceStatusSchema).describe('The configured data sources'),
  })
  .register(managementRegistry, { id: 'DataSourcesCheck' });

/** Why the AI providers check warns (docs/adr/0074). */
export const AI_PROVIDERS_REASONS = [
  'not_configured',
  'default_untested',
  'default_refused',
  'cost_limit',
] as const;

export const aiProvidersCheckSchema = z
  .object({
    status: checkStatus.describe('`ok` or `warn`: nothing else depends on the AI providers'),
    reasons: z
      .array(z.enum(AI_PROVIDERS_REASONS))
      .describe(
        'not_configured (with `ok`): no provider is set up; default_untested: the default ' +
          'provider of writing or translation has not passed its connection test; ' +
          'default_refused: the latest call to a default provider was refused for its key, ' +
          'credit or permission; cost_limit: the estimated cost of this month has reached the limit',
      ),
    providers: z.int().describe('How many providers are set up'),
    defaults: z
      .object({ writing: z.boolean(), translation: z.boolean() })
      .describe('Whether a default provider and model is chosen for each task'),
    spentUsd: z.number().describe('Estimated cost of this UTC month in US dollars'),
    limitUsd: z.number().nullable().describe('The monthly limit in US dollars; null: none'),
  })
  .register(managementRegistry, { id: 'AiProvidersCheck' });

export const modulesCheckSchema = z
  .object({
    status: checkStatus,
    reasons: noReasons,
    enabled: z.array(z.string()).describe('IDs of the enabled modules'),
  })
  .register(managementRegistry, { id: 'ModulesCheck' });

export const clientAddressCheckSchema = z
  .object({
    status: checkStatus.describe('Always `ok`: the check only informs'),
    reasons: z
      .array(z.enum(['private_address']))
      .describe(
        'private_address: the address seen for this request is a private one, so a gateway in front is probably not reporting the visitor',
      ),
    viaCloudflare: z
      .boolean()
      .nullable()
      .describe('Whether the request that asked came through Cloudflare'),
    address: z.string().nullable().describe('The address seen for the request that asked'),
    ranges: z
      .object({
        source: z
          .enum(['official', 'builtin'])
          .describe('Read from Cloudflare, or the list shipped with this version'),
        updatedAt: isoDate.nullable().describe('When they were read from Cloudflare'),
        count: z.int(),
      })
      .describe("Cloudflare's address ranges in use"),
  })
  .register(managementRegistry, { id: 'ClientAddressCheck' });

export const systemStatusSchema = z
  .object({
    status: checkStatus.describe('The worst status of the checks'),
    checkedAt: isoDate,
    version: z.string(),
    build: z.int(),
    commit: z.string(),
    checks: z.object({
      database: databaseCheckSchema,
      worker: workerCheckSchema,
      queues: queuesCheckSchema,
      backups: backupsCheckSchema,
      offsite: offsiteCheckSchema,
      disk: diskCheckSchema,
      webhooks: webhooksCheckSchema,
      mail: mailCheckSchema,
      storageSync: storageSyncCheckSchema,
      originCheck: originCheckCheckSchema,
      dataSources: dataSourcesCheckSchema
        .optional()
        .describe('Data sources of the insights dashboards; left out while that module is off'),
      aiProviders: aiProvidersCheckSchema
        .optional()
        .describe('Providers of AI writing and translation; left out while the ai module is off'),
      modules: modulesCheckSchema,
      clientAddress: clientAddressCheckSchema,
    }),
  })
  .register(managementRegistry, { id: 'SystemStatus' });

// ---------------------------------------------------------------------------------------------
// Content and inquiries (scope `content:read`, docs/adr/0049): read only. Pages, posts and catalog
// items in every state with their working copies and scheduled publications, the admin search,
// and inquiries with their notes and the visitor's address and browser.

/** Language versions: draft, in review, published, taken offline. */
export const CONTENT_STATUSES = ['draft', 'in_review', 'published', 'unpublished'] as const;
export type ManagedContentStatus = (typeof CONTENT_STATUSES)[number];
/** List filters by state: a status, `scheduled` (with a scheduled publication) or `missing`. */
export const CONTENT_STATUS_FILTERS = [...CONTENT_STATUSES, 'scheduled', 'missing'] as const;
export const INQUIRY_STATUSES = ['new', 'in_progress', 'done', 'spam'] as const;
export type ManagedInquiryStatus = (typeof INQUIRY_STATUSES)[number];
/** Kinds of content the admin search looks through (`catalog_item` only with the catalog). */
export const SEARCH_TYPES = ['page', 'post', 'catalog_item'] as const;
export type ManagedSearchType = (typeof SEARCH_TYPES)[number];

const contentStatus = z.enum(CONTENT_STATUSES);
const copyStatus = z
  .enum(['draft', 'in_review'])
  .nullable()
  .describe('State of the unpublished changes (working copy); null without');
const uuid = z.uuid();

export const scheduleMarkSchema = z
  .object({
    publishAt: isoDate,
    status: z.enum(['scheduled', 'failed']),
    overdue: z.boolean().describe('Still waiting well after its time'),
  })
  .register(managementRegistry, { id: 'ScheduleMark' });

export const scheduleSchema = z
  .object({
    publishAt: isoDate,
    status: z.enum(['scheduled', 'failed']),
    overdue: z.boolean().describe('Still waiting well after its time: is a worker running?'),
    error: z.string().nullable().describe('Why it was refused, when `failed`'),
    failedAt: isoDate.nullable(),
  })
  .register(managementRegistry, { id: 'Schedule' });

export const languageStateSchema = z
  .object({
    locale: z.string(),
    status: contentStatus,
    workingCopy: copyStatus,
    schedule: scheduleMarkSchema.nullable(),
  })
  .register(managementRegistry, { id: 'LanguageState' });

export const seoFieldsSchema = z
  .object({
    metaTitle: z.string(),
    metaDescription: z.string(),
    canonical: z.string().describe('Empty: the address the route templates give'),
    robots: z.object({ index: z.boolean(), follow: z.boolean() }),
    ogTitle: z.string(),
    ogDescription: z.string(),
    ogImage: uuid.nullable().describe('Media ID'),
    keywords: z.array(z.string()),
    summary: z.string(),
  })
  .register(managementRegistry, { id: 'SeoFields' });

export const storedBlockSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    data: z
      .record(z.string(), z.unknown())
      .describe('As stored: media and content are named by their IDs'),
  })
  .register(managementRegistry, { id: 'StoredBlock' });

export const richTextJsonSchema = z
  .looseObject({ type: z.literal('doc'), content: z.array(z.unknown()).optional() })
  .describe('Rich text as stored (Tiptap / ProseMirror JSON)')
  .register(managementRegistry, { id: 'RichTextJson' });

const pagination = {
  page: z.int().min(1),
  pageSize: z.int().min(1).max(100),
  total: z.int().min(0),
};

const listItemBase = {
  id: uuid,
  locale: z.string().nullable().describe('The language listed; null with `status=missing`'),
  slug: z.string().nullable(),
  status: contentStatus.nullable(),
  workingCopy: copyStatus,
  schedule: scheduleMarkSchema.nullable(),
  publishedAt: isoDate.nullable(),
  updatedAt: isoDate,
  languages: z.array(languageStateSchema).describe('Every language version'),
};

const workingCopyBase = {
  status: z.enum(['draft', 'in_review']),
  createdAt: isoDate,
  updatedAt: isoDate,
};

// Pages

export const managedPageContentSchema = z
  .object({
    title: z.string(),
    slug: z.string(),
    seo: seoFieldsSchema,
    blocks: z.array(storedBlockSchema),
  })
  .register(managementRegistry, { id: 'ManagedPageContent' });

export const managedPageListSchema = z
  .object({
    items: z.array(z.object({ ...listItemBase, isHome: z.boolean(), title: z.string() })),
    ...pagination,
  })
  .register(managementRegistry, { id: 'ManagedPageList' });

export const managedPageSchema = z
  .object({
    id: uuid,
    isHome: z.boolean(),
    createdAt: isoDate,
    updatedAt: isoDate,
    translations: z.array(
      z.object({
        locale: z.string(),
        status: contentStatus,
        source: z.enum(['manual', 'ai']),
        aiReviewedAt: isoDate
          .nullable()
          .describe('When an AI text was confirmed as reviewed; an AI text without is a draft'),
        publishedAt: isoDate.nullable(),
        unpublishedAt: isoDate.nullable(),
        updatedAt: isoDate.describe('When the language version itself last changed'),
        content: managedPageContentSchema.describe(
          'The language version itself: the live one when published',
        ),
        workingCopy: z
          .object({ ...workingCopyBase, content: managedPageContentSchema })
          .nullable()
          .describe('Unpublished changes of a published language; null without'),
        schedule: scheduleSchema.nullable(),
      }),
    ),
  })
  .register(managementRegistry, { id: 'ManagedPage' });

// Posts

export const managedPostContentSchema = z
  .object({
    title: z.string(),
    slug: z.string(),
    excerpt: z.string(),
    body: richTextJsonSchema,
    keyTakeaways: z.array(z.string()),
    seo: seoFieldsSchema,
  })
  .register(managementRegistry, { id: 'ManagedPostContent' });

export const managedPostSharedSchema = z
  .object({
    cover: uuid.nullable().describe('Media ID'),
    categoryIds: z.array(uuid).describe('In order; the first is the main category'),
    tagIds: z.array(uuid),
    authorIds: z.array(uuid),
    catalogItemIds: z.array(uuid).describe('Related catalog items, in order'),
  })
  .register(managementRegistry, { id: 'ManagedPostShared' });

export const managedPostListSchema = z
  .object({
    items: z.array(z.object({ ...listItemBase, title: z.string(), categoryIds: z.array(uuid) })),
    ...pagination,
  })
  .register(managementRegistry, { id: 'ManagedPostList' });

export const managedPostSchema = z
  .object({
    id: uuid,
    createdAt: isoDate,
    updatedAt: isoDate,
    shared: managedPostSharedSchema.describe('The live fields shared by every language'),
    sharedWorkingCopy: z
      .object({ ...workingCopyBase, content: managedPostSharedSchema })
      .nullable()
      .describe('Unpublished changes of the shared fields; null without'),
    translations: z.array(
      z.object({
        locale: z.string(),
        status: contentStatus,
        source: z.enum(['manual', 'ai']),
        aiReviewedAt: isoDate
          .nullable()
          .describe('When an AI text was confirmed as reviewed; an AI text without is a draft'),
        publishedAt: isoDate.nullable(),
        modifiedAt: isoDate.nullable(),
        unpublishedAt: isoDate.nullable(),
        updatedAt: isoDate,
        content: managedPostContentSchema,
        workingCopy: z
          .object({
            ...workingCopyBase,
            publishedAt: isoDate
              .nullable()
              .describe('A publication date that applies when it is published'),
            content: managedPostContentSchema,
          })
          .nullable(),
        schedule: scheduleSchema.nullable(),
      }),
    ),
  })
  .register(managementRegistry, { id: 'ManagedPost' });

// Catalog items

export const managedItemContentSchema = z
  .object({
    name: z.string(),
    slug: z.string(),
    description: richTextJsonSchema,
    applications: z.array(z.string()),
    seo: seoFieldsSchema,
  })
  .register(managementRegistry, { id: 'ManagedCatalogItemContent' });

export const managedItemSharedSchema = z
  .object({
    categoryId: uuid,
    model: z.string(),
    brandId: uuid.nullable(),
    gallery: z.array(uuid).describe('Media IDs in order; the first is the main image'),
    downloads: z.array(
      z.object({ mediaId: uuid, title: z.record(z.string(), z.string()).describe('By language') }),
    ),
    relatedIds: z.array(uuid),
    sortOrder: z.number(),
    defaultBusinessType: z.string().nullable(),
    specs: z
      .record(
        z.string(),
        z.union([
          z.object({ num: z.number() }),
          z.object({ options: z.array(z.string()).describe('Option IDs') }),
          z.object({ text: z.record(z.string(), z.string()).describe('By language') }),
        ]),
      )
      .describe('Values by spec ID, also of specs that no longer apply to the category'),
  })
  .register(managementRegistry, { id: 'ManagedCatalogItemShared' });

export const managedItemListSchema = z
  .object({
    items: z.array(
      z.object({
        ...listItemBase,
        name: z.string(),
        model: z.string(),
        categoryId: uuid,
        catalogTypeId: uuid,
        sortOrder: z.number(),
      }),
    ),
    ...pagination,
  })
  .register(managementRegistry, { id: 'ManagedCatalogItemList' });

export const managedItemSchema = z
  .object({
    id: uuid,
    catalogTypeId: uuid.describe('Catalog type of the live category'),
    createdAt: isoDate,
    updatedAt: isoDate,
    shared: managedItemSharedSchema,
    sharedWorkingCopy: z
      .object({ ...workingCopyBase, content: managedItemSharedSchema })
      .nullable(),
    translations: z.array(
      z.object({
        locale: z.string(),
        status: contentStatus,
        source: z.enum(['manual', 'ai']),
        aiReviewedAt: isoDate
          .nullable()
          .describe('When an AI text was confirmed as reviewed; an AI text without is a draft'),
        publishedAt: isoDate.nullable(),
        modifiedAt: isoDate.nullable(),
        unpublishedAt: isoDate.nullable(),
        updatedAt: isoDate,
        content: managedItemContentSchema,
        workingCopy: z.object({ ...workingCopyBase, content: managedItemContentSchema }).nullable(),
        schedule: scheduleSchema.nullable(),
      }),
    ),
  })
  .register(managementRegistry, { id: 'ManagedCatalogItem' });

// Search

export const managedSearchSchema = z
  .object({
    items: z.array(
      z.object({
        type: z.enum(SEARCH_TYPES),
        id: uuid,
        locale: z.string(),
        title: z.string().describe('Title, or the name of a catalog item'),
        slug: z.string(),
        status: contentStatus,
        workingCopy: copyStatus,
        updatedAt: isoDate,
      }),
    ),
    ...pagination,
  })
  .register(managementRegistry, { id: 'ManagedSearch' });

// Inquiries

const person = z.object({ id: uuid, name: z.string() }).describe('An account of the admin');

export const managedInquiryListSchema = z
  .object({
    items: z.array(
      z.object({
        id: uuid,
        status: z.enum(INQUIRY_STATUSES),
        name: z.string(),
        company: z.string(),
        email: z.string(),
        phone: z.string(),
        excerpt: z.string().describe('The first 160 characters of the message'),
        locale: z.string(),
        businessType: z.string(),
        assignee: person.nullable(),
        unverified: z.boolean().describe('Taken while Turnstile could not verify the visitor'),
        createdAt: isoDate,
      }),
    ),
    ...pagination,
  })
  .register(managementRegistry, { id: 'ManagedInquiryList' });

export const managedInquirySchema = z
  .object({
    id: uuid,
    status: z.enum(INQUIRY_STATUSES),
    locale: z.string().describe('Content language of the form'),
    name: z.string(),
    message: z.string(),
    email: z.string(),
    phone: z.string(),
    company: z.string(),
    country: z.string().describe('ISO 3166-1 alpha-2; empty when not given'),
    city: z.string(),
    businessType: z.string(),
    fields: z
      .record(z.string(), z.unknown())
      .describe('Custom fields by key, as `/site` describes them'),
    catalogItem: z
      .object({ id: uuid.nullable(), name: z.string(), model: z.string(), type: z.string() })
      .nullable()
      .describe('The catalog item asked about, as it was then'),
    office: z.object({ id: uuid.nullable(), name: z.string() }).nullable(),
    legalEntity: z.object({ name: z.string() }).nullable().describe('As it was called then'),
    sourceUrl: z.string(),
    attribution: z.object({
      utmSource: z.string(),
      utmMedium: z.string(),
      utmCampaign: z.string(),
      utmTerm: z.string(),
      utmContent: z.string(),
      clickIds: z.record(z.string(), z.string()),
      landingUrl: z.string(),
      referrerDomain: z.string(),
    }),
    visitor: z
      .object({ ip: z.string(), userAgent: z.string() })
      .nullable()
      .describe(
        "Personal data: the visitor's address and browser. Given with content:read today; null " +
          'is kept free for a token that may read inquiries but not their visitors',
      ),
    turnstile: z.enum(['off', 'passed', 'unverified']),
    honeypotAt: isoDate.nullable().describe('When the honeypot stopped it'),
    releasedAt: isoDate.nullable().describe('When it was first taken out of the spam'),
    assignee: person.nullable(),
    notes: z.array(
      z.object({
        id: uuid,
        body: z.string(),
        author: z.string().nullable().describe('Display name; null when the account is gone'),
        createdAt: isoDate,
      }),
    ),
    createdAt: isoDate,
    updatedAt: isoDate,
  })
  .register(managementRegistry, { id: 'ManagedInquiry' });

export type ManagementErrorBody = z.infer<typeof managementErrorSchema>;
export type DatabaseCheck = z.infer<typeof databaseCheckSchema>;
export type WorkerProcess = z.infer<typeof workerProcessSchema>;
export type WorkerCheck = z.infer<typeof workerCheckSchema>;
export type QueueState = z.infer<typeof queueStateSchema>;
export type QueuesCheck = z.infer<typeof queuesCheckSchema>;
export type BackupsCheck = z.infer<typeof backupsCheckSchema>;
export type OffsiteCheck = z.infer<typeof offsiteCheckSchema>;
export type DiskVolume = z.infer<typeof diskVolumeSchema>;
export type DiskCheck = z.infer<typeof diskCheckSchema>;
export type WebhooksCheck = z.infer<typeof webhooksCheckSchema>;
export type MailCheck = z.infer<typeof mailCheckSchema>;
export type StorageSyncCheck = z.infer<typeof storageSyncCheckSchema>;
export type StorageCheckCounts = z.infer<typeof storageCheckCountsSchema>;
export type StorageCheckPage = z.infer<typeof storageCheckPageSchema>;
export type StorageCheckAddress = z.infer<typeof storageCheckAddressSchema>;
export type StorageCheck = z.infer<typeof storageCheckSchema>;
export type OriginCheckCheck = z.infer<typeof originCheckCheckSchema>;
export type DataSourceStatus = z.infer<typeof dataSourceStatusSchema>;
export type DataSourcesCheck = z.infer<typeof dataSourcesCheckSchema>;
export type AiProvidersCheck = z.infer<typeof aiProvidersCheckSchema>;
export type ModulesCheck = z.infer<typeof modulesCheckSchema>;
export type ClientAddressCheck = z.infer<typeof clientAddressCheckSchema>;
export type SystemStatus = z.infer<typeof systemStatusSchema>;
export type SystemCheckName = keyof SystemStatus['checks'];
export type ScheduleMark = z.infer<typeof scheduleMarkSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
export type ManagedPageList = z.infer<typeof managedPageListSchema>;
export type ManagedPage = z.infer<typeof managedPageSchema>;
export type ManagedPostList = z.infer<typeof managedPostListSchema>;
export type ManagedPost = z.infer<typeof managedPostSchema>;
export type ManagedCatalogItemList = z.infer<typeof managedItemListSchema>;
export type ManagedCatalogItem = z.infer<typeof managedItemSchema>;
export type ManagedSearch = z.infer<typeof managedSearchSchema>;
export type ManagedInquiryList = z.infer<typeof managedInquiryListSchema>;
export type ManagedInquiry = z.infer<typeof managedInquirySchema>;

/** The worse of two states. */
export function worseStatus(a: CheckStatus, b: CheckStatus): CheckStatus {
  return CHECK_STATUSES.indexOf(a) >= CHECK_STATUSES.indexOf(b) ? a : b;
}

/** Filters of the content lists. */
export interface ManagedListQuery {
  /** A content language; the primary one when left out. */
  locale?: string | undefined;
  status?: (typeof CONTENT_STATUS_FILTERS)[number] | undefined;
  /** Part of a title or slug. */
  q?: string | undefined;
  page?: number | undefined;
  /** 1–100, default 20. */
  pageSize?: number | undefined;
}

/** Filters of the inquiry list. */
export interface ManagedInquiryQuery {
  /** Without it, every status but spam. */
  status?: ManagedInquiryStatus | 'all' | undefined;
  businessType?: string | undefined;
  /** An account's ID, or `none` for inquiries nobody follows up. */
  assignee?: string | undefined;
  /** Days `YYYY-MM-DD` in the site's time zone, both included. */
  from?: string | undefined;
  to?: string | undefined;
  /** Part of the name, e-mail, phone, company, city or message. */
  q?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

const withId = (path: string, id: string) => path.replace('{id}', encodeURIComponent(id));

export interface ManagementClientOptions {
  /** The CMS's public URL, e.g. `https://cms.example.com`; the client adds `/api/manage/v1`. */
  baseUrl: string;
  /** A Management Token from the CMS's "接入与 API" page. */
  token: string;
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike | undefined;
  /** Milliseconds before a request is given up (`kind: 'timeout'`); 0 for none. Default 10 000. */
  timeout?: number | undefined;
  /** See `CmsClientOptions.dangerouslyAllowBrowser`. */
  dangerouslyAllowBrowser?: boolean | undefined;
}

export class ManagementClient {
  readonly #root: string;
  readonly #token: string;
  readonly #timeout: number;
  readonly #fetch: FetchLike;

  constructor(options: ManagementClientOptions) {
    if (isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new Error(
        'The BluePax Management client runs on the server only: a Management Token must never reach a browser',
      );
    }
    if (typeof options.token !== 'string' || options.token.trim() === '') {
      throw new TypeError('token is required (a Management Token from the CMS)');
    }
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('timeout must be >= 0');
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') throw new TypeError('no fetch function is available');
    this.#fetch = fetchFn;
    this.#root = apiRoot(options.baseUrl, MANAGEMENT_API_PREFIX);
    this.#token = options.token.trim();
    this.#timeout = timeout;
  }

  /** The API root, e.g. `https://cms.example.com/api/manage/v1`. */
  get apiUrl(): string {
    return this.#root;
  }

  /**
   * `GET /system/status` (scope `system:read`): every check with its state, reasons and values,
   * and the worst state as `status`. A `fail` is still a 200; only an unreachable database makes
   * it a 503 (`kind: 'server'`). Never cached.
   */
  getSystemStatus(options?: RequestOptions): Promise<SystemStatus> {
    return this.#request(MANAGEMENT_ENDPOINTS.getSystemStatus.path, options, true);
  }

  /**
   * `POST /storage/check` (scope `storage:check`): starts an origin check of the frontend — of the
   * default pages, or of up to 20 pages on the frontend's origin. Answers at once (202) with the
   * queued check; read its result with `getStorageCheck`. Another check still running is a 409
   * (`check_running`), pages that are no addresses or on another origin a 400 (`check_urls`).
   */
  startStorageCheck(
    urls?: readonly string[] | undefined,
    options?: RequestOptions,
  ): Promise<StorageCheck> {
    return this.#request(MANAGEMENT_ENDPOINTS.startStorageCheck.path, options, true, {
      method: 'POST',
      body: JSON.stringify(urls ? { urls } : {}),
    });
  }

  /**
   * `GET /storage/checks/{id}` (scope `storage:check`): one origin check with its progress or
   * result; `latest` for the most recent one. 404 when there is none.
   */
  getStorageCheck(id: string, options?: RequestOptions): Promise<StorageCheck> {
    return this.#request(
      MANAGEMENT_ENDPOINTS.getStorageCheck.path.replace('{id}', encodeURIComponent(id)),
      options,
      true,
    );
  }

  /**
   * `GET /pages` (scope `content:read`): pages in one content language (`locale`, default the
   * primary one) in every state, newest change first; `status` filters (`scheduled`, `missing`
   * too), `q` looks in titles and slugs.
   */
  listPages(query?: ManagedListQuery, options?: RequestOptions): Promise<ManagedPageList> {
    return this.#get(MANAGEMENT_ENDPOINTS.listPages.path, query, options);
  }

  /** `GET /pages/{id}` (scope `content:read`): every language with its working copy and schedule. */
  getPage(id: string, options?: RequestOptions): Promise<ManagedPage> {
    return this.#get(withId(MANAGEMENT_ENDPOINTS.getPage.path, id), undefined, options);
  }

  /** `GET /posts` (scope `content:read`): like `listPages`. */
  listPosts(query?: ManagedListQuery, options?: RequestOptions): Promise<ManagedPostList> {
    return this.#get(MANAGEMENT_ENDPOINTS.listPosts.path, query, options);
  }

  /** `GET /posts/{id}` (scope `content:read`): shared fields and every language, with copies. */
  getPost(id: string, options?: RequestOptions): Promise<ManagedPost> {
    return this.#get(withId(MANAGEMENT_ENDPOINTS.getPost.path, id), undefined, options);
  }

  /**
   * `GET /catalog/items` (scope `content:read`): like `listPages`, `type` a catalog type key; `q`
   * also looks in model numbers. 404 while the catalog is off.
   */
  listCatalogItems(
    query?: ManagedListQuery & { type?: string | undefined },
    options?: RequestOptions,
  ): Promise<ManagedCatalogItemList> {
    return this.#get(MANAGEMENT_ENDPOINTS.listCatalogItems.path, query, options);
  }

  /** `GET /catalog/items/{id}` (scope `content:read`); 404 while the catalog is off. */
  getCatalogItem(id: string, options?: RequestOptions): Promise<ManagedCatalogItem> {
    return this.#get(withId(MANAGEMENT_ENDPOINTS.getCatalogItem.path, id), undefined, options);
  }

  /**
   * `GET /search` (scope `content:read`): titles and slugs of pages, posts and catalog items that
   * contain `q`, in every state and language (or one `locale`); `type` narrows it, and an empty
   * list is the same as leaving it out: every type.
   */
  searchContent(
    query: {
      q: string;
      locale?: string | undefined;
      type?: readonly ManagedSearchType[] | undefined;
      page?: number | undefined;
      pageSize?: number | undefined;
    },
    options?: RequestOptions,
  ): Promise<ManagedSearch> {
    return this.#get(
      MANAGEMENT_ENDPOINTS.searchContent.path,
      { ...query, type: query.type?.join(',') },
      options,
    );
  }

  /**
   * `GET /inquiries` (scope `content:read`): newest first, without spam unless `status` says
   * `spam` or `all`. 404 while inquiries are off.
   */
  listInquiries(
    query?: ManagedInquiryQuery,
    options?: RequestOptions,
  ): Promise<ManagedInquiryList> {
    return this.#get(MANAGEMENT_ENDPOINTS.listInquiries.path, query, options);
  }

  /**
   * `GET /inquiries/{id}` (scope `content:read`): everything the visitor sent, the notes, and the
   * visitor's address and browser. 404 while inquiries are off.
   */
  getInquiry(id: string, options?: RequestOptions): Promise<ManagedInquiry> {
    return this.#get(withId(MANAGEMENT_ENDPOINTS.getInquiry.path, id), undefined, options);
  }

  #get<T>(
    path: string,
    query: object | undefined,
    options: RequestOptions | undefined,
  ): Promise<T> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query ?? {}) as [string, unknown][]) {
      if (typeof value === 'string' ? value !== '' : typeof value === 'number') {
        params.set(name, String(value));
      }
    }
    const search = params.size > 0 ? `?${params}` : '';
    return this.#request(`${path}${search}`, options, true);
  }

  /** `GET /openapi.json`: the OpenAPI 3.1 document of the Management API (no token needed). */
  getOpenApi(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#request('/openapi.json', options, false);
  }

  async #request<T>(
    path: string,
    options: RequestOptions | undefined,
    auth: boolean,
    send: { method: 'POST'; body: string } | undefined = undefined,
  ): Promise<T> {
    const url = `${this.#root}${path}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${this.#token}`;
    if (send) headers['Content-Type'] = 'application/json';
    const signals: AbortSignal[] = [];
    if (options?.signal) signals.push(options.signal);
    const timer = this.#timeout > 0 ? AbortSignal.timeout(this.#timeout) : undefined;
    if (timer) signals.push(timer);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, {
        method: send?.method ?? 'GET',
        headers,
        ...(send && { body: send.body }),
        ...(signal && { signal }),
      });
      if (!response.ok) throw await errorFromResponse(response, url);
      text = await response.text();
    } catch (error) {
      if (error instanceof CmsError) throw error;
      if (options?.signal?.aborted) throw error;
      const timedOut = timer?.aborted === true;
      throw new CmsError(
        {
          kind: timedOut ? 'timeout' : 'network',
          status: 0,
          code: timedOut ? 'timeout' : 'network_error',
          message: timedOut
            ? `The CMS did not answer within ${this.#timeout} ms`
            : 'The CMS could not be reached',
          url,
        },
        { cause: error },
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new CmsError(
        {
          kind: 'invalid_response',
          status: response.status,
          code: 'invalid_response',
          message: 'The CMS answered with something that is not JSON',
          url,
        },
        { cause: error },
      );
    }
  }
}

/** A Management API client; see `ManagementClientOptions`. */
export function createManagementClient(options: ManagementClientOptions): ManagementClient {
  return new ManagementClient(options);
}

export { CmsError, isCmsError, type CmsErrorKind } from './errors.ts';
export type { FetchLike, RequestOptions } from './client.ts';
