import { redirect } from '@sveltejs/kit';
import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { createType, typeInput } from '#lib/server/modules/catalog/types.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, CATALOG_MANAGE);
};

export const actions: Actions = {
  default: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'create', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      const id = await createType(db, typeInput(form, codes), actor);
      redirect(303, `/catalog/types/${id}?created`);
    }),
};
