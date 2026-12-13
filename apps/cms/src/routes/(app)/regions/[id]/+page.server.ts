import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { regionInput } from '#lib/server/modules/regions/forms.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import { deleteRegion, getRegion, updateRegion } from '#lib/server/modules/regions/regions.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, REGIONS_PERMISSION);
  const region = await getRegion(getDatabase(), params.id);
  if (!region) error(404, m.error_not_found());
  return { region, created: url.searchParams.has('created') };
};

export const actions: Actions = {
  update: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'update', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await updateRegion(db, event.params.id, regionInput(form, codes), actor);
    }),
  delete: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'delete', async (_form, actor) => {
      await deleteRegion(getDatabase(), event.params.id, actor);
      redirect(303, '/regions?deleted=region');
    }),
};
