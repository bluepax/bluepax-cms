import { visibleKinds } from '#lib/server/dashboard.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { activeModules, instanceSettings } from '#lib/server/instance.ts';
import { registry } from '#lib/server/modules.ts';
import { notFoundHealth, publishingHealth } from '#lib/server/modules/insights/health.ts';
import { INSIGHTS_VIEW, insightsRange } from '#lib/server/modules/insights/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT } from '#lib/server/seo-actions.ts';
import type { PageServerLoad } from './$types';

// The SEO dashboard (chapter 14; docs/adr/0055): read only, from local tables.
export const load: PageServerLoad = async ({ locals, url }) => {
  const user = requirePermission(locals, INSIGHTS_VIEW);
  const db = getDatabase();
  const days = insightsRange(url);
  const [settings, active] = await Promise.all([instanceSettings(db), activeModules(db, registry)]);
  const [notFound, publishing] = await Promise.all([
    notFoundHealth(db, days),
    publishingHealth({
      db,
      active,
      editable: visibleKinds(user, active),
      timeZone: settings.site.timezone,
      languages: settings.languages.content,
      days,
    }),
  ]);
  return {
    notFound,
    publishing,
    // The 404 log itself is on the SEO pages, for those who may open them.
    notFoundLog: can(user, SEO_EDIT) ? `/seo/not-found?days=${days}` : null,
  };
};
