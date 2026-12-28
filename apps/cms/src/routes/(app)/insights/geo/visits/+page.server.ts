import { requirePermission } from '#lib/server/guard.ts';
import {
  listCrawlerVisits,
  MAX_VISITS_PER_DAY,
  VISITS_KEEP_DAYS,
} from '#lib/server/modules/insights/crawler-stats.ts';
import { INSIGHTS_MANAGE } from '#lib/server/modules/insights/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

// The recent visits of crawlers one by one (chapter 14, "AI 爬虫统计"; docs/adr/0057): with the
// address the frontend reported and why each counts as verified or not. Only for those who
// manage the dashboards, and through no API.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, INSIGHTS_MANAGE);
  const db = getDatabase();
  const verified = url.searchParams.get('verified');
  const crawler = url.searchParams.get('crawler');
  const list = await listCrawlerVisits(db, {
    page: Number(url.searchParams.get('page') ?? '1'),
    crawler: crawler && crawler.length <= 200 ? crawler : null,
    verified: verified === 'yes' ? true : verified === 'no' ? false : null,
  });
  return {
    list,
    filter: {
      crawler: crawler && list.crawlers.includes(crawler) ? crawler : '',
      verified: verified === 'yes' || verified === 'no' ? verified : '',
    },
    keepDays: VISITS_KEEP_DAYS,
    perDay: MAX_VISITS_PER_DAY,
  };
};
