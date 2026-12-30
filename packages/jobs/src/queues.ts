// The queues and what their jobs carry, see docs/spec/README.md chapter 2 ("接口与后台任务")
// and docs/adr/0019. Every background task is a pg-boss job on one of these queues; the
// handlers only ever receive the job, never a request.
import type { Queue } from 'pg-boss';

/** The backup kinds a job can take; the backup before migrations runs during startup instead. */
export type BackupJobKind = 'daily' | 'manual';

/** Data of each queue's jobs. */
export interface JobData {
  backup: { kind: BackupJobKind };
  /** A scheduled publication (docs/adr/0021); the row in `publish_schedules` says the rest. */
  publish: { scheduleId: string };
  /** A webhook delivery (docs/adr/0022); the job ID is the delivery's ID as well. */
  webhook: { deliveryId: string };
  /** A mail (docs/adr/0043); the job ID is the ID of its row in `notification_log` as well. */
  mail: { mailId: string };
  /**
   * A push of an inquiry to one address (docs/adr/0048); the job ID is the delivery's ID as
   * well.
   */
  'inquiry-webhook': { deliveryId: string };
  /** The daily clean-up of logs past their retention (docs/adr/0022). */
  cleanup: Record<string, never>;
  /**
   * The derived files of a media item (docs/adr/0028); the job reads what to make from the item
   * as it is when the job runs.
   */
  image: { mediaId: string };
  /**
   * One object key on the R2 mirror (docs/adr/0029): the job uploads, rewrites the headers of or
   * deletes the object, whatever the media objects and deletions say when it runs.
   */
  mirror: { key: string };
  /**
   * A full verification of local storage against R2 (docs/adr/0030); the row in
   * `media_verifications` says the rest.
   */
  verify: { runId: string };
  /**
   * An origin check of the frontend's pages (docs/adr/0031); the row in `storage_checks` says the
   * rest.
   */
  'origin-check': { checkId: string };
  /**
   * A sync of the daily backups to the off-site bucket (docs/adr/0032); it reads the settings and
   * the backups folder when it runs.
   */
  offsite: Record<string, never>;
  /**
   * A scan of the live content for the insights dashboards (docs/adr/0056): with `scanId` the
   * scan someone asked for (its row in `content_scans`), without it the daily one.
   */
  'content-scan': { scanId?: string };
  /**
   * A sync of Google Search Console for the insights dashboards (docs/adr/0058): the daily one
   * or one an admin asked for; it reads the credentials and the property when it runs.
   */
  /** `backfill` asks for the full 90 days again (docs/adr/0062). */
  'gsc-sync': { backfill?: boolean };
  /**
   * A sync of GA4 for the insights dashboards (docs/adr/0059): the daily one or one an admin
   * asked for; it reads the credentials and the property when it runs.
   */
  'ga4-sync': { backfill?: boolean };
  /**
   * Citation monitoring of the insights dashboards (docs/adr/0060): the run an admin asked
   * for (`runId`), or — the daily job, which names none — a look whether one is due.
   */
  'geo-monitor': { runId?: string };
  /**
   * The draft of a writing record of AI writing (docs/adr/0076). `jobId` names the generation:
   * the record carries the same one while this job is the one to write it.
   */
  'ai-draft': { briefId: string; jobId: string };
  /**
   * One AI translation of a content item into one language (docs/adr/0078). `jobId` names the
   * run: the translation record carries the same one while this job is the one to write it.
   */
  'ai-translate': { translationId: string; jobId: string };
}

export type QueueName = keyof JobData;

/** How long one run of citation monitoring may take: 50 questions, one after another per engine. */
export const GEO_MONITOR_TIMEOUT_SECONDS = 2 * 60 * 60;

/** How long the job of an AI draft may take: one call of at most ten minutes, and its setup. */
export const AI_DRAFT_TIMEOUT_SECONDS = 15 * 60;

/**
 * How long the job of an AI translation may take: at most 40 calls of at most five minutes
 * each, one after another, and its setup.
 */
export const AI_TRANSLATE_TIMEOUT_SECONDS = 4 * 60 * 60;

/** How long one backup may run before pg-boss stops it (its `job.signal` aborts) and retries. */
export const BACKUP_TIMEOUT_SECONDS = 4 * 60 * 60;

/** Retries of a scheduled publication after an unexpected error; the last one records a failure. */
export const PUBLISH_RETRY_LIMIT = 3;

/**
 * Retries of a webhook delivery after the first attempt (chapter 25: exponential backoff, at most
 * 8 times); the last one records the failure.
 */
export const WEBHOOK_RETRY_LIMIT = 8;

/** Seconds one webhook attempt may take in all (chapter 25: 10 s), well below the job's expiry. */
export const WEBHOOK_TIMEOUT_SECONDS = 10;

/**
 * Retries of a mail after the first attempt (chapter 25: exponential backoff, at most 8 times);
 * the last one records the failure.
 */
export const MAIL_RETRY_LIMIT = 8;

