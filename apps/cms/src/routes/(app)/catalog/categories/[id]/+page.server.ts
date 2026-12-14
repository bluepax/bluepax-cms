import { redirect } from '@sveltejs/kit';
import { CATALOG_CATEGORIES, catalogAction, loadOr404 } from '#lib/server/catalog-actions.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import {
  categoryInput,
  deleteCategory,
  deleteCategoryTranslation,
  getCategory,
  saveCategory,
} from '#lib/server/modules/catalog/categories.ts';
import { catalogCategoryUses } from '#lib/server/modules/catalog/references.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// The editor of a category: a tab per content language with name, slug, description and the SEO
// panel, and the fields shared by all languages. Everything needs `catalog.categories`.
export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, CATALOG_CATEGORIES);
  const { db, storage } = mediaContext();
  const category = await loadOr404(() => getCategory(db, params.id));
  const config = await instanceSettings(db);
  const existing = category.translations.map((t) => t.locale);
  const primary = config.languages.primary;
  const fallback = existing.includes(primary) ? primary : (existing[0] ?? primary);
  const requested = url.searchParams.get('locale');
  const locale = config.languages.content.some((l) => l.code === requested) ? requested! : fallback;
  const used = [
    ...(category.cover ? [category.cover] : []),
    ...category.translations.flatMap((t) => (t.seo.ogImage ? [t.seo.ogImage] : [])),
  ];
  const views = await getMediaViews(db, storage, used);
  return {
    category,
    // Where the category is used outside the catalog: what is used cannot be deleted.
    uses: await catalogCategoryUses(db, category.id, primary),
    locale,
    translation: category.translations.find((t) => t.locale === locale) ?? null,
    media: Object.fromEntries(
      views.map((v) => [
        v.id,
        {
          id: v.id,
          name: v.name,
          mimeType: v.mimeType,
          width: v.width,
          height: v.height,
          thumbUrl: v.thumbUrl,
        },
      ]),
    ),
    frontendBaseUrl: config.frontend.baseUrl,
    routes: config.frontend.routes,
  };
};

export const actions: Actions = {
  save: (event) =>
    catalogAction(event, [CATALOG_CATEGORIES], 'save', (form, actor) =>
      saveCategory(
        mediaContext(),
        event.params.id,
        field(form, 'locale'),
        categoryInput(form),
        actor,
        {
          version: field(form, 'version'),
        },
      ),
    ),
  deleteTranslation: (event) =>
    catalogAction(event, [CATALOG_CATEGORIES], 'deleteTranslation', async (form, actor) => {
      await deleteCategoryTranslation(getDatabase(), event.params.id, field(form, 'locale'), actor);
      redirect(303, `/catalog/categories/${event.params.id}`);
    }),
  delete: (event) =>
    catalogAction(event, [CATALOG_CATEGORIES], 'delete', async (_form, actor) => {
      await deleteCategory(getDatabase(), event.params.id, actor);
      redirect(303, '/catalog/categories?deleted');
    }),
};
