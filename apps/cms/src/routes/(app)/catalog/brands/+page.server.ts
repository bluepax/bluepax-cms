import { CATALOG_MANAGE, catalogAction } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { brandsEnabled, listBrands, setBrandsEnabled } from '#lib/server/modules/catalog/brands.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { checked } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_MANAGE);
  const { db, storage } = mediaContext();
  const brands = await listBrands(db);
  const logos = await getMediaViews(
    db,
    storage,
    brands.flatMap((brand) => brand.logo ?? []),
  );
  return {
    brands: brands.map((brand) => ({
      ...brand,
      logoUrl: logos.find((view) => view.id === brand.logo)?.thumbUrl ?? null,
    })),
    brandsEnabled: await brandsEnabled(db),
    deleted: url.searchParams.has('deleted'),
  };
};

export const actions: Actions = {
  switch: (event) =>
    catalogAction(event, [CATALOG_MANAGE], 'switch', async (form, actor) => {
      await setBrandsEnabled(getDatabase(), checked(form, 'brandsEnabled'), actor);
    }),
};
