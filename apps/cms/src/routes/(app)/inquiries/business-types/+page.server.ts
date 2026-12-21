import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import {
  businessTypesStamp,
  saveBusinessTypes,
} from '#lib/server/modules/inquiries/definitions.ts';
import { businessTypesInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const { businessTypes } = (await instanceSettings(getDatabase())).inquiries;
  // Read together, so the stamp is that of the list in the form.
  return { businessTypes, seen: businessTypesStamp(businessTypes) };
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'businessTypes', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await saveBusinessTypes(db, businessTypesInput(form, codes), actor, text(form, 'seen'));
    }),
};
