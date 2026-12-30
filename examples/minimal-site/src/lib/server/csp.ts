import { TURNSTILE_ORIGIN } from '#lib/inquiry.ts';
import type { TrackingOutput } from '#lib/server/tracking.ts';

/**
 * Pages render on the server only (no client JavaScript, see +layout.server.ts), so without
 * tracking the policy allows no scripts but the site's own files; JSON-LD is a data block, not
 * a script, and is not affected. Media come from the CMS or from R2 (`/site` names both
 * prefixes: with R2 as the origin, files not synced there yet and SVGs still come from the CMS).
 * Only those public prefixes go into the policy, never BLUEPAX_CMS_URL: that is where this
 * server reaches the CMS, which may be an internal address (a container name) visitors have no
 * use for and should not see.
 *
 * With tracking code from the CMS, scripts carrying this response's nonce may run, and
 * scripts, images, connections and frames may also use the hosts listed in the CMS ("追踪 →
 * 前台 CSP 域名"; GTM's own host is among them once a container ID is set). Inline scripts
 * without the nonce and hosts that are not listed stay blocked. The listed hosts count on their
 * own too, without any tracking code: a proxy in front of the site may add a script by itself
 * (Cloudflare Web Analytics comes from static.cloudflareinsights.com).
 *
 * A page whose inquiry form has a Turnstile widget may also load that from Cloudflare.
 */
export function contentSecurityPolicy({
  mediaOrigins = [],
  tracking,
  nonce,
  turnstile,
}: {
  /** Origins of the media prefixes in `/site`; none when the site could not be loaded. */
  mediaOrigins?: string[] | undefined;
  tracking: TrackingOutput | null;
  nonce: string;
  turnstile: boolean;
}): string {
  const sources = ["'self'", 'data:', ...mediaOrigins];
  const media = [...new Set(sources)].join(' ');
  const listed = tracking?.sources ?? [];
  const allowed = listed.map((source) => ` ${source}`).join('');
  const widget = turnstile && !listed.includes(TURNSTILE_ORIGIN) ? ` ${TURNSTILE_ORIGIN}` : '';
  const frames = `${allowed}${widget}`;
  return [
    "default-src 'self'",
    `script-src 'self'${tracking?.head || tracking?.body ? ` 'nonce-${nonce}'` : ''}${frames}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${[...new Set([...sources, ...listed])].join(' ')}`,
    `media-src ${media}`,
    ...(tracking ? [`connect-src 'self'${allowed}`] : []),
    ...(frames ? [`frame-src${frames}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
