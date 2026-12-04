import { redirect } from '@sveltejs/kit';
import { field, requirePermission } from '#lib/server/guard.ts';
import { saveRedirect } from '#lib/server/modules/seo/redirects.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// A new entry; `?from=` fills in the source (the 404 log links here).
export const load: PageServerLoad = ({ locals, url }) => {
  requirePermission(locals, SEO_EDIT);
  return { from: url.searchParams.get('from') ?? '' };
};

export const actions: Actions = {
  save: (event) =>
    seoAction(event, SEO_EDIT, 'save', async (form, actor) => {
      await saveRedirect(
        getDatabase(),
        null,
        { from: field(form, 'from'), to: field(form, 'to'), status: field(form, 'status') },
        actor,
      );
      redirect(303, '/seo/redirects?saved');
    }),
};
