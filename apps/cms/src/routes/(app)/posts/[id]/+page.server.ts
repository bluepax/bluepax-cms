import { richTextCatalogItems, richTextMedia } from '@bluepax/cms-blocks';
import { redirect } from '@sveltejs/kit';
import { field, requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { pickItems } from '#lib/server/modules/catalog/items.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { authorOptions } from '#lib/server/modules/posts/authors.ts';
import { postInput } from '#lib/server/modules/posts/forms.ts';
import {
  createPostTranslation,
  deletePost,
  deletePostTranslation,
  discardPostCopy,
  getPost,
  getPostTranslation,
  postRevisions,
  reviewPost,
  rollbackPost,
  savePost,
  unschedulePost,
  type PostInput,
} from '#lib/server/modules/posts/posts.ts';
import { PostError } from '#lib/server/modules/posts/errors.ts';
import { termOptions } from '#lib/server/modules/posts/terms.ts';
import type { StatusAction } from '#lib/server/content/status.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import {
  POSTS_AUTHORS,
  POSTS_DELETE,
  POSTS_EDIT,
  POSTS_PUBLISH,
  POSTS_TAXONOMY,
  chosenLocale,
  currentPostsSetup,
  loadOr404,
  postAction,
} from '#lib/server/posts-actions.ts';
import { altSuggestionsOf } from '#lib/server/modules/ai/writing.ts';
import { getDatabase, getJobs } from '#lib/server/runtime.ts';
import { parseZonedInput } from '#lib/time.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const user = requirePermission(locals, POSTS_EDIT);
  const { db, storage } = mediaContext();
  const post = await loadOr404(() => getPost(db, params.id));
  const setup = await currentPostsSetup();
  const existing = post.translations.map((t) => t.locale);
  const fallback = existing.includes(setup.primary)
    ? setup.primary
    : (existing[0] ?? setup.primary);
  const locale = chosenLocale(url, setup.languages, fallback);
  const translation = existing.includes(locale)
    ? await getPostTranslation(db, post.id, locale)
    : null;
  const mediaIds = [
    ...(post.cover ? [post.cover] : []),
    ...(translation ? richTextMedia(translation.body) : []),
    ...(translation?.seo.ogImage ? [translation.seo.ogImage] : []),
  ];
  // Catalog items the post relates to and those its body shows as cards (docs/adr/0040).
  const itemIds = [
    ...post.catalogItemIds,
    ...(translation ? richTextCatalogItems(translation.body) : []),
  ];
  const [views, categories, tags, authors, { site }, revisions, items, aiAlts] = await Promise.all([
    getMediaViews(db, storage, mediaIds),
    termOptions(db, 'category'),
    termOptions(db, 'tag'),
    authorOptions(db),
    instanceSettings(db),
    translation ? postRevisions(db, post.id, locale) : [],
    itemIds.length > 0 ? pickItems(db, { locale, ids: [...new Set(itemIds)] }) : [],
    // What the model suggested for images when it drafted this language (docs/adr/0076).
    translation?.source === 'ai' && !user.inactiveModules?.has('ai')
      ? altSuggestionsOf(db, post.id)
      : [],
  ]);
  return {
    post,
    locale,
    translation,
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
          url: v.url,
        },
      ]),
    ),
    languages: setup.languages,
    primary: setup.primary,
    reserved: [...setup.reserved.configured, ...setup.reserved.routes].sort(),
    frontendBaseUrl: setup.frontendBaseUrl,
    routes: setup.routes,
    options: { categories, tags, authors },
    items: Object.fromEntries(items.map((item) => [item.id, item])),
    aiAlts,
    /** Whether catalog items can be picked: the catalog module is on. */
    catalog: !user.inactiveModules?.has('catalog'),
    site: { name: site.name, publisher: site.publisher },
    revisions,
    /** Set after a rollback, which redirects back here. */
    rolledBack: url.searchParams.has('rolledBack'),
    /** Scheduled publications are entered and shown in the site's time zone (docs/adr/0021). */
    timeZone: setup.timeZone,
    now: new Date().toISOString(),
    can: {
      publish: can(user, POSTS_PUBLISH),
      delete: can(user, POSTS_DELETE),
      taxonomy: can(user, POSTS_TAXONOMY),
      authors: can(user, POSTS_AUTHORS),
    },
  };
};

/**
 * Saves the form's content, optionally changing the status or scheduling the publication
 * (docs/adr/0021) in the same step.
 */
