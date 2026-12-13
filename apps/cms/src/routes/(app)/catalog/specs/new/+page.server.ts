import { redirect } from '@sveltejs/kit';
import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { createSpec, scopeChoices, specInput } from '#lib/server/modules/catalog/specs.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, CATALOG_MANAGE);
  return { choices: await scopeChoices(getDatabase()) };
};

export const actions: Actions = {
  default: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'create', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      const id = await createSpec(db, specInput(form, codes), actor);
      redirect(303, `/catalog/specs/${id}?created`);
    }),
};
