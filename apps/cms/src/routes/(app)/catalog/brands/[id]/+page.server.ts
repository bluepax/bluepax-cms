import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import {
  brandInput,
  deleteBrand,
  getBrand,
  updateBrand,
} from '#lib/server/modules/catalog/brands.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { contentLanguages } from '#lib/server/modules/site/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, CATALOG_MANAGE);
  const { db, storage } = mediaContext();
  const brand = await getBrand(db, params.id);
  if (!brand) error(404, m.error_not_found());
  const [logo] = await getMediaViews(db, storage, brand.logo ? [brand.logo] : []);
  return {
    brand,
    logo: logo
      ? {
          id: logo.id,
          name: logo.name,
          mimeType: logo.mimeType,
          width: logo.width,
          height: logo.height,
          thumbUrl: logo.thumbUrl,
        }
      : null,
    created: url.searchParams.has('created'),
  };
};

export const actions: Actions = {
  update: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'update', async (form, actor) => {
      const media = mediaContext();
      const { codes } = await contentLanguages(media.db);
      await updateBrand(media, event.params.id, brandInput(form, codes), actor);
    }),
  delete: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'delete', async (_form, actor) => {
      await deleteBrand(getDatabase(), event.params.id, actor);
      redirect(303, '/catalog/brands?deleted');
    }),
};
