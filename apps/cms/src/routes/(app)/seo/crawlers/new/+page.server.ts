import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { createCrawler } from '#lib/server/modules/seo/crawlers.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_MANAGE, seoAction } from '#lib/server/seo-actions.ts';
import { crawlerInput } from '../crawler-input.ts';
import type { Actions, PageServerLoad } from './$types';

// A crawler of the admin's own (docs/adr/0057).
export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, SEO_MANAGE);
  return {};
};

export const actions: Actions = {
  save: (event) =>
    seoAction(event, SEO_MANAGE, 'save', async (form, actor) => {
      await createCrawler(getDatabase(), crawlerInput(form), actor);
      redirect(303, '/seo/crawlers?saved');
    }),
};
