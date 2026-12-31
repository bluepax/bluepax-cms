import { deliveryContext } from '#lib/server/delivery/context.ts';
import { sitemapAddresses } from '#lib/server/delivery/seo-data.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { registry } from '#lib/server/modules.ts';
import {
  CONTENT_SCAN_DEPENDENCY,
  panelReport,
  scanAction,
} from '#lib/server/modules/insights/content-actions.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { aiReferralReport } from '#lib/server/modules/insights/ga4-report.ts';
import { topicHandover } from '#lib/server/modules/ai/writing.ts';
import { citationReport } from '#lib/server/modules/insights/geo-report.ts';
import { crawlerReport } from '#lib/server/modules/insights/crawler-stats.ts';
import {
  INSIGHTS_MANAGE,
  INSIGHTS_VIEW,
  insightsRange,
} from '#lib/server/modules/insights/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase, getStorage } from '#lib/server/runtime.ts';
import { SEO_MANAGE } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// The GEO dashboard (chapter 14; docs/adr/0055, 0056, 0057): the visits of crawlers the
// frontend reports, content readiness from the content scan, the AI referrals from GA4 and
// citation monitoring from its own runs (docs/adr/0060). The page checks the permission itself,
// like every page of the module.
export const load: PageServerLoad = async ({ locals, url, depends }) => {
  const user = requirePermission(locals, INSIGHTS_VIEW);
  depends(CONTENT_SCAN_DEPENDENCY);
  const db = getDatabase();
  const days = insightsRange(url);
  const crawlers = await crawlerReport(db, {
    days,
    // What the sitemap lists right now, as the Delivery API would answer it.
    sitemap: async () =>
      sitemapAddresses(
        await deliveryContext({ db, storage: getStorage(), origin: url.origin, registry }),
      ),
  });
  const { insights } = await instanceSettings(db);
  return {
    // The AI referral panel reads the local copy of the GA4 sync (docs/adr/0059).
    aiReferrals: await aiReferralReport(db, { days, added: insights.aiSources }),
    // What the monitoring engines answered, from the local tables (docs/adr/0060).
    citations: await citationReport(db, { days, manage: can(user, INSIGHTS_MANAGE) }),
    // "Turn into a topic", for those who may use AI while that module is on (docs/adr/0079).
    topics: (await topicHandover(db, user))?.question ?? null,
    sourceSettings: can(user, INSIGHTS_MANAGE) ? '/insights/settings' : null,
    content: await panelReport({ locals }, 'readiness', days),
    crawlers,
    // The single visits carry the reported addresses: for those who manage the dashboards.
    visits: can(user, INSIGHTS_MANAGE) ? '/insights/geo/visits' : null,
    // The list of crawlers belongs to the SEO settings.
    crawlerList: can(user, SEO_MANAGE) ? '/seo/crawlers' : null,
  };
};

export const actions: Actions = { scan: scanAction };
