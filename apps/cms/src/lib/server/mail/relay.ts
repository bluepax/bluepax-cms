// Hands written mails to the `mail` queue (docs/adr/0043) and cleans up old ones: the same rules as
// for webhook deliveries (outbox.ts next door).
import { schema, type Database, type Executor } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { sql } from 'drizzle-orm';
import { cleanupOutbox, relayOutbox, type OutboxCleanup } from '../outbox.ts';

/** How often the worker looks for new mails. */
export const MAIL_RELAY_INTERVAL_MS = 2_000;
/** Days a finished mail stays in the log (chapter 25). */
export const MAIL_RETENTION_DAYS = 90;
/** Hours after the hand-over a mail may stay pending (its retries take about 2–4 hours). */
const ABANDON_AFTER_HOURS = 24;

/**
 * Hands pending mails to the queue; returns how many. New mails go first, here and in the queue:
 * thousands of old ones sent again must not hold up the next inquiry (docs/adr/0046).
 */
export const relayMails = (db: Database, jobs: Pick<Jobs, 'send'>): Promise<number> =>
  relayOutbox(
    db,
    schema.notificationLog,
    (id, resend) => jobs.send('mail', { mailId: id }, { id, ...(resend && { priority: -1 }) }),
    sql<boolean>`${schema.notificationLog.resendOf} is not null`,
  );

export const cleanupMails = (db: Executor, now = new Date()): Promise<OutboxCleanup> =>
  cleanupOutbox(
    db,
    schema.notificationLog,
    { retentionDays: MAIL_RETENTION_DAYS, abandonAfterHours: ABANDON_AFTER_HOURS },
    now,
  );
