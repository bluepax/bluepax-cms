// Catalog items for the related-items picker of the item editor: the latest items matching a
// search, with their name in the editor's language. Needs `catalog.edit` (404 while the module
// is off).
import { json } from '@sveltejs/kit';
import { CATALOG_EDIT } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { pickItems } from '#lib/server/modules/catalog/items.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_EDIT);
  const except = url.searchParams.get('except');
  const items = await pickItems(getDatabase(), {
    locale: url.searchParams.get('locale') ?? '',
    query: url.searchParams.get('q') ?? '',
    ...(except && { exceptId: except }),
    limit: 50,
  });
  return json({ items });
};
