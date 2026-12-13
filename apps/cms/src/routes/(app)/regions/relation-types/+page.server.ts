import { requirePermission } from '#lib/server/guard.ts';
import { relationTypesInput } from '#lib/server/modules/regions/forms.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import { saveRelationTypes } from '#lib/server/modules/regions/regions.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// The relation types themselves come from the layout: they are part of the instance config.
export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, REGIONS_PERMISSION);
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, REGIONS_PERMISSION, 'relationTypes', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await saveRelationTypes(db, relationTypesInput(form, codes), actor);
    }),
};
