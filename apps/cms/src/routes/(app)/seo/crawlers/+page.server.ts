import { requirePermission } from '#lib/server/guard.ts';
import { activeModules } from '#lib/server/instance.ts';
import { registry } from '#lib/server/modules.ts';
import { BUILT_IN_RANGES_DATE } from '#lib/server/modules/seo/crawler-ranges.ts';
import {
  isBlockable,
  isCountable,
  listCrawlers,
  MAX_CUSTOM_CRAWLERS,
  refreshCrawlerRanges,
  saveCrawlerTicks,
} from '#lib/server/modules/seo/crawlers.ts';
import { all } from '#lib/server/modules/site/forms.ts';
import { crawlerRangesEndpointOverride, getDatabase } from '#lib/server/runtime.ts';
import { SEO_MANAGE, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// The list of crawlers (chapter 14, "AI 爬虫统计"; docs/adr/0057): one list behind robots.txt
// and the crawler statistics. Admin only (chapter 28), like robots itself.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, SEO_MANAGE);
  const db = getDatabase();
  const [crawlers, active] = await Promise.all([listCrawlers(db), activeModules(db, registry)]);
  return {
    // The ranges themselves stay on the server: the page shows how many there are.
    crawlers: crawlers.map(({ ranges, ...crawler }) => ({
      ...crawler,
      rangesCount: ranges?.length ?? 0,
      blockable: isBlockable(crawler),
      countable: isCountable(crawler),
    })),
    custom: crawlers.filter((crawler) => !crawler.builtin).length,
    maxCustom: MAX_CUSTOM_CRAWLERS,
    shippedOn: BUILT_IN_RANGES_DATE,
    // Visits are stored, and the ranges read daily, only while the dashboards are on.
    counting: active.has('insights'),
  };
};

export const actions: Actions = {
  save: (event) =>
    seoAction(event, SEO_MANAGE, 'save', (form, actor) =>
      saveCrawlerTicks(
        getDatabase(),
        { tracked: all(form, 'tracked'), blocked: all(form, 'blocked') },
        actor,
      ),
    ),
  // Reads every file of ranges now instead of waiting for the worker's daily read.
  refresh: (event) =>
    seoAction(event, SEO_MANAGE, 'refresh', async () => {
      const read = await refreshCrawlerRanges(getDatabase(), {
        force: true,
        endpoint: crawlerRangesEndpointOverride(),
      });
      // Not `failed`: that key marks a form that was refused.
      return { updated: read.updated, failedFiles: read.failed };
    }),
};
