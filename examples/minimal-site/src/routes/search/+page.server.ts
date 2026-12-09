import { isCmsError } from '@bluepax/cms-client';
import { cms } from '#lib/server/cms.ts';
import { cmsFailure, directionOf, fromCms, siteFor } from '#lib/server/content.ts';
import type { PageServerLoad } from './$types';

const RESULTS_PER_PAGE = 10;

// The site search: `/search?q=…&locale=…&page=…` (docs/adr/0024), one path segment that no route
// template uses (they all start with the language), like /preview. hooks.server.ts answers it
// with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`.
export const load: PageServerLoad = async ({ url, fetch, locals }) => {
  const client = cms(fetch);
  // An unknown language falls back to the primary one.
  const site = await fromCms(siteFor(client, url.searchParams.get('locale') || undefined), locals);
  locals.contentLanguage = { lang: site.locale, dir: directionOf(site, site.locale) };
  const q = (url.searchParams.get('q') ?? '').trim();
  const value = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,3}$/.test(value) ? Number(value) : 1;
  // The language switcher keeps the query.
  const alternates = Object.fromEntries(
    site.languages.content.map((language) => [
      language.code,
      `/search?${new URLSearchParams({ q, locale: language.code })}`,
    ]),
  );
  const base = { site, alternates, q, results: null, problem: null };
  if (!q) return base;
  try {
    const results = await client.search({
      q,
      locale: site.locale,
      page,
      pageSize: RESULTS_PER_PAGE,
    });
    return { ...base, results };
  } catch (cause) {
    // The CMS refuses queries that are too long; the form's maxlength only counts characters.
    if (isCmsError(cause) && (cause.code === 'query_too_long' || cause.code === 'invalid_query')) {
      return { ...base, problem: cause.code };
    }
    cmsFailure(cause, locals);
  }
};
