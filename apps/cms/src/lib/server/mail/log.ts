// The mail log of the settings (docs/adr/0043): what was sent to whom and why it failed, the test
// mail, and sending a failed mail again. Admins with `site.manage` only. Texts and links are not
// kept, so there is nothing to show of them.
import { schema, type Database, type Executor, type MailStatus } from '@bluepax/db';
import { and, desc, eq, gte, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../audit.ts';
import type { Actor } from '../modules/site/settings.ts';
import type { AdminLocale } from '../modules/users/auth.ts';
import { usableReset } from '../modules/users/password-reset.ts';
import { mailAddress } from './address.ts';
import { attemptMail, type MailServices } from './deliver.ts';
import { mailEnabled } from './outbox.ts';
import type { MailFailure } from './transport.ts';

/** Mails shown in the list. */
export const MAIL_LIST_LIMIT = 50;
/** The admin waits for a test mail: shorter than in the worker. */
export const TEST_TIMEOUT_MS = 20_000;

export type MailLogErrorCode =
  'not_found' | 'not_configured' | 'invalid_address' | 'not_failed' | 'already_resent' | 'expired';

export class MailLogError extends Error {
  override name = 'MailLogError';
  readonly code: MailLogErrorCode;

  constructor(code: MailLogErrorCode) {
    super(code);
    this.code = code;
  }
}

/** `retrying`: waiting for another attempt after a failed one. */
export type MailState = MailStatus | 'retrying';

export interface MailSummary {
  id: string;
  kind: string;
  recipient: string;
  state: MailState;
  attemptCount: number;
  error: string | null;
  createdAt: Date;
}

export interface MailDetail extends MailSummary {
  locale: string;
  errorDetail: string | null;
  lastAttemptAt: Date | null;
  sentAt: Date | null;
  failedAt: Date | null;
  resendOf: string | null;
  createdByName: string | null;
  /** The button is offered: it failed, it is no test mail and was not sent again yet. */
  resendable: boolean;
}

const n = schema.notificationLog;
const columns = {
  id: n.id,
  kind: n.kind,
  recipient: n.recipient,
  status: n.status,
  attemptCount: n.attemptCount,
  error: n.error,
  createdAt: n.createdAt,
};

const stateOf = (row: { status: MailStatus; attemptCount: number }): MailState =>
  row.status === 'pending' && row.attemptCount > 0 ? 'retrying' : row.status;

export async function listMails(
  db: Executor,
  options: { failedOnly?: boolean } = {},
): Promise<MailSummary[]> {
  const rows = await db
    .select(columns)
    .from(n)
    .where(options.failedOnly ? eq(n.status, 'failed') : undefined)
    .orderBy(desc(n.createdAt), desc(n.id))
    .limit(MAIL_LIST_LIMIT);
  return rows.map(({ status, ...row }) => ({ ...row, state: stateOf({ status, ...row }) }));
}

/** Every resend names the first mail, also the resend of a resend: one of them may be open. */
const firstOf = (row: { id: string; resendOf: string | null }) => row.resendOf ?? row.id;

/** Whether a resend of this first mail was sent or is on its way. */
async function openResend(db: Executor, first: string): Promise<boolean> {
  const [row] = await db
    .select({ id: n.id })
    .from(n)
    .where(and(eq(n.resendOf, first), ne(n.status, 'failed')))
    .limit(1);
  return row !== undefined;
}

/** The mails of one inquiry, newest first, for admins on its page (docs/adr/0045). */
export async function inquiryMails(db: Executor, inquiryId: string): Promise<MailSummary[]> {
  const rows = await db
    .select(columns)
    .from(n)
    .where(sql`${n.kind} like 'inquiry\\_%' and ${n.params} ->> 'inquiryId' = ${inquiryId}`)
    .orderBy(desc(n.createdAt), desc(n.id))
    .limit(MAIL_LIST_LIMIT);
  return rows.map(({ status, ...row }) => ({ ...row, state: stateOf({ status, ...row }) }));
}

export async function getMail(db: Executor, id: string): Promise<MailDetail | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const [row] = await db
    .select({
      ...columns,
      locale: n.locale,
      errorDetail: n.errorDetail,
      lastAttemptAt: n.lastAttemptAt,
      sentAt: n.sentAt,
      failedAt: n.failedAt,
      resendOf: n.resendOf,
      createdByName: schema.users.displayName,
    })
    .from(n)
    .leftJoin(schema.users, eq(schema.users.id, n.createdBy))
    .where(eq(n.id, id));
  if (!row) return null;
  const { status, ...rest } = row;
  return {
    ...rest,
    state: stateOf(row),
    resendable: status === 'failed' && row.kind !== 'test' && !(await openResend(db, firstOf(row))),
  };
}

