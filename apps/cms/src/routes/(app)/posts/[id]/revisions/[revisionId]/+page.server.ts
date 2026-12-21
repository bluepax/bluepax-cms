// One version snapshot of a post language (docs/adr/0020), read-only, with what differs from
// the version the editor edits now. Loading it into the working copy is the editor's
// `?/rollback` action.
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { pickItems } from '#lib/server/modules/catalog/items.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { authorOptions } from '#lib/server/modules/posts/authors.ts';
import { PostError } from '#lib/server/modules/posts/errors.ts';
import { getPost, getPostRevision, getPostTranslation } from '#lib/server/modules/posts/posts.ts';
import { termOptions } from '#lib/server/modules/posts/terms.ts';
import { POSTS_EDIT, currentPostsSetup } from '#lib/server/posts-actions.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, POSTS_EDIT);
  const { db, storage } = mediaContext();
  const locale = url.searchParams.get('locale') ?? '';
  try {
    const post = await getPost(db, params.id);
    const [revision, current, setup] = await Promise.all([
      getPostRevision(db, post.id, locale, params.revisionId),
      getPostTranslation(db, post.id, locale),
      currentPostsSetup(),
    ]);
    const [cover, categories, tags, authors, items] = await Promise.all([
      revision.shared.cover ? getMediaViews(db, storage, [revision.shared.cover]) : [],
      termOptions(db, 'category'),
      termOptions(db, 'tag'),
      authorOptions(db),
      pickItems(db, { locale, ids: revision.shared.catalogItemIds }),
    ]);
    const names = (list: { id: string; names: Record<string, string> }[], ids: string[]) =>
      ids.map((id) => {
        const names = list.find((o) => o.id === id)?.names ?? {};
        return names[locale] ?? names[setup.primary] ?? Object.values(names)[0] ?? id;
      });
    return {
      post: { id: post.id },
      locale,
      dir: setup.languages.find((l) => l.code === locale)?.dir ?? 'ltr',
      routes: setup.routes,
      revision,
      cover: cover[0] ? { name: cover[0].name, thumbUrl: cover[0].thumbUrl } : null,
      shared: {
        categories: names(categories, revision.shared.categoryIds),
        tags: names(tags, revision.shared.tagIds),
        authors: names(authors, revision.shared.authorIds),
        // Catalog items that were deleted since are left out.
        catalogItems: items.map((item) =>
          item.model ? `${item.name} (${item.model})` : item.name,
        ),
      },
      version: current.updatedAt.toISOString(),
      sharedVersion: post.updatedAt.toISOString(),
    };
  } catch (err) {
    if (
      err instanceof PostError &&
      (err.code === 'not_found' || err.code === 'revision_not_found')
    ) {
      error(404, m.error_not_found());
    }
    throw err;
  }
};
