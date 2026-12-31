import { richTextCatalogItems, richTextMedia } from '@bluepax/cms-blocks';
import { error, fail, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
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
import {
  AiCheckError,
  draftCheckOf,
  openClaims,
  setClaimVerified,
} from '#lib/server/modules/ai/grounding.ts';
import { altSuggestionsOf } from '#lib/server/modules/ai/writing.ts';
import { aiContentActions, aiContentData } from '#lib/server/ai-content-actions.ts';
import { getDatabase, getJobs } from '#lib/server/runtime.ts';
import { parseZonedInput } from '#lib/time.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

export const load: PageServerLoad = async ({ locals, params, url, depends }) => {
  const user = requirePermission(locals, POSTS_EDIT);
  // Translations on their way are asked about again while they run.
  depends('ai:translations');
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
  // The AI module's own data shows only while the module is on (docs/adr/0076, 0077).
  const ai = translation?.source === 'ai' && !user.inactiveModules?.has('ai');
  const [views, categories, tags, authors, { site }, revisions, items, aiAlts, aiContent] =
    await Promise.all([
      getMediaViews(db, storage, mediaIds),
      termOptions(db, 'category'),
      termOptions(db, 'tag'),
      authorOptions(db),
      instanceSettings(db),
      translation ? postRevisions(db, post.id, locale) : [],
      itemIds.length > 0 ? pickItems(db, { locale, ids: [...new Set(itemIds)] }) : [],
      // What the model suggested for images when it drafted this language (docs/adr/0076).
      ai ? altSuggestionsOf(db, post.id) : [],
      // What the page shows of translations, and what the figures and standard numbers of an
      // AI draft are checked against until someone confirms the review (chapter 14,
      // "核实提示"; docs/adr/0078).
      aiContentData(user, 'post', post.id, locale, translation),
    ]);
  const aiCheck = aiContent.check;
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
    aiCheck,
    ai: aiContent,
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
        const db = getDatabase();
        const locale = field(form, 'locale');
        // How many figures and standard numbers were still marked when the review was
        // confirmed goes into the audit entry (docs/adr/0077); with the module off, nothing
        // was shown, so nothing is counted.
        let open: number | undefined;
        if (!event.locals.user?.inactiveModules?.has('ai')) {
          const [check, saved] = await Promise.all([
            draftCheckOf(db, event.params.id, locale),
            getPostTranslation(db, event.params.id, locale),
          ]);
          if (check) {
            open = openClaims(check, { ...saved, description: saved.seo.metaDescription });
          }
        }
        // AI text written between the save and here is another text: refused (ADR 0081, B1).
        await reviewPost(db, event.params.id, locale, actor, open, result.version);
      }
      return result;
    });

export const actions: Actions = {
  // "用 AI 翻译", "仍然有效" and "采用" (docs/adr/0078).
  ...aiContentActions('post'),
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
  // Notes that a figure or standard number of an AI draft was checked by hand, or takes the
  // note back (chapter 14, "核实提示"; docs/adr/0077). Asked by the list under the body
  // without the form: nothing of the post changes. For whoever may edit the post, while the
  // ai module is on.
  verify: async (event) => {
    const user = requirePermission(event.locals, POSTS_EDIT);
    if (user.inactiveModules?.has('ai')) error(404, m.error_not_found());
    const form = await event.request.formData();
    try {
      const verified = await setClaimVerified(
        getDatabase(),
        event.params.id,
        field(form, 'locale'),
        { key: field(form, 'claim'), verified: field(form, 'verified') !== 'false' },
        { id: user.id, ip: clientIp(event) },
      );
      return { verified };
    } catch (err) {
      if (!(err instanceof AiCheckError)) throw err;
      if (err.code === 'not_found') error(404, m.error_not_found());
      return fail(err.code === 'limit' ? 409 : 400, { failed: 'verify', error: err.code });
    }
  },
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
