// Tells the server the browser's own time zone in a cookie (docs/adr/0084), so that pages of an
// account on automatic are rendered in it. The script in app.html does the same when a page is
// opened; this is for a page that stays open. It is the zone of the device; no address is looked
// up and no location is asked for.
import { TIME_ZONE_COOKIE } from './time.ts';

const YEAR = 365 * 24 * 60 * 60;

/** Writes the cookie; whether the server had another zone, or none, until now. */
export function reportTimeZone(): boolean {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!zone) return false;
  const entry = `${TIME_ZONE_COOKIE}=${encodeURIComponent(zone)}`;
  if (document.cookie.split('; ').includes(entry)) return false;
  const secure = location.protocol === 'https:' ? '; secure' : '';
  document.cookie = `${entry}; path=/; max-age=${YEAR}; samesite=lax${secure}`;
  // Refused (cookies are off): saying "changed" would reload the page data on every visit.
  return document.cookie.split('; ').includes(entry);
}
