// Catalog items for the item pickers — the related items of an item or a post, the catalog
// list block, the cards of rich text (docs/adr/0040): the latest items matching a search, or
// the items with given IDs, with their name in the editor's language. Whoever edits pages,
// posts or the catalog may list them: `pages.edit`, `posts.edit` or `catalog.edit` (404 while
// the catalog module is off).
import { error, json } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { CATALOG_EDIT } from '#lib/server/catalog-actions.ts';
import { requireUser } from '#lib/server/guard.ts';
import { pickItems } from '#lib/server/modules/catalog/items.ts';
import { PAGES_EDIT } from '#lib/server/modules/pages/manifest.ts';
import { POSTS_EDIT } from '#lib/server/modules/posts/manifest.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url }) => {
  const user = requireUser(locals);
  if (user.inactiveModules?.has('catalog')) error(404, m.error_not_found());
  if (![CATALOG_EDIT, PAGES_EDIT, POSTS_EDIT].some((p) => can(user, p))) error(403, m.forbidden());
  const except = url.searchParams.get('except');
  const items = await pickItems(getDatabase(), {
    locale: url.searchParams.get('locale') ?? '',
    query: url.searchParams.get('q') ?? '',
    ...(except && { exceptId: except }),
    limit: 50,
  });
  return json({ items });
};
