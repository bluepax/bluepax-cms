import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import {
  addOption,
  deleteOption,
  deleteSpec,
  getSpec,
  optionInput,
  scopeChoices,
  specInput,
  updateOption,
  updateSpec,
} from '#lib/server/modules/catalog/specs.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, CATALOG_MANAGE);
  const db = getDatabase();
  const spec = await getSpec(db, params.id);
  if (!spec) error(404, m.error_not_found());
  return { spec, choices: await scopeChoices(db), created: url.searchParams.has('created') };
};

export const actions: Actions = {
  update: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'update', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await updateSpec(db, event.params.id, specInput(form, codes), actor);
    }),
  delete: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'delete', async (_form, actor) => {
      await deleteSpec(getDatabase(), event.params.id, actor);
      redirect(303, '/catalog/specs?deleted');
    }),
  optionAdd: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'optionAdd', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await addOption(db, event.params.id, optionInput(form, codes), actor);
    }),
  // The form name carries the option, so the page marks the fields of the right row.
  optionUpdate: async (event) => {
    const optionId = event.url.searchParams.get('option') ?? '';
    return catalogAction(event, [CATALOG_MANAGE], `option:${optionId}`, async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      await updateOption(db, optionId, optionInput(form, codes), actor);
    });
  },
  optionDelete: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'optionDelete', async (form, actor) => {
      await deleteOption(getDatabase(), text(form, 'optionId'), actor);
    }),
};
