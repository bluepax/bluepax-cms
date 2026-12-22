import { redirect } from '@sveltejs/kit';
import { CATALOG_CATEGORIES, catalogAction } from '#lib/server/catalog-actions.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import {
  categoryTypes,
  createCategory,
  listCategories,
} from '#lib/server/modules/catalog/categories.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// The categories of the catalog (chapter 8, "品类"; docs/adr/0037): all of them or those of one
// catalog type, with a form for a new one. Everything needs `catalog.categories` (chapter 4).
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_CATEGORIES);
  const db = getDatabase();
  const types = await categoryTypes(db);
  const wanted = url.searchParams.get('type') ?? '';
  const typeId = types.some((type) => type.id === wanted) ? wanted : '';
  return {
    types,
    typeId,
    categories: await listCategories(db, typeId ? { typeId } : {}),
  };
};

export const actions: Actions = {
  create: (event) =>
    catalogAction(event, [CATALOG_CATEGORIES], 'create', async (form, actor) => {
      const locale = field(form, 'locale');
      const id = await createCategory(
        getDatabase(),
        {
          typeId: field(form, 'typeId'),
          locale,
          name: field(form, 'name'),
          slug: field(form, 'slug'),
        },
        actor,
      );
      redirect(303, `/catalog/categories/${id}?locale=${encodeURIComponent(locale)}`);
    }),
};
