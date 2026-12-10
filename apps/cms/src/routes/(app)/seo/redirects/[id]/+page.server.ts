import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { field, requirePermission } from '#lib/server/guard.ts';
import { SeoError } from '#lib/server/modules/seo/errors.ts';
import { deleteRedirect, getRedirect, saveRedirect } from '#lib/server/modules/seo/redirects.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// One entry: edit (an automatic entry becomes manual) or delete.
export const load: PageServerLoad = async ({ locals, params }) => {
  requirePermission(locals, SEO_EDIT);
  try {
    return { entry: await getRedirect(getDatabase(), params.id) };
  } catch (err) {
    if (err instanceof SeoError && err.code === 'not_found') error(404, m.error_not_found());
    throw err;
  }
};

export const actions: Actions = {
  save: (event) =>
    seoAction(event, SEO_EDIT, 'save', async (form, actor) => {
      await saveRedirect(
        getDatabase(),
        event.params.id ?? '',
        { from: field(form, 'from'), to: field(form, 'to'), status: field(form, 'status') },
        actor,
      );
      redirect(303, '/seo/redirects?saved');
    }),
  delete: (event) =>
    seoAction(event, SEO_EDIT, 'delete', async (_form, actor) => {
      await deleteRedirect(getDatabase(), event.params.id ?? '', actor);
      redirect(303, '/seo/redirects?deleted');
    }),
};
