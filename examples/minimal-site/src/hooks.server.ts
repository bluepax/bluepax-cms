import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { htmlLang } from '#lib/format.ts';
import { cmsOrigin, reportNotFound } from '#lib/server/cms.ts';
import { createNonce, trackingOutput, type TrackingOutput } from '#lib/server/tracking.ts';

/**
 * Pages render on the server only (no client JavaScript, see +layout.server.ts), so without
 * tracking the policy allows no scripts but the site's own files; JSON-LD is a data block, not
 * a script, and is not affected. Media come from the CMS or from R2 (`/site` names both
 * prefixes: with R2 as the origin, files not synced there yet and SVGs still come from the CMS).
 *
 * With tracking code from the CMS, scripts carrying this response's nonce may run, and
 * scripts, images, connections and frames may also use the hosts listed in the CMS ("追踪 →
 * 前台 CSP 域名"; GTM's own host is among them once a container ID is set). Inline scripts
 * without the nonce and hosts that are not listed stay blocked.
 */
function contentSecurityPolicy(
  locals: App.Locals,
  tracking: TrackingOutput | null,
  nonce: string,
): string {
  const sources = ["'self'", 'data:', cmsOrigin(), ...(locals.mediaOrigins ?? [])].filter(Boolean);
  const media = [...new Set(sources)].join(' ');
  const allowed = tracking ? tracking.sources.map((source) => ` ${source}`).join('') : '';
  return [
    "default-src 'self'",
    tracking ? `script-src 'self' 'nonce-${nonce}'${allowed}` : "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${[...new Set([...sources, ...(tracking?.sources ?? [])])].join(' ')}`,
    `media-src ${media}`,
    ...(tracking ? [`connect-src 'self'${allowed}`] : []),
    ...(tracking && tracking.sources.length > 0 ? [`frame-src${allowed}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

// Where app.html takes the tracking code. Text from the CMS is escaped when it is rendered, so
// content cannot write these comments itself.
const HEAD_MARK = '<!--tracking:head-->';
const BODY_MARK = '<!--tracking:body-->';

export const handle: Handle = async ({ event, resolve }) => {
  const nonce = createNonce();
  let tracking: TrackingOutput | null = null;
  let response = await resolve(event, {
    // The loads, which run before the page is rendered, say the language (see app.d.ts) and
    // hand over the tracking settings.
    transformPageChunk: ({ html }) => {
      const language = event.locals.contentLanguage ?? event.locals.layoutLanguage;
      // Previews are for editors, not visitors: no tracking there.
      tracking =
        event.route.id === '/preview' ? null : trackingOutput(event.locals.tracking, nonce);
      // Replacement functions: `$&` and the like in the code must stay as they are.
      return html
        .replace('%lang%', htmlLang(language?.lang))
        .replace('%dir%', language?.dir === 'rtl' ? 'rtl' : 'ltr')
        .replace(HEAD_MARK, () => tracking?.head ?? '')
        .replace(BODY_MARK, () => tracking?.body ?? '');
    },
  });
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': contentSecurityPolicy(event.locals, tracking, nonce),
  };
  // Previews are never cached or indexed (chapter 6, checklist step 5), error pages included.
  if (event.route.id === '/preview') {
    headers['Cache-Control'] = 'no-store';
    headers['X-Robots-Tag'] = 'noindex, nofollow';
  }
  // Search results are per visitor and no page for search engines (docs/adr/0024).
  if (event.route.id === '/search') {
    headers['Cache-Control'] = 'private, no-store';
    headers['X-Robots-Tag'] = 'noindex';
  }
  // While the CMS is unreachable and nothing is cached: 503 with Retry-After (step 7).
  if (response.status === 503) headers['Retry-After'] = String(event.locals.retryAfter ?? 30);
  // 404s go to the CMS's 404 log (step 6); previews and the webhook are not visitors' pages.
  if (
    response.status === 404 &&
    event.request.method === 'GET' &&
    event.route.id !== '/preview' &&
    !event.url.pathname.startsWith('/api/')
  ) {
    reportNotFound(event.request, event.url);
  }
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  } catch {
    // Some responses (e.g. redirects) have immutable headers; copy them into a new response.
    response = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  }
  return response;
};

/** Unexpected errors are logged; the visitor sees SvelteKit's default "Internal Error". */
export const handleError: HandleServerError = ({ kind, error }) => {
  if (kind === 'unknown') console.error(error);
};
