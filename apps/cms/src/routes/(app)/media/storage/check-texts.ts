// Texts of origin checks of the frontend (docs/adr/0031), shared by the storage page's card and
// the full report.
import { m } from '#lib/paraglide/messages.js';

const failures: Record<string, () => string> = {
  no_pages: m.media_check_error_no_pages,
  interrupted: m.media_check_error_interrupted,
  timeout: m.media_check_error_timeout,
  error: m.media_check_error_error,
};

/** Why a check failed. */
export function checkErrorText(code: string | null): string {
  const known = failures[code ?? 'error'];
  return m.media_check_failed({ reason: known ? known() : (code ?? '') });
}

const network: Record<string, () => string> = {
  timeout: m.media_check_net_timeout,
  dns_failed: m.media_check_net_dns_failed,
  address_not_allowed: m.media_check_net_address_not_allowed,
  tls_failed: m.media_check_net_tls_failed,
  connection_failed: m.media_check_net_connection_failed,
  invalid_url: m.media_check_net_invalid_url,
  skipped: m.media_check_net_skipped,
  not_html: m.media_check_page_not_html,
  redirect_foreign: m.media_check_page_redirect_foreign,
  too_many_redirects: m.media_check_page_too_many_redirects,
};

/** Why a page could not be read, or why an address got no answer. */
export function fetchErrorText(code: string): string {
  const known = network[code];
  if (known) return known();
  if (code.startsWith('http_')) return m.media_check_page_http({ status: code.slice(5) });
  return code;
}

const states = {
  queued: m.media_check_state_queued,
  running: m.media_check_state_running,
  done: m.media_check_state_done,
  failed: m.media_check_state_failed,
} as const;

export const checkStateText = (state: keyof typeof states) => states[state]();

/** The two ends a media file can be served from. */
export const endText = (end: 'local' | 'r2') =>
  end === 'r2' ? m.media_origin_r2() : m.media_origin_local();

const problems = {
  mismatch: m.media_check_mismatch,
  unreachable: m.media_check_unreachable,
  stale: m.media_check_stale,
} as const;

export const problemText = (problem: keyof typeof problems) => problems[problem]();

/** Where an address points, as the report lists it. */
export function sourceText(source: 'local' | 'r2' | 'other', proxied: boolean): string {
  if (source === 'local') return m.media_check_local();
  if (source === 'r2') return m.media_check_r2();
  return proxied ? m.media_check_proxied() : m.media_check_other();
}
