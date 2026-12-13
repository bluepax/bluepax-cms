import { redirect } from '@sveltejs/kit';
import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { brandInput, createBrand } from '#lib/server/modules/catalog/brands.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  requirePermission(locals, CATALOG_MANAGE);
};

export const actions: Actions = {
  default: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'create', async (form, actor) => {
      const media = mediaContext();
      const { codes } = await contentLanguages(media.db);
      const id = await createBrand(media, brandInput(form, codes), actor);
      redirect(303, `/catalog/brands/${id}?created`);
    }),
};
