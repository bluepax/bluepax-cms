import { requirePermission } from '#lib/server/guard.ts';
import { inquiryStats, STATS_DAYS } from '#lib/server/modules/inquiries/inquiries.ts';
import { INQUIRIES_VIEW } from '#lib/server/modules/inquiries/manifest.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

const DEFAULT_DAYS = 30;

// Where inquiries come from and what they ask for, over the last days or over all time.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, INQUIRIES_VIEW);
  const asked = url.searchParams.get('days');
  const days =
    asked === 'all' ? null : (STATS_DAYS.find((d) => String(d) === asked) ?? DEFAULT_DAYS);
  return { days, ranges: [...STATS_DAYS], stats: await inquiryStats(getDatabase(), days) };
};
