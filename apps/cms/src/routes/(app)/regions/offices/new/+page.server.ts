import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { officeInput } from '#lib/server/modules/regions/forms.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import { createOffice, listRegions } from '#lib/server/modules/regions/regions.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, REGIONS_PERMISSION);
  const regions = await listRegions(getDatabase());
  return {
    regions: regions.map(({ id, name }) => ({ id, name })),
    /** The region the "new office" link was followed from. */
    regionId: url.searchParams.get('region') ?? '',
  };
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'create', async (form, actor) => {
      const { codes } = await contentLanguages(getDatabase());
      const id = await createOffice(mediaContext(), officeInput(form, codes), actor);
      redirect(303, `/regions/offices/${id}?created`);
    }),
};
