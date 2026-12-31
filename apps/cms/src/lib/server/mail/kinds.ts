// What each kind of mail says (docs/adr/0043). A mail is written when it is sent, from its
// parameters and the records as they are then, in the recipient's language. A kind answers null
// when there is nothing left to say (the reset link expired or was used, the inquiry was deleted): the mail then fails as
// `expired` instead of arriving too late.
import { schema, type Executor } from '@bluepax/db';
import { eq } from 'drizzle-orm';
import { m } from '#lib/paraglide/messages.js';
import { viewerTimeZone } from '#lib/time.ts';
import { inquiryMail } from '../modules/inquiries/mail.ts';
import type { AdminLocale } from '../modules/users/auth.ts';
import {
  resetLink,
  resetToken,
  RESET_TTL_MS,
  usableReset,
} from '../modules/users/password-reset.ts';
import type { MailContent } from './content.ts';
import type { MailKindName, MailParams } from './outbox.ts';

export interface MailContext {
  db: Executor;
  locale: AdminLocale;
  /** The address the mail goes to. */
  recipient: string;
  /** Public URL of the CMS (ORIGIN), never taken from a request; links need it. */
  origin: string | undefined;
  /** Key of the reset tokens, `signingKey(RESET_KEY_PURPOSE)`. */
  resetKey: Buffer;
  now: Date;
}

type Writer<K extends MailKindName> = (
  params: MailParams[K],
  context: MailContext,
) => Promise<MailContent | null>;

/**
 * The zone of the times in a mail to an account: the one it chose, else UTC. On automatic only
 * its browser knows the zone, and a mail is written without one (docs/adr/0084).
 */
async function mailTimeZone(db: Executor, recipient: string): Promise<string> {
  const [user] = await db
    .select({ timeZone: schema.users.timeZone })
    .from(schema.users)
    .where(eq(schema.users.email, recipient));
  return viewerTimeZone(user?.timeZone, null);
}

const host = (origin: string | undefined) => (origin ? new URL(origin).host : 'BluePax CMS');

const KINDS: { [K in MailKindName]: Writer<K> } = {
  async test(_params, { locale, origin }) {
    return {
      subject: m.mail_test_subject({ site: host(origin) }, { locale }),
      blocks: [
        { type: 'paragraph', text: m.mail_test_body({ site: host(origin) }, { locale }) },
        { type: 'note', text: m.mail_test_note({}, { locale }) },
      ],
    };
  },

  async password_reset({ resetId }, { db, locale, origin, resetKey, now }) {
    const reset = origin ? await usableReset(db, { id: resetId }, now) : null;
    if (!origin || !reset) return null;
    const token = resetToken(resetId, resetKey);
    return {
      subject: m.mail_reset_subject({ site: host(origin) }, { locale }),
      blocks: [
        {
          type: 'paragraph',
          text: m.mail_reset_body({ site: host(origin), email: reset.email }, { locale }),
        },
        {
          type: 'button',
          label: m.mail_reset_button({}, { locale }),
          url: resetLink(origin, token),
        },
        {
          type: 'paragraph',
          text: m.mail_reset_expiry({ minutes: String(RESET_TTL_MS / 60_000) }, { locale }),
        },
        { type: 'note', text: m.mail_reset_ignore({}, { locale }) },
      ],
      secrets: [token],
    };
  },

  async password_changed({ by, at }, { db, locale, origin, recipient }) {
    const timeZone = await mailTimeZone(db, recipient);
    const time = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone,
    }).format(new Date(at));
    const values = { site: host(origin), email: recipient, time: `${time} (${timeZone})` };
    const how = {
      reset: m.mail_changed_body_reset,
      admin: m.mail_changed_body_admin,
      self: m.mail_changed_body_self,
    }[by];
    return {
      subject: m.mail_changed_subject({ site: host(origin) }, { locale }),
      blocks: [
        { type: 'paragraph', text: how(values, { locale }) },
        { type: 'paragraph', text: m.mail_changed_sessions({}, { locale }) },
        { type: 'note', text: m.mail_changed_warning({}, { locale }) },
      ],
    };
  },

  inquiry_received: ({ inquiryId }, context) => inquiryMail(inquiryId, context),

  async inquiry_assigned({ inquiryId, by }, context) {
    const [user] = await context.db
      .select({ name: schema.users.displayName })
      .from(schema.users)
      .where(eq(schema.users.id, by));
    const timeZone = await mailTimeZone(context.db, context.recipient);
    return inquiryMail(inquiryId, { ...context, timeZone }, user?.name ?? null);
  },
};

/** Writes the mail of a row; null when it has nothing left to say. */
export async function writeMail(
  kind: string,
  params: Record<string, unknown>,
  context: MailContext,
): Promise<MailContent | null> {
  // A kind of a newer version, after going back to an older one, is not known here.
  if (!Object.hasOwn(KINDS, kind)) return null;
  const writer = KINDS[kind as MailKindName] as Writer<MailKindName>;
  return writer(params as MailParams[MailKindName], context);
}

/** The line that closes every mail; it asks for no answer unless the mail has somewhere for one. */
export const mailFooter = (
  context: Pick<MailContext, 'locale' | 'origin'>,
  replyTo?: string,
): string =>
  (replyTo ? m.mail_footer_reply : m.mail_footer)(
    { site: host(context.origin) },
    { locale: context.locale },
  );