/** Seconds one attempt to send a mail may take in all, well below the job's expiry. */
export const MAIL_TIMEOUT_SECONDS = 45;

/** Retries of an image job after an unexpected error; the last one records the failure. */
export const IMAGE_RETRY_LIMIT = 2;

/** Image jobs a worker runs side by side unless BLUEPAX_IMAGE_CONCURRENCY says otherwise (chapter 2). */
export const DEFAULT_IMAGE_CONCURRENCY = 2;

/**
 * Retries of a mirror job after the first attempt (docs/adr/0029): delays grow from about a minute
 * to at most an hour, about three hours in all; the last one records the object as failed.
 */
export const MIRROR_RETRY_LIMIT = 8;

/**
 * How long a full verification may run before pg-boss stops it (its `job.signal` aborts); the run
 * is then recorded as failed (docs/adr/0030).
 */
export const VERIFY_TIMEOUT_SECONDS = 4 * 60 * 60;

/**
 * How long an origin check may run before pg-boss stops it (its `job.signal` aborts); the run
 * itself stops checking after 10 minutes (docs/adr/0031).
 */
export const ORIGIN_CHECK_TIMEOUT_SECONDS = 15 * 60;

/** Retries of an off-site sync after the first attempt (docs/adr/0032), from 5 minutes to an hour. */
export const OFFSITE_RETRY_LIMIT = 4;

/** Retries of a Search Console sync after the first attempt (chapter 14: three). */
export const GSC_SYNC_RETRY_LIMIT = 3;

/**
 * How long a Search Console sync may run before pg-boss stops it: a first sync asks for 90
 * days and inspects 200 addresses one after the other (docs/adr/0058).
 */
export const GSC_SYNC_TIMEOUT_SECONDS = 60 * 60;

/** How long a content scan may run before pg-boss stops it; it reads local tables only. */
export const CONTENT_SCAN_TIMEOUT_SECONDS = 15 * 60;

/** Singleton key of the off-site sync: one waits and one runs at most. */
export const OFFSITE_SYNC = 'sync';

/**
 * Retry and retention per queue. A failed job is retried with exponential backoff
 * (`retryDelay × 2^retryCount` with jitter, capped by `retryDelayMax`).
 */
