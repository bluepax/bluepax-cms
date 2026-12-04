import type { Robots } from '@bluepax/cms-client/contract';
import { robots } from '#lib/server/delivery/seo-data.ts';
import { requirePermission } from '#lib/server/guard.ts';
import {
  AI_CRAWLERS,
  ROBOTS_EXTRA_MAX,
  readSeoData,
  saveRobots,
} from '#lib/server/modules/seo/settings.ts';
import { all, checked, text } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_MANAGE, seoAction, seoPreviewContext } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// robots.txt (docs/adr/0023): whether search engines may index the site, AI crawlers to turn
// away and further rules. Admin only (chapter 12).
export const load: PageServerLoad = async (event) => {
  requirePermission(event.locals, SEO_MANAGE);
  const ctx = await seoPreviewContext(event);
  return {
    robots: await readSeoData(ctx.db, 'seo.robots'),
    preview: ((await robots(ctx)).body as Robots).text,
    crawlers: AI_CRAWLERS,
    max: ROBOTS_EXTRA_MAX,
  };
};

export const actions: Actions = {
  robots: (event) =>
    seoAction(event, SEO_MANAGE, 'robots', async (form, actor) => {
      await saveRobots(
        getDatabase(),
        {
          index: checked(form, 'index'),
          blockedAiCrawlers: all(form, 'blockedAiCrawlers'),
          extra: text(form, 'extra'),
        },
        actor,
      );
    }),
};
