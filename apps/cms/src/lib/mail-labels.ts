// Names of mail kinds, states and errors in the mail log (docs/adr/0043).
import { m } from '#lib/paraglide/messages.js';

const kinds: Record<string, () => string> = {
  test: m.mail_kind_test,
  password_reset: m.mail_kind_password_reset,
  password_changed: m.mail_kind_password_changed,
  inquiry_received: m.mail_kind_inquiry_received,
  inquiry_assigned: m.mail_kind_inquiry_assigned,
};
const states: Record<string, () => string> = {
  pending: m.mail_state_pending,
  retrying: m.mail_state_retrying,
  sent: m.mail_state_sent,
  failed: m.mail_state_failed,
};
const errors: Record<string, () => string> = {
  not_configured: m.mail_error_not_configured,
  invalid_address: m.mail_error_invalid_address,
  expired: m.mail_error_expired,
  dns_failed: m.mail_error_dns_failed,
  connection_failed: m.mail_error_connection_failed,
  timeout: m.mail_error_timeout,
  tls_failed: m.mail_error_tls_failed,
  auth_failed: m.mail_error_auth_failed,
  sender_rejected: m.mail_error_sender_rejected,
  recipient_rejected: m.mail_error_recipient_rejected,
  message_rejected: m.mail_error_message_rejected,
  temporary: m.mail_error_temporary,
  server_error: m.mail_error_server_error,
  internal: m.mail_error_internal,
  abandoned: m.mail_error_abandoned,
};

export const mailKindLabel = (kind: string): string => kinds[kind]?.() ?? kind;
export const mailStateLabel = (state: string): string => states[state]?.() ?? state;
export const mailErrorLabel = (code: string): string => errors[code]?.() ?? code;
export const mailStateVariant = (state: string) =>
  state === 'sent' ? 'secondary' : state === 'failed' ? 'destructive' : 'outline';