export const QUEUES = {
  backup: {
    name: 'backup',
    // At most one job per singleton key (the kind) waiting or running: a daily backup that is
    // still running when the next one comes due, or a second click on "back up now", adds none.
    policy: 'exclusive',
    retryLimit: 2,
    retryDelay: 5 * 60,
    retryBackoff: true,
    retryDelayMax: 60 * 60,
    expireInSeconds: BACKUP_TIMEOUT_SECONDS,
    // Finished jobs are kept for a month; the results live in `backup_runs` anyway.
    deleteAfterSeconds: 30 * 24 * 60 * 60,
  },
  publish: {
    name: 'publish',
    // One job per scheduled publication; the schedule row names the current one, so a job left
    // over from a reschedule finds itself stale and does nothing (docs/adr/0021).
    policy: 'standard',
    // Refusals (slug taken, content deleted…) are recorded at once; only unexpected errors such
    // as a lost database connection are retried.
    retryLimit: PUBLISH_RETRY_LIMIT,
    retryDelay: 60,
    retryBackoff: true,
    retryDelayMax: 10 * 60,
    expireInSeconds: 5 * 60,
    // A job waits from its time on for a worker to come back (catch-up) for up to 30 days.
    retentionSeconds: 30 * 24 * 60 * 60,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  webhook: {
    name: 'webhook',
    // One job per delivery, its ID the delivery ID: handing a delivery over twice adds nothing.
    policy: 'standard',
    // Network errors, timeouts and non-2xx answers are retried, 410 and configuration problems
    // are not (docs/adr/0022). Delays grow from about a minute to at most an hour, so the 8
    // retries span roughly 2 to 4 hours.
    retryLimit: WEBHOOK_RETRY_LIMIT,
    retryDelay: 60,
    retryBackoff: true,
    retryDelayMax: 60 * 60,
    expireInSeconds: 60,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'inquiry-webhook': {
    name: 'inquiry-webhook',
    // One job per push, its ID the delivery's ID. The delays of webhook deliveries; what the
    // platform says retrying cannot fix fails at once (docs/adr/0048). A queue of its own, so a
    // slow frontend or mail server holds up no push, and the other way round.
    policy: 'standard',
    retryLimit: WEBHOOK_RETRY_LIMIT,
    retryDelay: 60,
    retryBackoff: true,
    retryDelayMax: 60 * 60,
    expireInSeconds: 60,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  mail: {
    name: 'mail',
    // One job per mail and recipient, its ID the row's ID: handing it over twice adds nothing.
    policy: 'standard',
    // The delays of webhook deliveries: 8 retries span roughly 2 to 4 hours. What retrying cannot
    // fix (a wrong password, a refused address) fails at once (docs/adr/0043).
    retryLimit: MAIL_RETRY_LIMIT,
    retryDelay: 60,
    retryBackoff: true,
    retryDelayMax: 60 * 60,
    expireInSeconds: 120,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  image: {
    name: 'image',
    // Sent with the media ID as singleton key: at most one job per item waits and one runs, and
    // pg-boss never runs two of them at once. A waiting job reads the item when it starts, so a
    // request merged into it is not lost (docs/adr/0028).
    policy: 'stately',
    // Files sharp cannot read and missing originals are recorded at once; other errors (a full
    // disk, a lost connection) are retried.
    retryLimit: IMAGE_RETRY_LIMIT,
    retryDelay: 30,
    retryBackoff: true,
    retryDelayMax: 5 * 60,
    // A large photo takes seconds; a job still running after this is stopped and retried.
    expireInSeconds: 15 * 60,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  mirror: {
    name: 'mirror',
    // Sent with the object key as singleton key: at most one job per key waits and one runs, so
    // an upload and the deletion of the same key never run at once. A job reads the rows when it
    // starts, so a request merged into a waiting job is not lost (docs/adr/0029).
    policy: 'stately',
    // Network errors, timeouts and refusals by R2 are retried; a missing local file is recorded
    // at once.
    retryLimit: MIRROR_RETRY_LIMIT,
    retryDelay: 60,
    retryBackoff: true,
    retryDelayMax: 60 * 60,
    // A 1 GB video at the R2 driver's 30 s + 1 s per MB takes under 18 minutes.
    expireInSeconds: 30 * 60,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  verify: {
    name: 'verify',
    // One job per run. No singleton: a job a crash left behind would block new runs until it
    // expires; the `media_verifications` rows keep one run at a time instead (docs/adr/0030).
    policy: 'standard',
    // A failed run is recorded and the admin starts another one.
    retryLimit: 0,
    expireInSeconds: VERIFY_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'origin-check': {
    name: 'origin-check',
    // One job per check, like `verify`: the `storage_checks` rows keep one check at a time.
    policy: 'standard',
    // A failed check is recorded and the admin starts another one.
    retryLimit: 0,
    expireInSeconds: ORIGIN_CHECK_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  offsite: {
    name: 'offsite',
    // Sent with the singleton key `sync`: at most one sync waits and one runs. A waiting sync
    // reads the backups folder when it starts, so a request merged into it is not lost.
    policy: 'stately',
    // Network errors and refusals by R2 are retried; the next daily backup sends another sync
    // anyway.
    retryLimit: OFFSITE_RETRY_LIMIT,
    retryDelay: 5 * 60,
    retryBackoff: true,
    retryDelayMax: 60 * 60,
    expireInSeconds: BACKUP_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'content-scan': {
    name: 'content-scan',
    // One job per scan; the `content_scans` rows keep one scan at a time.
    policy: 'standard',
    // A failed scan is recorded; the next day's scan, or a click, starts another one.
    retryLimit: 0,
    expireInSeconds: CONTENT_SCAN_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'gsc-sync': {
    name: 'gsc-sync',
    // Sent with the singleton key `sync`: at most one sync waits and one runs.
    policy: 'stately',
    // Google being unreachable or over quota is retried; the next day's sync comes anyway.
    retryLimit: GSC_SYNC_RETRY_LIMIT,
    retryDelay: 10 * 60,
    retryBackoff: true,
    retryDelayMax: 2 * 60 * 60,
    expireInSeconds: GSC_SYNC_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'ga4-sync': {
    name: 'ga4-sync',
    // The same rules as the Search Console sync: one waits, one runs, three retries.
    policy: 'stately',
    retryLimit: GSC_SYNC_RETRY_LIMIT,
    retryDelay: 10 * 60,
    retryBackoff: true,
    retryDelayMax: 2 * 60 * 60,
    expireInSeconds: GSC_SYNC_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'geo-monitor': {
    name: 'geo-monitor',
    // One job per run; the `geo_runs` rows keep one run at a time.
    policy: 'standard',
    // Never retried: a second try would ask, and pay for, the same questions again.
    retryLimit: 0,
    expireInSeconds: GEO_MONITOR_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'ai-draft': {
    name: 'ai-draft',
    policy: 'standard',
    // Never retried: a second try would call the model, and pay, again. A failure is
    // recorded on the writing record and a person asks again.
    retryLimit: 0,
    expireInSeconds: AI_DRAFT_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  'ai-translate': {
    name: 'ai-translate',
    policy: 'standard',
    // Never retried, like a draft: a second try would call the model, and pay, again. A
    // failure is recorded on the translation record and a person asks again.
    retryLimit: 0,
    expireInSeconds: AI_TRANSLATE_TIMEOUT_SECONDS,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
  cleanup: {
    name: 'cleanup',
    // At most one clean-up waiting or running.
    policy: 'exclusive',
    retryLimit: 2,
    retryDelay: 10 * 60,
    retryBackoff: true,
    expireInSeconds: 30 * 60,
    deleteAfterSeconds: 7 * 24 * 60 * 60,
  },
} as const satisfies Record<QueueName, Queue & { name: QueueName }>;
