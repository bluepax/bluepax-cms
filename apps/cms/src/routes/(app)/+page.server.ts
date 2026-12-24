import { dashboard } from '#lib/server/dashboard.ts';
import { requireUser } from '#lib/server/guard.ts';
import { activeModules, instanceSettings } from '#lib/server/instance.ts';
import { registry } from '#lib/server/modules.ts';
import { insightsCards } from '#lib/server/modules/insights/cards.ts';
import { backupsDir, getDatabase, getJobs, uploadsDir } from '#lib/server/runtime.ts';
import { systemStatus } from '#lib/server/system/status.ts';
import type { PageServerLoad } from './$types';

// The admin home (chapter 5, "仪表盘"; docs/adr/0050): read only, nothing is written here.
export const load: PageServerLoad = async ({ locals }) => {
  const user = requireUser(locals);
  const db = getDatabase();
  const [settings, active] = await Promise.all([instanceSettings(db), activeModules(db, registry)]);
  return {
    dashboard: await dashboard({
      db,
      user,
      active,
      siteType: settings.site.type,
      timeZone: settings.site.timezone,
      languages: settings.languages.content,
      primary: settings.languages.primary,
      // The same checks as the about page; asked for admins only.
      systemStatus: () =>
        systemStatus({
          db,
          jobs: getJobs(),
          registry,
          uploadsDir: uploadsDir(),
          backupsDir: backupsDir(),
          build: __BLUEPAX_BUILD_INFO__,
        }),
      // The dashboards' cards for the default country, as their panels open (docs/adr/0061).
      insights: ({ manage, now }) =>
        insightsCards(db, { country: settings.insights.defaultCountry, manage, now }),
    }),
  };
};