const save =
  (name: string, permissions: string[], status?: StatusAction | 'schedule' | 'review') =>
  (event: RequestEvent) =>
    postAction(event, [POSTS_EDIT, ...permissions], name, async (form, actor) => {
      const input: PostInput = postInput(form);
      // Only users who may publish change the publication date.
      if (!can(event.locals.user!, POSTS_PUBLISH)) delete input.publishedAt;
      let schedule;
      if (status === 'schedule') {
        const at = parseZonedInput(field(form, 'scheduleAt'), (await currentPostsSetup()).timeZone);
        if (!at) throw new PostError('invalid', { fields: ['scheduleAt'] });
        schedule = { at, queue: getJobs() };
      }
      const result = await savePost(
        mediaContext(),
        event.params.id,
        field(form, 'locale'),
        input,
        actor,
        {
          version: field(form, 'version'),
          sharedVersion: field(form, 'sharedVersion'),
          status: status === 'schedule' || status === 'review' ? undefined : status,
          schedule,
          // The other published languages the editor confirmed the shared changes for.
          confirmShared: field(form, 'confirmShared').split(',').filter(Boolean),
        },
      );
      // What is confirmed as reviewed is what the form holds: it was saved just now.
      if (status === 'review') {
        await reviewPost(getDatabase(), event.params.id, field(form, 'locale'), actor);
      }
      return result;
    });

export const actions: Actions = {
  save: save('save', []),
  submit: save('submit', [], 'submit'),
  withdraw: save('withdraw', [], 'withdraw'),
  publish: save('publish', [POSTS_PUBLISH], 'publish'),
  // Taking a post offline keeps the form's edits too, so nothing typed is lost.
  unpublish: save('unpublish', [POSTS_PUBLISH], 'unpublish'),
  schedule: save('schedule', [POSTS_PUBLISH], 'schedule'),
  unschedule: (event) =>
    postAction(event, [POSTS_EDIT, POSTS_PUBLISH], 'unschedule', (form, actor) =>
      unschedulePost(getDatabase(), getJobs(), event.params.id, field(form, 'locale'), actor),
    ),
  // Confirms the review of an AI draft: only then can it be published (docs/adr/0076). The
  // form's edits are saved with it, so nothing typed is lost.
  review: save('review', [POSTS_PUBLISH], 'review'),
  // The live versions stay; the working copies go (docs/adr/0020).
  discard: (event) =>
    postAction(event, [POSTS_EDIT], 'discard', (form, actor) =>
      discardPostCopy(getDatabase(), event.params.id, field(form, 'locale'), actor, {
        version: field(form, 'version'),
        sharedVersion: field(form, 'sharedVersion'),
      }),
    ),
  // Loads a snapshot into the working copy, from the history here or the snapshot's own page.
  rollback: (event) =>
    postAction(event, [POSTS_EDIT], 'rollback', async (form, actor) => {
      const locale = field(form, 'locale');
      await rollbackPost(
        mediaContext(),
        event.params.id,
        locale,
        field(form, 'revisionId'),
        actor,
        {
          version: field(form, 'version'),
          sharedVersion: field(form, 'sharedVersion'),
        },
      );
      redirect(303, `/posts/${event.params.id}?locale=${encodeURIComponent(locale)}&rolledBack`);
    }),
  addTranslation: (event) =>
    postAction(event, [POSTS_EDIT], 'addTranslation', async (form, actor) => {
      const locale = field(form, 'locale');
      await createPostTranslation(
        mediaContext(),
        event.params.id,
        {
          locale,
          title: field(form, 'title'),
          slug: field(form, 'slug'),
          copyFrom: field(form, 'copyFrom') || undefined,
        },
        actor,
      );
      redirect(303, `/posts/${event.params.id}?locale=${encodeURIComponent(locale)}`);
    }),
  deleteTranslation: (event) =>
    postAction(event, [POSTS_EDIT, POSTS_DELETE], 'deleteTranslation', async (form, actor) => {
      await deletePostTranslation(getDatabase(), event.params.id, field(form, 'locale'), actor);
      redirect(303, `/posts/${event.params.id}`);
    }),
  deletePost: (event) =>
    postAction(event, [POSTS_EDIT, POSTS_DELETE], 'deletePost', async (_form, actor) => {
      await deletePost(getDatabase(), event.params.id, actor);
      redirect(303, '/posts?deleted');
    }),
};
