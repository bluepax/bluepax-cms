import { DEFAULT_INSIGHTS_RANGE, INSIGHTS_RANGES } from '@bluepax/presets';
import { requirePermission } from '#lib/server/guard.ts';
import {
  INSIGHTS_MANAGE,
  INSIGHTS_VIEW,
  insightsRange,
} from '#lib/server/modules/insights/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import type { LayoutServerLoad } from './$types';

// The insights dashboards (chapter 14, "看板"; docs/adr/0055): whoever may view them sees every
// panel; the settings tab is for admins. Only while the module is on (404 otherwise). Pages
// and actions check again, since actions skip layout loads.
export const load: LayoutServerLoad = ({ locals, url }) => {
  const user = requirePermission(locals, INSIGHTS_VIEW);
  return {
    canManage: can(user, INSIGHTS_MANAGE),
    days: insightsRange(url),
    ranges: [...INSIGHTS_RANGES],
    defaultRange: DEFAULT_INSIGHTS_RANGE,
  };
};
