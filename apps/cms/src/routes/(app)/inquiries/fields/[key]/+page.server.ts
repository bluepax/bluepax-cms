import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { deleteField, updateField } from '#lib/server/modules/inquiries/definitions.ts';
import { fieldInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const { inquiries } = await instanceSettings(getDatabase());
  const field = inquiries.fields.find((entry) => entry.key === params.key);
  if (!field) error(404, m.error_not_found());
  return { field, created: url.searchParams.has('created') };
};

export const actions: Actions = {
  update: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'update', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await updateField(db, event.params.key, fieldInput(form, codes), actor);
    }),
  delete: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'delete', async (_form, actor) => {
      await deleteField(getDatabase(), event.params.key, actor);
      redirect(303, '/inquiries/fields?deleted');
    }),
};
