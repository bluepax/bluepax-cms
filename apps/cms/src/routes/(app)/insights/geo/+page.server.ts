import { requirePermission } from '#lib/server/guard.ts';
import { INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import type { PageServerLoad } from './$types';

// The GEO dashboard (chapter 14; docs/adr/0055). Its four panels arrive with the later 1.1
// features; the page checks the permission itself, like every page of the module.
export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, INSIGHTS_VIEW);
  return {};
};
