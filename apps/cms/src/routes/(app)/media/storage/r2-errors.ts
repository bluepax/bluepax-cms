// Texts for the error codes of R2 requests: the connection test's steps (docs/adr/0027) and the
// failed items of the mirror (docs/adr/0029).
import { m } from '#lib/paraglide/messages.js';

const texts: Record<string, () => string> = {
  AccessDenied: m.media_r2_error_AccessDenied,
  SignatureDoesNotMatch: m.media_r2_error_credentials,
  InvalidAccessKeyId: m.media_r2_error_credentials,
  NoSuchBucket: m.media_r2_error_NoSuchBucket,
  network: m.media_r2_error_network,
  timeout: m.media_r2_error_timeout,
  mismatch: m.media_r2_error_mismatch,
  dns_failed: m.media_r2_error_dns_failed,
  address_not_allowed: m.media_r2_error_address_not_allowed,
  tls_failed: m.media_r2_error_tls_failed,
  connection_failed: m.media_r2_error_connection_failed,
  http_404: m.media_r2_error_http_404,
  no_robots_header: m.media_r2_no_robots_header,
  robots_header: m.media_r2_robots_header,
  missing_local: m.media_mirror_error_missing_local,
  checksum_mismatch: m.media_mirror_error_checksum_mismatch,
  size_mismatch: m.media_mirror_error_size_mismatch,
  error: m.media_mirror_error_error,
};

export function r2ErrorText(code: string): string {
  const known = texts[code];
  if (known) return known();
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return m.media_r2_error_http({ status: http[1]! });
  return m.media_r2_error_other({ code });
}
