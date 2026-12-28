// Whether a content scan is waiting or running (docs/adr/0056, 0062): what a content panel
// asks every two seconds while one is. One small query instead of the whole dashboard, which
// is read again once, when the scan has ended. For whoever may view the dashboards.
import { json } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { scanRunning } from '#lib/server/modules/insights/content-scans.ts';
import { INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  requirePermission(locals, INSIGHTS_VIEW);
  return json(
    { running: await scanRunning(getDatabase()) },
    { headers: { 'cache-control': 'no-store' } },
  );
};
