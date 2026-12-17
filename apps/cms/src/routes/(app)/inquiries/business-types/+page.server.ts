import { requirePermission } from '#lib/server/guard.ts';
import { saveBusinessTypes } from '#lib/server/modules/inquiries/definitions.ts';
import { businessTypesInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// The business types themselves come from the layout: they are part of the instance config.
export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'businessTypes', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await saveBusinessTypes(db, businessTypesInput(form, codes), actor);
    }),
};
