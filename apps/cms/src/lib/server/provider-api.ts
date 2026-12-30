// What calls to the APIs of model providers have in common, whoever makes them: citation
// monitoring's engines (modules/insights/geo-engines.ts; docs/adr/0060) and the providers of
// AI writing and translation (modules/ai/adapters.ts; docs/adr/0074). The providers use
// different shapes for the same things, so answers are read defensively — a field that is
// missing or of another type becomes its neutral value — and refusals are sorted by status
// and by every string that could carry the reason.

/** The version of Anthropic's API every call names (`anthropic-version`). */
export const ANTHROPIC_VERSION = '2026-10-21';

export type Json = Record<string, unknown>;
export const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
export const list = (value: unknown): Json[] =>
  Array.isArray(value)
    ? value.filter((v): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v))
    : [];
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');
export const count = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/**
 * Why a provider gave no answer. `auth_failed`: the key is not accepted. `billing`: no credit,
 * or a spending limit set at the provider. `permission_denied`: the key may not do this.
 * `model_not_found`: no such model for this key. `rate_limited`: too many calls right now.
 * `unavailable`: a 5xx or the provider is overloaded. `timeout`: no answer in time — the
 * provider may have worked on it and billed it. `unreachable`: no connection at all.
 * `invalid_request`: the provider refuses the request as it is written. `invalid_response`:
 * an answer that is not what the API documents. `no_answer`: a proper response without any
 * text (a refusal, an empty answer).
 */
export type ProviderError =
  | 'auth_failed'
  | 'billing'
  | 'permission_denied'
  | 'model_not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'unreachable'
  | 'invalid_request'
  | 'invalid_response'
  | 'no_answer';

/** Errors the next call with the same key and model would meet again. */
export const PROVIDER_FINAL_ERRORS: ReadonlySet<ProviderError> = new Set([
  'auth_failed',
  'billing',
  'permission_denied',
  'model_not_found',
  'invalid_request',
]);

/** Errors worth one more try a moment later. */
export const PROVIDER_RETRY_ERRORS: ReadonlySet<ProviderError> = new Set([
  'rate_limited',
  'unavailable',
]);

/**
 * Sorts a refusal by its status and by what the body names: the providers use different
 * shapes (`error.code`, `error.type`, `error.status`, `error.details[].reason`), so every
 * string that could carry the reason is looked at.
 */
export function providerErrorOf(status: number, body: unknown): ProviderError {
  const error = object(object(body).error);
  const details = list(error.details)
    .map((d) => text(d.reason))
    .concat(text(object(error.details).error_code));
  const said = [error.code, error.type, error.status, error.message, ...details]
    .map((v) => (typeof v === 'string' ? v : ''))
    .join(' ')
    .toLowerCase();
  const money = /insufficient_quota|credit|spend_limit|usage_limit|billing|payment|prepay/.test(
    said,
  );
  const badKey = /api_key_invalid|invalid_api_key|api key not valid|incorrect api key/.test(said);
  if (status === 401) return 'auth_failed';
  if (status === 402) return 'billing';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'model_not_found';
  if (status === 429) return money ? 'billing' : 'rate_limited';
  // 422 is DeepSeek's "invalid parameters": the request is refused as it is written.
  if (status === 400 || status === 422) {
    if (badKey) return 'auth_failed';
    if (money) return 'billing';
    return /model_not_found|unknown model|model .*not (found|exist)/.test(said)
      ? 'model_not_found'
      : 'invalid_request';
  }
  if (status === 408 || status >= 500) return 'unavailable';
  return 'invalid_response';
}

/**
 * Text as PostgreSQL takes it: without the NUL character and without half a surrogate pair
 * (`text` and `jsonb` refuse the one, `jsonb` the other), and at most `max` UTF-16 units
 * long without cutting a pair in two.
 */
export function storable(value: string, max = Number.POSITIVE_INFINITY): string {
  const clean = value.replaceAll('\u0000', '').toWellFormed();
  if (clean.length <= max) return clean;
  const last = clean.charCodeAt(max - 1);
  return clean.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
