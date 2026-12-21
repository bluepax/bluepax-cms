import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { createField } from '#lib/server/modules/inquiries/definitions.ts';
import { fieldInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'create', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      const input = fieldInput(form, codes);
      await createField(db, input, actor);
      redirect(303, `/inquiries/fields/${input.key}?created`);
    }),
};
