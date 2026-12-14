import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { catalogTypeUses } from '#lib/server/modules/catalog/references.ts';
import { deleteType, getType, typeInput, updateType } from '#lib/server/modules/catalog/types.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, CATALOG_MANAGE);
  const type = await getType(getDatabase(), params.id);
  if (!type) error(404, m.error_not_found());
  const { primary } = await contentLanguages(getDatabase());
  return {
    type,
    created: url.searchParams.has('created'),
    // Where the type is used outside the catalog: what is used cannot be deleted.
    uses: await catalogTypeUses(getDatabase(), type, primary),
  };
};

export const actions: Actions = {
  update: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'update', async (form, actor) => {
      const db = getDatabase();
      const { codes } = await contentLanguages(db);
      // The number of moved addresses the admin confirmed, when the key changes.
      const confirmed = Number(form.get('confirm'));
      await updateType(db, event.params.id, typeInput(form, codes), actor, {
        confirmed: Number.isInteger(confirmed) && confirmed > 0 ? confirmed : null,
      });
    }),
  delete: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'delete', async (_form, actor) => {
      await deleteType(getDatabase(), event.params.id, actor);
      redirect(303, '/catalog/types?deleted');
    }),
};
