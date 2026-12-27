import { defineModule } from '@bluepax/core';
import { insightsConfigSchema } from '@bluepax/presets';
import { INSIGHTS_MANAGE, INSIGHTS_VIEW } from './settings.ts';

// insights module (chapter 4; chapter 14, "看板"; docs/adr/0054, 0055), optional, new in 1.1:
// the SEO and GEO dashboards. Whoever may view them sees every panel; the settings tab (the
// default country, the Google account authorization and its two data sources, the AI referral
// sources, the monitoring engines, the competitors and the cost limit) is for admins only.
// The pages read local tables only: the 404 log, the revisions and the tables its workers
// fill. While it is off the menu entry, the
// pages, its jobs and its system-status check are gone and everything stored stays.
export const insightsModule = defineModule({
  id: 'insights',
  version: '1.1.0',
  // The technical health panel reads the 404 log of `seo` and the publications of pages and
  // posts; the brand terms and the time zone are the site's.
  dependsOn: ['pages', 'posts', 'seo', 'site'],
  // The scans of the live content (docs/adr/0056).
  migrations: 'insights',
  permissions: [
    { name: INSIGHTS_VIEW, kind: 'content' },
    { name: INSIGHTS_MANAGE, kind: 'settings' },
  ],
  menu: [{ label: 'nav_insights', href: '/insights', permission: INSIGHTS_VIEW }],
  settings: { insights: insightsConfigSchema.parse(undefined) },
});
