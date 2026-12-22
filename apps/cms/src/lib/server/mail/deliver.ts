// One attempt to send a mail, run by the `mail` queue (docs/spec/README.md chapter 12, "邮件发送";
// docs/adr/0043) or by the test button. Every attempt uses the SMTP settings as they are now and
// writes the mail anew. An attempt claims the row first, so no two ever send the same mail at
// once; the result is recorded right after the server answered. A mail can arrive twice only when
// the server took it but its answer was lost (the connection dropped, the time ran out) or could
// not be recorded (a crash); both copies then have the same Message-ID.
import { schema, type Database } from '@bluepax/db';
import { MAIL_RETRY_LIMIT, MAIL_TIMEOUT_SECONDS } from '@bluepax/jobs';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { log } from '../log.ts';
import { smtpCredentials } from '../modules/site/settings.ts';
import { renderMail } from './content.ts';
import { mailFooter, writeMail, type MailContext } from './kinds.ts';
import { mailFailure, sendMail, type MailFailure } from './transport.ts';

type MailRow = typeof schema.notificationLog.$inferSelect;

/** A claim this old belongs to an attempt that crashed: none takes longer than its timeout. */
const CLAIM_STALE_MS = 2 * MAIL_TIMEOUT_SECONDS * 1000;

export interface MailServices {
  db: Database;
  /** ENCRYPTION_KEY, which the SMTP password is stored with. */
  key: Buffer;
  /** `signingKey(RESET_KEY_PURPOSE)`. */
  resetKey: Buffer;
  /** ORIGIN. */
  origin: string | undefined;
  timeoutMs?: number;
  /** Tests only. */
  ca?: string;
  now?: () => Date;
}

/** Thrown to have the queue retry the mail; says nothing about its recipient or text. */
export class MailAttemptFailed extends Error {
  override name = 'MailAttemptFailed';
}

/** Takes the row for one attempt; null when it is finished, gone or being sent right now. */
export async function claimMail(db: Database, id: string, now: Date): Promise<MailRow | null> {
  const n = schema.notificationLog;
  const [row] = await db
    .update(n)
    .set({ claimedAt: now, lastAttemptAt: now, attemptCount: sql`${n.attemptCount} + 1` })
    .where(
      and(
        eq(n.id, id),
        eq(n.status, 'pending'),
        or(isNull(n.claimedAt), lt(n.claimedAt, new Date(now.getTime() - CLAIM_STALE_MS))),
      ),
    )
    .returning();
  return row ?? null;
}

/** Writes and sends a claimed mail; null when the server accepted it. */
async function send(services: MailServices, row: MailRow, now: Date): Promise<MailFailure | null> {
  const smtp = await smtpCredentials(services.db, services.key);
  if (!smtp) return mailFailure('not_configured');
  const context: MailContext = {
    db: services.db,
    locale: row.locale === 'zh' ? 'zh' : 'en',
    recipient: row.recipient,
    origin: services.origin,
    resetKey: services.resetKey,
    now,
  };
  const content = await writeMail(row.kind, row.params, context);
  if (!content) return mailFailure('expired');
  return sendMail(
    smtp,
    {
      ...renderMail(content, {
        locale: context.locale,
        footer: mailFooter(context, content.replyTo),
      }),
      id: row.id,
      to: row.recipient,
      replyTo: content.replyTo,
      secrets: content.secrets,
    },
    {
      timeoutMs: services.timeoutMs ?? MAIL_TIMEOUT_SECONDS * 1000,
      hostname: services.origin ? new URL(services.origin).hostname : undefined,
      ca: services.ca,
    },
  );
}

/** Sends a claimed mail and records the result. `last`: a failure is final whatever it is. */
export async function attemptMail(
  services: MailServices,
  row: MailRow,
  last: boolean,
): Promise<MailFailure | null> {
  const now = services.now ?? (() => new Date());
  let failure: MailFailure | null;
  try {
    failure = await send(services, row, now());
  } catch (error) {
    // Nothing was sent: e.g. the SMTP password cannot be decrypted with this ENCRYPTION_KEY.
    log('error', 'could not write a mail', {
      mail: row.id,
      kind: row.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    failure = mailFailure('internal');
  }
  const n = schema.notificationLog;
  const at = now();
  await services.db
    .update(n)
    .set({
      claimedAt: null,
      error: failure?.code ?? null,
      errorDetail: failure?.detail ?? null,
      ...(!failure && { status: 'sent' as const, sentAt: at }),
      ...(failure && (failure.final || last) && { status: 'failed' as const, failedAt: at }),
    })
    .where(and(eq(n.id, row.id), eq(n.status, 'pending')));
  return failure;
}

/** Runs one attempt of a queued mail: the handler of the `mail` queue. */
export async function runMailJob(
  services: MailServices,
  job: { data: { mailId: string }; retryCount: number },
): Promise<void> {
  const { db } = services;
  const last = job.retryCount >= MAIL_RETRY_LIMIT;
  const row = await claimMail(db, job.data.mailId, (services.now ?? (() => new Date()))());
  if (!row) {
    const n = schema.notificationLog;
    const [left] = await db.select({ status: n.status }).from(n).where(eq(n.id, job.data.mailId));
    // Deleted by the cleanup, or finished by an earlier run of this job.
    if (left?.status !== 'pending') return;
    // Another run holds it, or died holding it: look again later.
    throw new MailAttemptFailed('another attempt to send this mail has not finished');
  }
  const failure = await attemptMail(services, row, last);
  if (failure && !failure.final && !last) {
    throw new MailAttemptFailed(`mail attempt ${row.attemptCount} failed: ${failure.code}`);
  }
}
