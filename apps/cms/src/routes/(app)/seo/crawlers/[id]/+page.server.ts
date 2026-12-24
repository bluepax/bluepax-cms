import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { deleteCrawler, getCrawler, updateCrawler } from '#lib/server/modules/seo/crawlers.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_MANAGE, seoAction } from '#lib/server/seo-actions.ts';
import { crawlerInput } from '../crawler-input.ts';
import type { Actions, PageServerLoad } from './$types';

// One crawler of the admin's own: change or delete. Built-in ones follow the version and have
// no page of their own (docs/adr/0057).
export const load: PageServerLoad = async ({ locals, params }) => {
  requirePermission(locals, SEO_MANAGE);
  const crawler = await getCrawler(getDatabase(), params.id);
  if (!crawler || crawler.builtin) error(404, m.error_not_found());
  const { ranges, ...rest } = crawler;
  return { crawler: { ...rest, rangesCount: ranges?.length ?? 0 } };
};

export const actions: Actions = {
  save: (event) =>
    seoAction(event, SEO_MANAGE, 'save', async (form, actor) => {
      await updateCrawler(getDatabase(), event.params.id ?? '', crawlerInput(form), actor);
      redirect(303, '/seo/crawlers?saved');
    }),
  delete: (event) =>
    seoAction(event, SEO_MANAGE, 'delete', async (_form, actor) => {
      await deleteCrawler(getDatabase(), event.params.id ?? '', actor);
      redirect(303, '/seo/crawlers?deleted');
    }),
};
