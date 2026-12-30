import { blockCatalogRefs, blockMedia, BLOCK_KEYS, emptyBlockData } from '@bluepax/cms-blocks';
import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import {
  aiContentActions,
  aiContentData,
  aiReviewActions,
} from '#lib/server/ai-content-actions.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { pickItems } from '#lib/server/modules/catalog/items.ts';
import { catalogOptions } from '#lib/server/modules/catalog/references.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { unavailableFeatures } from '#lib/server/modules/pages/blocks.ts';
import { PageError } from '#lib/server/modules/pages/errors.ts';
import { contentInput } from '#lib/server/modules/pages/forms.ts';
import {
  createTranslation,
  deletePage,
  deleteTranslation,
  discardWorkingCopy,
  getPage,
  getTranslation,
  pageRevisions,
  rollbackTranslation,
  saveTranslation,
  setHomePage,
  unschedulePage,
  type StatusAction,
} from '#lib/server/modules/pages/pages.ts';
import { pickPosts } from '#lib/server/modules/posts/posts.ts';
import { termOptions } from '#lib/server/modules/posts/terms.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import {
  PAGES_DELETE,
  PAGES_EDIT,
  PAGES_PUBLISH,
  currentSetup,
  pageAction,
} from '#lib/server/pages-actions.ts';
import { getDatabase, getJobs } from '#lib/server/runtime.ts';
import { parseZonedInput } from '#lib/time.ts';
import { networkOptions } from '#lib/server/modules/regions/references.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

export const load: PageServerLoad = async ({ locals, params, url, depends }) => {
  const user = requirePermission(locals, PAGES_EDIT);
  // Translations on their way are asked about again while they run.
  depends('ai:translations');
  const { db, storage } = mediaContext();
  let page;
  try {
    page = await getPage(db, params.id);
  } catch (err) {
    if (err instanceof PageError && err.code === 'not_found') error(404, m.error_not_found());
    throw err;
  }
  const setup = await currentSetup();
  const existing = page.translations.map((t) => t.locale);
  const requested = url.searchParams.get('locale');
  const locale = setup.languages.some((l) => l.code === requested)
    ? requested!
    : existing.includes(setup.primary)
      ? setup.primary
      : (existing[0] ?? setup.primary);
  const translation = existing.includes(locale) ? await getTranslation(db, page.id, locale) : null;
  const mediaIds = translation
    ? [
        ...translation.blocks.flatMap((block) => blockMedia(block).map((r) => r.mediaId)),
        ...(translation.seo.ogImage ? [translation.seo.ogImage] : []),
      ]
    : [];
  // Posts and categories of the featured-posts and latest-posts blocks.
  const postIds = translation
    ? translation.blocks.flatMap((block) =>
        block.type === 'featured-posts' ? block.data.postIds : [],
      )
    : [];
  // Catalog items of the catalog list blocks and of the cards in rich text.
  const itemIds = translation
    ? translation.blocks.flatMap((block) => blockCatalogRefs(block).items.map((ref) => ref.id))
    : [];
  // What the catalog blocks, the selector bar and the cards pick from; null while the module
  // is off.
  const withCatalog = setup.offer.modules.has('catalog');
  const [
    views,
    { site, inquiries },
    postCategories,
    posts,
    revisions,
    network,
    catalog,
    items,
    ai,
  ] = await Promise.all([
    getMediaViews(db, storage, mediaIds),
    instanceSettings(db),
    termOptions(db, 'category'),
    postIds.length > 0 ? pickPosts(db, { locale, ids: [...new Set(postIds)] }) : [],
    translation ? pageRevisions(db, page.id, locale) : [],
    // What the service network block can pick; nothing while the block is not offered.
    setup.offer.blocks.includes('service-network')
      ? networkOptions(db)
      : { entities: [], regions: [] },
    withCatalog ? catalogOptions(db) : null,
    itemIds.length > 0 ? pickItems(db, { locale, ids: [...new Set(itemIds)] }) : [],
    // AI text: translations, the check of an AI draft, image descriptions (docs/adr/0078).
    aiContentData(user, 'page', page.id, locale, translation),
  ]);
  return {
    page,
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
    blocks: setup.offer.blocks,
    templates: Object.fromEntries(setup.offer.blocks.map((key) => [key, emptyBlockData(key)])),
    hiddenFeatures: Object.fromEntries(
      BLOCK_KEYS.map((key) => [key, unavailableFeatures(key, setup.offer)]),
    ),
    reserved: [...setup.reserved.configured, ...setup.reserved.routes].sort(),
    frontendBaseUrl: setup.frontendBaseUrl,
    routes: setup.routes,
    site: { name: site.name, publisher: site.publisher },
    postCategories,
    network,
    posts: Object.fromEntries(posts.map((p) => [p.id, p])),
    catalog,
    /** For the inquiry form of the contact block. */
    businessTypes: inquiries.businessTypes,
    items: Object.fromEntries(items.map((item) => [item.id, item])),
    ai,
    revisions,
    /** Set after a rollback, which redirects back here. */
    rolledBack: url.searchParams.has('rolledBack'),
    /** Scheduled publications are entered and shown in the site's time zone (docs/adr/0021). */
    timeZone: setup.timeZone,
    now: new Date().toISOString(),
    can: { publish: can(user, PAGES_PUBLISH), delete: can(user, PAGES_DELETE) },
  };
};

