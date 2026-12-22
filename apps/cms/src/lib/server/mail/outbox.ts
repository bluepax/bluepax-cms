// The mail outbox (docs/spec/README.md chapter 12, "邮件发送"; docs/adr/0043). A mail is a row of
// `notification_log`, written in the transaction of the change it tells of: it commits or rolls
// back with the change, so no mail is missed and none is sent for what did not happen. The worker
// hands pending rows to the `mail` queue (relay.ts). Nothing is written while SMTP is not set up.
//
// To send a mail from a module: add the kind to `MailParams` here and its text to `kinds.ts`,
// then call `queueMail` inside the transaction, once per recipient.
import { schema, type Executor } from '@bluepax/db';
import { eq } from 'drizzle-orm';
import type { AdminLocale } from '../modules/users/auth.ts';

/** Settings key of the SMTP settings (modules/site/settings.ts). */
export const SMTP_KEY = 'site.smtp';

/**
 * The kinds of mail and what each needs to be written when it is sent. Parameters are stored and
 * shown to admins: IDs and plain facts only, never a link with a token or another secret.
 */
export interface MailParams {
  /** "发送测试邮件" of the mail settings; sent at once, never queued. */
  test: Record<string, never>;
  /** The link to choose a new password; the row of `password_resets`. */
  password_reset: { resetId: string };
  /** Tells an account that its password was changed. */
  password_changed: { by: PasswordChangedBy; at: string };
  /** A new inquiry, to the recipients of its routing rule (docs/adr/0045). */
  inquiry_received: { inquiryId: string };
  /** An inquiry was assigned to the recipient's account, by the account `by`. */
  inquiry_assigned: { inquiryId: string; by: string };
}

/** Who set the new password: the owner of the mailbox, an admin, or the signed-in user. */
export type PasswordChangedBy = 'reset' | 'admin' | 'self';

export type MailKindName = keyof MailParams;

export interface NewMail<K extends MailKindName> {
  kind: K;
  to: string;
  /** Language of the mail: the admin UI language of the recipient's account. */
  locale: AdminLocale;
  params: MailParams[K];
}

/** Whether mail is sent: the SMTP settings are saved. */
export async function mailEnabled(db: Executor): Promise<boolean> {
  const [row] = await db
    .select({ key: schema.settings.key })
    .from(schema.settings)
    .where(eq(schema.settings.key, SMTP_KEY));
  return row !== undefined;
}

/** Writes a mail to one recipient when SMTP is set up; returns its ID, or null. */
export async function queueMail<K extends MailKindName>(
  tx: Executor,
  mail: NewMail<K>,
): Promise<string | null> {
  if (!(await mailEnabled(tx))) return null;
  const [row] = await tx
    .insert(schema.notificationLog)
    .values({ kind: mail.kind, recipient: mail.to, locale: mail.locale, params: mail.params })
    .returning({ id: schema.notificationLog.id });
  return row!.id;
}
