import {
  CONTENT_SCAN_DEPENDENCY,
  panelReport,
  scanAction,
} from '#lib/server/modules/insights/content-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { INSIGHTS_VIEW, insightsRange } from '#lib/server/modules/insights/settings.ts';
import type { Actions, PageServerLoad } from './$types';

// The GEO dashboard (chapter 14; docs/adr/0055, 0056): content readiness comes from the content
// scan; the other three panels arrive with the later 1.1 features. The page checks the
// permission itself, like every page of the module.
export const load: PageServerLoad = async ({ locals, url, depends }) => {
  requirePermission(locals, INSIGHTS_VIEW);
  depends(CONTENT_SCAN_DEPENDENCY);
  return { content: await panelReport({ locals }, 'readiness', insightsRange(url)) };
};

export const actions: Actions = { scan: scanAction };
