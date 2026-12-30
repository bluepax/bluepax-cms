import { visibleKinds } from '#lib/server/dashboard.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { activeModules, instanceSettings } from '#lib/server/instance.ts';
import { registry } from '#lib/server/modules.ts';
import {
  CONTENT_SCAN_DEPENDENCY,
  panelReport,
  scanAction,
} from '#lib/server/modules/insights/content-actions.ts';
import { redirectHitsHealth } from '#lib/server/modules/insights/crawler-stats.ts';
import {
  indexingReport,
  opportunities,
  searchPerformance,
} from '#lib/server/modules/insights/gsc-report.ts';
import { trafficReport } from '#lib/server/modules/insights/ga4-report.ts';
import { notFoundHealth, publishingHealth } from '#lib/server/modules/insights/health.ts';
import {
  INSIGHTS_MANAGE,
  INSIGHTS_VIEW,
  insightsRange,
} from '#lib/server/modules/insights/settings.ts';
import { topicHandover } from '#lib/server/modules/ai/writing.ts';
import { POSTS_EDIT } from '#lib/server/modules/posts/manifest.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT } from '#lib/server/seo-actions.ts';
import { COUNTRY_CODES } from '@bluepax/presets';
import { OTHER_COUNTRIES } from '#lib/server/modules/insights/countries.ts';
import type { Actions, PageServerLoad } from './$types';

/**
 * The country the search panels are asked for (`?country=`): `all`, a country code, or —
 * for anything else — the dashboards' default country.
 */
function searchCountry(url: URL, fallback: string): string {
  const asked = url.searchParams.get('country');
  if (asked === 'all') return '';
  if (asked && (COUNTRY_CODES.includes(asked) || OTHER_COUNTRIES.includes(asked))) return asked;
  return fallback;
}

// The SEO dashboard (chapter 14; docs/adr/0055): read only, from local tables.
export const load: PageServerLoad = async ({ locals, url, depends }) => {
  const user = requirePermission(locals, INSIGHTS_VIEW);
  depends(CONTENT_SCAN_DEPENDENCY);
  const db = getDatabase();
  const days = insightsRange(url);
  const [settings, active] = await Promise.all([instanceSettings(db), activeModules(db, registry)]);
  const [notFound, redirectHits, publishing] = await Promise.all([
    notFoundHealth(db, days),
    redirectHitsHealth(db, days),
    publishingHealth({
      db,
      active,
      editable: visibleKinds(user, active),
      timeZone: settings.site.timezone,
      languages: settings.languages.content,
      days,
    }),
  ]);
  // The three Search Console panels read the local copy of the daily sync (docs/adr/0058).
  const country = searchCountry(url, settings.insights.defaultCountry);
  const [search, opportunity, indexing] = await Promise.all([
    searchPerformance(db, { days, country }),
    opportunities(db, { days, country, brandTerms: settings.site.brandTerms }),
    indexingReport(db),
  ]);
  return {
    // The traffic panel reads the local copy of the GA4 sync (docs/adr/0059).
    traffic: await trafficReport(db, { days }),
    postsEditable: active.has('posts') && can(user, POSTS_EDIT),
    search,
    opportunities: opportunity,
    // "Turn into a topic", for those who may use AI while that module is on (docs/adr/0079).
    topics: (await topicHandover(db, user))?.opportunity ?? null,
    indexing,
    defaultCountry: settings.insights.defaultCountry,
    // Where the data source is set up, for those who may.
    sourceSettings: can(user, INSIGHTS_MANAGE) ? '/insights/settings' : null,
    content: await panelReport({ locals }, 'audit', days, { settings, active }),
    notFound,
    publishing,
    // The 404 log itself is on the SEO pages, for those who may open them.
    notFoundLog: can(user, SEO_EDIT) ? `/seo/not-found?days=${days}` : null,
    redirectHits,
    // The redirect table too.
    redirectTable: can(user, SEO_EDIT) ? '/seo/redirects?status=301' : null,
  };
};

// "Scan again" of the content audit (docs/adr/0056).
export const actions: Actions = { scan: scanAction };
