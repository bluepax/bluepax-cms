import { cms } from '#lib/server/cms.ts';
import { directionOf, fromCms, siteFor } from '#lib/server/content.ts';
import { noteVisit, withInquiryForm } from '#lib/server/inquiry.ts';
import type { LayoutServerLoad } from './$types';

// Rendered on the server only: no client-side JavaScript of the app (static/local-time.js only
// writes times in the visitor's time zone), so nothing about the CMS or its token
// can reach the browser beyond the HTML itself.
export const csr = false;
// The CMS decides about trailing slashes: `/routes/resolve` answers them with a 301.
export const trailingSlash = 'ignore';

export const load: LayoutServerLoad = async ({ url, fetch, locals, cookies, request, route }) => {
  const first = url.pathname.split('/')[1];
  const site = withInquiryForm(
    await fromCms(siteFor(cms(fetch, url.pathname), first || undefined), locals),
  );
  locals.layoutLanguage = { lang: site.locale, dir: directionOf(site, site.locale) };
  const { baseUrl, localBaseUrl, r2BaseUrl } = site.mediaOrigin;
  locals.mediaOrigins = [baseUrl, localBaseUrl, r2BaseUrl].flatMap((u) =>
    u ? [new URL(u).origin] : [],
  );
  locals.tracking = site.tracking;
  // Where the visitor came from, for the inquiry form only (docs/adr/0045).
  if (site.inquiryForm && request.method === 'GET' && route.id !== '/preview') {
    locals.visitNoted = noteVisit(cookies, request, url);
  }
  return { site };
};
