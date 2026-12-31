/**
 * A date in UTC, e.g. `November 25, 2026`. The server says UTC to everybody; the browser writes
 * the visitor's own time over it (static/local-time.js).
 */
export function formatDate(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(iso),
  );
}

/** Date and time in UTC with the zone's name, e.g. `Nov 25, 2026, 11:30:00 PM UTC`. */
export function formatDateTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(iso));
}

/** A BCP 47 tag that is safe to write into the `lang` attribute, else the fallback. */
export function htmlLang(value: string | undefined, fallback = 'en'): string {
  if (!value || value.length > 35) return fallback;
  for (const c of value) {
    const ok =
      (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-';
    if (!ok) return fallback;
  }
  return value;
}

/** `?page=` of a list: 1 when missing, null when it is not a page number. */
export function pageParam(url: URL): number | null {
  const value = url.searchParams.get('page');
  if (value === null) return 1;
  if (value === '' || value.length > 5 || ![...value].every((c) => c >= '0' && c <= '9'))
    return null;
  const page = Number(value);
  return page >= 1 && page <= 10_000 ? page : null;
}
