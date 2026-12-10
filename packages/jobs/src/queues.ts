// The queues and what their jobs carry, see docs/spec/README.md chapter 9 ("接口与后台任务")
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
  /** The daily clean-up of logs past their retention (docs/adr/0022). */
  cleanup: Record<string, never>;
}

export type QueueName = keyof JobData;

/** How long one backup may run before pg-boss stops it (its `job.signal` aborts) and retries. */
export const BACKUP_TIMEOUT_SECONDS = 4 * 60 * 60;

/** Retries of a scheduled publication after an unexpected error; the last one records a failure. */
export const PUBLISH_RETRY_LIMIT = 3;

/**
 * Retries of a webhook delivery after the first attempt (chapter 13: exponential backoff, at most
 * 8 times); the last one records the failure.
 */
export const WEBHOOK_RETRY_LIMIT = 8;

/** Seconds one webhook attempt may take in all (chapter 13: 10 s), well below the job's expiry. */
export const WEBHOOK_TIMEOUT_SECONDS = 10;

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
