// Client-side helpers of the inquiries pages (docs/adr/0044).
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';

type Status = 'new' | 'in_progress' | 'done' | 'spam';

export const INQUIRY_STATUS_TEXT: Record<Status, () => string> = {
  new: m.inquiries_status_new,
  in_progress: m.inquiries_status_in_progress,
  done: m.inquiries_status_done,
  spam: m.inquiries_status_spam,
};

export function inquiryStatusClass(status: Status): string {
  switch (status) {
    case 'new':
      return 'bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200';
    case 'in_progress':
      return 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200';
    case 'done':
      return 'bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-200';
    case 'spam':
      return 'bg-muted text-muted-foreground';
  }
}

export const FIELD_TYPE_TEXT: Record<string, () => string> = {
  text: m.inquiries_field_type_text,
  textarea: m.inquiries_field_type_textarea,
  number: m.inquiries_field_type_number,
  date: m.inquiries_field_type_date,
  dateRange: m.inquiries_field_type_date_range,
  select: m.inquiries_field_type_select,
  multiSelect: m.inquiries_field_type_multi_select,
  country: m.inquiries_field_type_country,
};

/** A country's name in the language of the admin; the code when it has none. */
export function countryName(code: string): string {
  if (!code) return '';
  try {
    return new Intl.DisplayNames([getLocale()], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** Name of a business type by key; the key itself once the type is gone. */
export function businessTypeName(
  types: readonly { key: string; name: Record<string, string> }[],
  key: string,
  primary: string,
): string {
  const type = types.find((entry) => entry.key === key);
  return type?.name[primary] ?? key;
}

/** Why a form definition service refused, for the notice of a form. */
export function inquiriesReason(
  reason: string,
  details: Record<string, unknown>,
): string | undefined {
  const keys = Array.isArray(details.keys) ? details.keys.join(m.list_separator()) : '';
  switch (reason) {
    case 'changed_since':
      return m.inquiries_error_changed_since();
    case 'type_in_use':
      return m.inquiries_error_type_in_use({ keys });
    case 'type_in_field':
      return m.inquiries_error_type_in_field({ keys });
    case 'option_in_use':
      return m.inquiries_error_option_in_use({ keys });
    case 'field_in_use':
      return m.inquiries_error_field_in_use();
    case 'in_rule':
      return m.inquiries_error_in_rule({ keys });
    case 'bad_address':
      return m.inquiries_error_bad_address({ address: String(details.address ?? '') });
    case 'no_recipient':
      return m.inquiries_error_no_recipient();
    case 'too_many_rules':
      return m.inquiries_error_too_many_rules();
    case 'fields_by_type':
      return m.inquiries_error_fields_by_type();
    case 'key_taken':
      return m.inquiries_error_key_taken();
    case 'too_many':
      return m.inquiries_error_too_many();
    case 'limit':
      return m.inquiries_error_limit({ max: WEBHOOK_LIMIT });
    case 'url_invalid':
      return m.inquiries_error_url_invalid();
    case 'not_official':
      return m.inquiries_error_not_official();
    case 'not_resendable':
      return m.inquiries_error_not_resendable();
    default:
      return undefined;
  }
}

/** At most this many push addresses (docs/adr/0048); the server holds the same number. */
export const WEBHOOK_LIMIT = 10;

export const WEBHOOK_TEMPLATES = ['generic', 'feishu', 'dingtalk', 'wecom', 'slack'] as const;
export type WebhookTemplate = (typeof WEBHOOK_TEMPLATES)[number];

export const WEBHOOK_TEMPLATE_TEXT: Record<WebhookTemplate, () => string> = {
  generic: m.inquiries_webhook_template_generic,
  feishu: m.inquiries_webhook_template_feishu,
  dingtalk: m.inquiries_webhook_template_dingtalk,
  wecom: m.inquiries_webhook_template_wecom,
  slack: m.inquiries_webhook_template_slack,
};

export const WEBHOOK_URL_HINT: Record<WebhookTemplate, () => string> = {
  generic: m.inquiries_webhook_url_hint_generic,
  feishu: m.inquiries_webhook_url_hint_feishu,
  dingtalk: m.inquiries_webhook_url_hint_dingtalk,
  wecom: m.inquiries_webhook_url_hint_wecom,
  slack: m.inquiries_webhook_url_hint_slack,
};

const PUSH_ERROR_TEXT: Record<string, () => string> = {
  invalid_url: m.inquiries_push_error_invalid_url,
  address_not_allowed: m.inquiries_push_error_address_not_allowed,
  dns_failed: m.inquiries_push_error_dns_failed,
  connection_failed: m.inquiries_push_error_connection_failed,
  tls_failed: m.inquiries_push_error_tls_failed,
  timeout: m.inquiries_push_error_timeout,
  redirect: m.inquiries_push_error_redirect,
  http_status: m.inquiries_push_error_http_status,
  rate_limited: m.inquiries_push_error_rate_limited,
  platform_busy: m.inquiries_push_error_platform_busy,
  platform_error: m.inquiries_push_error_platform_error,
  target_gone: m.inquiries_push_error_target_gone,
  signature_rejected: m.inquiries_push_error_signature_rejected,
  keyword_rejected: m.inquiries_push_error_keyword_rejected,
  ip_rejected: m.inquiries_push_error_ip_rejected,
  security_rejected: m.inquiries_push_error_security_rejected,
  content_rejected: m.inquiries_push_error_content_rejected,
  webhook_deleted: m.inquiries_push_error_webhook_deleted,
  webhook_disabled: m.inquiries_push_error_webhook_disabled,
  inquiry_gone: m.inquiries_push_error_inquiry_gone,
  module_off: m.inquiries_push_error_module_off,
  abandoned: m.inquiries_push_error_abandoned,
};

/** Why a push failed, in words; an unknown code as it is. */
export const pushErrorText = (code: string): string => PUSH_ERROR_TEXT[code]?.() ?? code;