/** Saves the form's content, optionally changing the status in the same step. */
const save =
  (name: string, permissions: string[], status?: StatusAction) => (event: RequestEvent) =>
    pageAction(event, permissions, name, async (form, actor) =>
      saveTranslation(
        mediaContext(),
        event.params.id,
        field(form, 'locale'),
        contentInput(form),
        actor,
        { offer: (await currentSetup()).offer, version: field(form, 'version'), status },
      ),
    );

export const actions: Actions = {
  // "用 AI 翻译", "仍然有效", "采用", "已审核" and "已核对" (docs/adr/0078).
  ...aiContentActions('page'),
  ...aiReviewActions('page'),
  save: save('save', []),
  submit: save('submit', [], 'submit'),
  withdraw: save('withdraw', [], 'withdraw'),
  publish: save('publish', [PAGES_PUBLISH], 'publish'),
  // Taking a page offline keeps the form's edits too, so nothing typed is lost.
  unpublish: save('unpublish', [PAGES_PUBLISH], 'unpublish'),
  // The live version stays; the working copy goes (docs/adr/0020).
  discard: (event) =>
    pageAction(event, [], 'discard', (form, actor) =>
      discardWorkingCopy(getDatabase(), event.params.id, field(form, 'locale'), actor, {
        version: field(form, 'version'),
      }),
    ),
  // Loads a snapshot into the working copy, from the history here or the snapshot's own page.
  rollback: (event) =>
    pageAction(event, [], 'rollback', async (form, actor) => {
      const locale = field(form, 'locale');
      await rollbackTranslation(
        mediaContext(),
        event.params.id,
        locale,
        field(form, 'revisionId'),
        actor,
        { version: field(form, 'version'), offer: (await currentSetup()).offer },
      );
      redirect(303, `/pages/${event.params.id}?locale=${encodeURIComponent(locale)}&rolledBack`);
    }),
  // Saves the form, then schedules the language's publication (docs/adr/0021).
  schedule: (event) =>
    pageAction(event, [PAGES_PUBLISH], 'schedule', async (form, actor) => {
      const setup = await currentSetup();
      const at = parseZonedInput(field(form, 'scheduleAt'), setup.timeZone);
      if (!at) throw new PageError('invalid', { fields: ['scheduleAt'] });
      return saveTranslation(
        mediaContext(),
        event.params.id,
        field(form, 'locale'),
        contentInput(form),
        actor,
        { offer: setup.offer, version: field(form, 'version'), schedule: { at, queue: getJobs() } },
      );
    }),
  unschedule: (event) =>
    pageAction(event, [PAGES_PUBLISH], 'unschedule', (form, actor) =>
      unschedulePage(getDatabase(), getJobs(), event.params.id, field(form, 'locale'), actor),
    ),
  home: (event) =>
    pageAction(event, [PAGES_PUBLISH], 'home', (_form, actor) =>
      setHomePage(getDatabase(), event.params.id, actor),
    ),
  addTranslation: (event) =>
    pageAction(event, [], 'addTranslation', async (form, actor) => {
      const locale = field(form, 'locale');
      await createTranslation(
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
      redirect(303, `/pages/${event.params.id}?locale=${encodeURIComponent(locale)}`);
    }),
  deleteTranslation: (event) =>
    pageAction(event, [PAGES_DELETE], 'deleteTranslation', async (form, actor) => {
      await deleteTranslation(getDatabase(), event.params.id, field(form, 'locale'), actor);
      redirect(303, `/pages/${event.params.id}`);
    }),
  deletePage: (event) =>
    pageAction(event, [PAGES_DELETE], 'deletePage', async (_form, actor) => {
      await deletePage(getDatabase(), event.params.id, actor);
      redirect(303, '/pages?deleted');
    }),
};
