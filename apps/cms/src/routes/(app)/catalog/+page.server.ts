import { schema } from '@bluepax/db';
import { CATALOG_EDIT } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { categoryOptions, categoryTypes } from '#lib/server/modules/catalog/categories.ts';
import { catalogSetup } from '#lib/server/modules/catalog/common.ts';
import { listItems, type ItemFilter } from '#lib/server/modules/catalog/items.ts';
import { chosenLocale } from '#lib/server/posts-actions.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

const STATUS_FILTERS = [...schema.CONTENT_STATUSES, 'scheduled', 'missing'] as const;

// The catalog items of every catalog type in one list, by language (chapter 8, "目录项").
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_EDIT);
  const db = getDatabase();
  const setup = await catalogSetup(db);
  const locale = chosenLocale(url, setup.languages, setup.primary);
  const status = url.searchParams.get('status');
  const [types, categories] = [await categoryTypes(db), await categoryOptions(db)];
  const type = url.searchParams.get('type') ?? '';
  const category = url.searchParams.get('category') ?? '';
  const filter: ItemFilter = {
    locale,
    ...((STATUS_FILTERS as readonly string[]).includes(status ?? '') && {
      status: status as ItemFilter['status'] & string,
    }),
    ...(types.some((t) => t.id === type) && { catalogTypeId: type }),
    ...(categories.some((c) => c.id === category) && { categoryId: category }),
    query: url.searchParams.get('q') ?? '',
    page: Number(url.searchParams.get('page')) || 1,
  };
  return {
    list: await listItems(db, filter),
    filter: {
      locale,
      status: filter.status ?? '',
      type: filter.catalogTypeId ?? '',
      category: filter.categoryId ?? '',
      query: filter.query ?? '',
    },
    primary: setup.primary,
    statuses: STATUS_FILTERS,
    /** Scheduled publications are shown in the site's time zone (docs/adr/0021). */
    timeZone: setup.timeZone,
    types,
    categories,
  };
};
