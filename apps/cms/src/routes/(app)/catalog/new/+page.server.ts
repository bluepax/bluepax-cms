import { redirect } from '@sveltejs/kit';
import { CATALOG_EDIT, catalogAction } from '#lib/server/catalog-actions.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { categoryOptions, categoryTypes } from '#lib/server/modules/catalog/categories.ts';
import { catalogSetup } from '#lib/server/modules/catalog/common.ts';
import { createItem } from '#lib/server/modules/catalog/items.ts';
import { chosenLocale } from '#lib/server/posts-actions.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_EDIT);
  const db = getDatabase();
  const setup = await catalogSetup(db);
  const categories = await categoryOptions(db);
  const wanted = url.searchParams.get('category') ?? '';
  return {
    locale: chosenLocale(url, setup.languages, setup.primary),
    primary: setup.primary,
    types: await categoryTypes(db),
    // New items only go into categories of catalog types that are switched on.
    categories: categories.filter((c) => c.typeEnabled),
    category: categories.some((c) => c.id === wanted && c.typeEnabled) ? wanted : '',
  };
};

export const actions: Actions = {
  create: (event) =>
    catalogAction(event, [CATALOG_EDIT], 'create', async (form, actor) => {
      const locale = field(form, 'locale');
      const id = await createItem(
        mediaContext(),
        {
          locale,
          name: field(form, 'name'),
          slug: field(form, 'slug'),
          categoryId: field(form, 'categoryId'),
        },
        actor,
      );
      redirect(303, `/catalog/${id}?locale=${encodeURIComponent(locale)}`);
    }),
};