/**
 * Sends a failed mail again as a new one, written anew when it is sent. A reset mail only goes
 * out again while its link still works. Returns the new ID.
 */
export async function resendMail(
  db: Database,
  id: string,
  actor: Actor,
  now = new Date(),
): Promise<string> {
  if (!z.uuid().safeParse(id).success) throw new MailLogError('not_found');
  return db.transaction(async (tx) => {
    const [original] = await tx.select().from(n).where(eq(n.id, id));
    if (!original) throw new MailLogError('not_found');
    const first = firstOf(original);
    // One at a time per first mail, which the clean-up may have deleted already: a second click
    // waits here and then finds the first one's mail.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${first}, 0))`);
    if (original.status !== 'failed' || original.kind === 'test') {
      throw new MailLogError('not_failed');
    }
    if (await openResend(tx, first)) throw new MailLogError('already_resent');
    if (!(await mailEnabled(tx))) throw new MailLogError('not_configured');
    if (original.kind === 'password_reset') {
      const resetId = z.uuid().safeParse(original.params.resetId);
      if (!resetId.success || !(await usableReset(tx, { id: resetId.data }, now))) {
        throw new MailLogError('expired');
      }
    }
    const [row] = await tx
      .insert(n)
      .values({
        kind: original.kind,
        recipient: original.recipient,
        locale: original.locale,
        params: original.params,
        resendOf: first,
        createdBy: actor.id,
      })
      .returning({ id: n.id });
    await audit(tx, {
      action: 'mail.resend',
      actorId: actor.id,
      targetType: 'mail',
      targetId: row!.id,
      details: { resendOf: original.id },
      ip: actor.ip,
    });
    return row!.id;
  });
}

/**
 * "发送测试邮件": sends at once with the saved settings and answers with the result; one attempt,
 * no retries. The mail is in the log like any other.
 */
export async function sendTestMail(
  services: MailServices,
  input: { to: string; locale: AdminLocale },
  actor: Actor,
): Promise<MailFailure | null> {
  const { db } = services;
  if (!(await mailEnabled(db))) throw new MailLogError('not_configured');
  const recipient = mailAddress(input.to);
  if (!recipient) throw new MailLogError('invalid_address');
  const now = (services.now ?? (() => new Date()))();
  const row = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(n)
      .values({
        kind: 'test',
        recipient,
        locale: input.locale,
        createdBy: actor.id,
        // Handed over and claimed: the worker leaves it alone. Should this process die now, the
        // daily clean-up closes it.
        queuedAt: now,
        claimedAt: now,
        lastAttemptAt: now,
        attemptCount: 1,
      })
      .returning();
    await audit(tx, {
      action: 'mail.test',
      actorId: actor.id,
      targetType: 'mail',
      targetId: created!.id,
      ip: actor.ip,
    });
    return created!;
  });
  return attemptMail({ timeoutMs: TEST_TIMEOUT_MS, ...services }, row, true);
}

/**
 * For the system status: mails of changes by state since `since`. Test mails do not count, and
 * neither does a reset mail whose link was over before the first attempt: a newer request had
 * replaced it, and no mail server failed.
 */
export async function mailCounts(
  db: Executor,
  since: Date,
): Promise<{ sent: number; failed: number; pending: number }> {
  const rows = await db
    .select({ status: n.status, n: sql<number>`count(*)::int` })
    .from(n)
    .where(
      and(
        gte(n.createdAt, since),
        ne(n.kind, 'test'),
        sql`not (${n.status} = 'failed' and ${n.error} = 'expired' and ${n.attemptCount} = 1)`,
      ),
    )
    .groupBy(n.status);
  const counts = { sent: 0, failed: 0, pending: 0 };
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}
