import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { regionInput } from '#lib/server/modules/regions/forms.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import { createRegion } from '#lib/server/modules/regions/regions.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, REGIONS_PERMISSION);
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'create', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      const id = await createRegion(db, regionInput(form, codes), actor);
      redirect(303, `/regions/${id}?created`);
    }),
};
