// One mail to one recipient over SMTP (docs/adr/0043), with nodemailer. The encryption the admin
// chose is enforced: with STARTTLS or TLS nothing is sent over a connection that is not encrypted
// or whose certificate does not check out. Every attempt opens its own connection and ends after a
// fixed time. Failures come back as a code, whether trying again can help, and what the server
// said — without the password or anything else secret.
import { createTransport } from 'nodemailer';
import type { SmtpSettings } from '../modules/site/settings.ts';
import { headerText, mailAddress } from './address.ts';
import type { RenderedMail } from './content.ts';

/** The sender name is fixed (chapter 1). */
export const SENDER_NAME = 'BluePax CMS';

export type MailErrorCode =
  /** SMTP is not set up (any more). */
  | 'not_configured'
  /** The recipient is not a plain address that mail can be sent to. */
  | 'invalid_address'
  /** What the mail is about is gone or over, e.g. the reset link expired or was used. */
  | 'expired'
  | 'dns_failed'
  | 'connection_failed'
  | 'timeout'
  | 'tls_failed'
  /** The server refused the user name or password, or wants one. */
  | 'auth_failed'
  | 'sender_rejected'
  | 'recipient_rejected'
  | 'message_rejected'
  /** The server said "not now" (4xx), e.g. a sending limit or greylisting. */
  | 'temporary'
  /** The server answered something else than SMTP expects. */
  | 'server_error'
  /** Something went wrong in the CMS before the mail server was asked; see the log. */
  | 'internal'
  /** Its job was lost (the daily clean-up). */
  | 'abandoned';

/** Failures that trying again cannot fix: the mail fails at once. */
const FINAL_ERRORS: ReadonlySet<MailErrorCode> = new Set([
  'not_configured',
  'invalid_address',
  'expired',
  'auth_failed',
  'sender_rejected',
  'recipient_rejected',
  'message_rejected',
]);

export interface MailFailure {
  code: MailErrorCode;
  final: boolean;
  /** What the server or the connection said; shown to admins. */
  detail: string | null;
}

export const mailFailure = (code: MailErrorCode, detail: string | null = null): MailFailure => ({
  code,
  final: FINAL_ERRORS.has(code),
  detail,
});

export type SmtpCredentials = SmtpSettings & { password: string | null };

export interface OutgoingMail extends RenderedMail {
  /** The row in `notification_log`: every attempt has the same Message-ID. */
  id: string;
  to: string;
  replyTo?: string;
  secrets?: readonly string[];
}

export interface SendOptions {
  timeoutMs: number;
  /** Public host of the CMS, with which it greets the mail server. */
  hostname?: string;
  /** Tests trust the certificate of their own mail server. */
  ca?: string;
}

/** Nodemailer's errors, as far as they are read here. */
interface SmtpError {
  code?: string;
  originalCode?: string;
  responseCode?: number;
  response?: string;
  command?: string;
  message?: string;
}

const isTlsCode = (code: string | undefined) =>
  code !== undefined &&
  (code.startsWith('ERR_TLS') ||
    code.startsWith('ERR_SSL') ||
    code.includes('CERT') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');

function errorCode(error: SmtpError): MailErrorCode {
  const status = error.responseCode ?? 0;
  // 421, 450, 451, 454…: the server is busy, limits the sender or greylists.
  if (status >= 400 && status < 500) return 'temporary';
  if (error.code === 'EABORT' || error.code === 'ETIMEDOUT') return 'timeout';
  if (error.code === 'EDNS') return 'dns_failed';
  if (error.code === 'ETLS' || isTlsCode(error.originalCode) || isTlsCode(error.code)) {
    return 'tls_failed';
  }
  // 530 and 535 can come at any command: log in first, or the login is not accepted.
  if (error.code === 'EAUTH' || status === 530 || status === 535) return 'auth_failed';
  if (error.code === 'EENVELOPE' || error.code === 'EMESSAGE') {
    if (status < 500) return 'server_error';
    if (error.command === 'MAIL FROM') return 'sender_rejected';
    return error.command === 'RCPT TO' ? 'recipient_rejected' : 'message_rejected';
  }
  if (error.code === 'EPROTOCOL' || status >= 500) return 'server_error';
  return 'connection_failed';
}

/** One line of at most 300 characters, with every secret replaced in whatever case. */
export function safeDetail(
  text: string | null | undefined,
  secrets: readonly (string | null | undefined)[],
): string | null {
  if (!text) return null;
  let line = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString('base64'),
    ]) {
      line = line.replace(new RegExp(RegExp.escape(form), 'gi'), '…');
    }
  }
  line = line.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  const characters = [...line];
  return characters.length > 300 ? `${characters.slice(0, 299).join('')}…` : line || null;
}

/** Sends a mail; never throws. Null when the server accepted it. */
export async function sendMail(
  smtp: SmtpCredentials,
  mail: OutgoingMail,
  options: SendOptions,
): Promise<MailFailure | null> {
  const to = mailAddress(mail.to);
  if (!to) return mailFailure('invalid_address');
  const from = mailAddress(smtp.fromAddress);
  if (!from) return mailFailure('sender_rejected');
  const replyTo = mail.replyTo ? mailAddress(mail.replyTo) : null;
  const secure = smtp.security === 'tls';
  const signal = AbortSignal.timeout(options.timeoutMs);
  const transport = createTransport({
    host: smtp.host,
    port: smtp.port,
    secure,
    requireTLS: smtp.security === 'starttls',
    ignoreTLS: smtp.security === 'none',
    tls: { rejectUnauthorized: true, ...(options.ca && { ca: options.ca }) },
    ...(smtp.username && {
      auth: { user: smtp.username, pass: smtp.password ?? '' },
      // Without it a server that does not offer a login would be sent to without one.
      forceAuth: true,
    }),
    ...(options.hostname?.includes('.') && { name: options.hostname }),
    connectionTimeout: options.timeoutMs,
    greetingTimeout: options.timeoutMs,
    socketTimeout: options.timeoutMs,
    dnsTimeout: options.timeoutMs,
    // Mails are text made here: the library never reads a file or a URL.
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
  });
  try {
    await transport.sendMail({
      envelope: { from, to: [to] },
      from: { name: SENDER_NAME, address: from },
      to: { name: '', address: to },
      ...(replyTo && { replyTo: { name: '', address: replyTo } }),
      subject: headerText(mail.subject),
      text: mail.text,
      html: mail.html,
      messageId: `<${mail.id}@${from.slice(from.lastIndexOf('@') + 1)}>`,
      headers: { 'Auto-Submitted': 'auto-generated' },
      xMailer: false,
      signal,
    });
    return null;
  } catch (cause) {
    const error = cause as SmtpError;
    const code = errorCode(error);
    const login = smtp.password ? `\0${smtp.username}\0${smtp.password}` : null;
    return mailFailure(
      code,
      safeDetail(error.response ?? error.message, [
        ...(mail.secrets ?? []),
        login,
        smtp.password,
        // A visitor's address, which must not outlive the inquiry in the log (docs/adr/0046).
        mail.replyTo,
        replyTo,
      ]),
    );
  } finally {
    transport.close();
  }
}
