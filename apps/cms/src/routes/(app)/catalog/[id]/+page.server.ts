import { richTextCatalogItems, richTextMedia } from '@bluepax/cms-blocks';
import { redirect } from '@sveltejs/kit';
import {
  CATALOG_CATEGORIES,
  CATALOG_DELETE,
  CATALOG_EDIT,
  CATALOG_MANAGE,
  CATALOG_PUBLISH,
  catalogAction,
  loadOr404,
} from '#lib/server/catalog-actions.ts';
import type { StatusAction } from '#lib/server/content/status.ts';
import {
  aiContentActions,
  aiContentData,
  aiReviewActions,
} from '#lib/server/ai-content-actions.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { listBrands } from '#lib/server/modules/catalog/brands.ts';
import { categoryOptions, categoryTypes } from '#lib/server/modules/catalog/categories.ts';
import { catalogSetup } from '#lib/server/modules/catalog/common.ts';
import { CatalogError } from '#lib/server/modules/catalog/errors.ts';
import { itemInput } from '#lib/server/modules/catalog/forms.ts';
import {
  copyItem,
  createItemTranslation,
  deleteItem,
  deleteItemTranslation,
  discardItemCopy,
  getItem,
  getItemTranslation,
  itemRevisions,
  pickItems,
  rollbackItem,
  saveItem,
  specFields,
  unscheduleItem,
} from '#lib/server/modules/catalog/items.ts';
import { catalogItemUses } from '#lib/server/modules/catalog/references.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { chosenLocale } from '#lib/server/posts-actions.ts';
import { getDatabase, getJobs } from '#lib/server/runtime.ts';
import { parseZonedInput } from '#lib/time.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// The editor of one catalog item (chapter 8, "目录项"; docs/adr/0037): a language at a time,
// with the fields shared by all languages and the SEO panel.
export const load: PageServerLoad = async ({ locals, params, url, depends }) => {
  const user = requirePermission(locals, CATALOG_EDIT);
  // Translations on their way are asked about again while they run.
  depends('ai:translations');
  const { db, storage } = mediaContext();
  const item = await loadOr404(() => getItem(db, params.id));
  const setup = await catalogSetup(db);
  const existing = item.translations.map((t) => t.locale);
  const fallback = existing.includes(setup.primary)
    ? setup.primary
    : (existing[0] ?? setup.primary);
  const locale = chosenLocale(url, setup.languages, fallback);
  const translation = existing.includes(locale)
    ? await getItemTranslation(db, item.id, locale)
    : null;
  const mediaIds = [
    ...item.gallery,
    ...item.downloads.map((d) => d.mediaId),
    ...(translation ? richTextMedia(translation.description) : []),
    ...(translation?.seo.ogImage ? [translation.seo.ogImage] : []),
  ];
  const [views, types, categories, specs, brands, related, revisions, uses, ai] = await Promise.all(
    [
      getMediaViews(db, storage, mediaIds),
      categoryTypes(db),
      categoryOptions(db),
      specFields(db),
      setup.brandsEnabled ? listBrands(db) : [],
      // The related items and the items the description shows as cards.
      pickItems(db, {
        locale,
        ids: [
          ...new Set([
            ...item.relatedIds,
            ...(translation ? richTextCatalogItems(translation.description) : []),
          ]),
        ],
      }),
      translation ? itemRevisions(db, item.id, locale) : [],
      // Where the item is used outside the catalog: what is used cannot be deleted.
      catalogItemUses(db, item.id, setup.primary),
      // AI text: translations, the check of an AI draft, image descriptions (docs/adr/0078).
      aiContentData(user, 'catalog_item', item.id, locale, translation),
    ],
  );
  return {
    item,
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
    primary: setup.primary,
    uses,
    frontendBaseUrl: setup.frontendBaseUrl,
    routes: setup.routes,
    types,
    categories,
    specs,
    /** Null while the brand dictionary is switched off: the editor shows no brand field. */
    brands: setup.brandsEnabled ? brands.map((b) => ({ id: b.id, name: b.name })) : null,
    related: Object.fromEntries(related.map((r) => [r.id, r])),
    ai,
    revisions,
    /** Set after a rollback or a copy, which redirect here. */
    rolledBack: url.searchParams.has('rolledBack'),
    copied: url.searchParams.has('copied'),
    /** Scheduled publications are entered and shown in the site's time zone (docs/adr/0021). */
    timeZone: setup.timeZone,
    now: new Date().toISOString(),
    can: {
      publish: can(user, CATALOG_PUBLISH),
      delete: can(user, CATALOG_DELETE),
      categories: can(user, CATALOG_CATEGORIES),
      manage: can(user, CATALOG_MANAGE),
    },
  };
};

/**
 * Saves the form's content, optionally changing the status or scheduling the publication
 * (docs/adr/0021) in the same step.
 */
const save =
  (name: string, permissions: string[], status?: StatusAction | 'schedule') =>
  (event: RequestEvent) =>
    catalogAction(event, [CATALOG_EDIT, ...permissions], name, async (form, actor) => {
      let schedule;
      if (status === 'schedule') {
        const { timeZone } = await catalogSetup(getDatabase());
        const at = parseZonedInput(field(form, 'scheduleAt'), timeZone);
        if (!at) throw new CatalogError('invalid', { fields: ['scheduleAt'] });
        schedule = { at, queue: getJobs() };
      }
      return saveItem(
        mediaContext(),
        event.params.id,
        field(form, 'locale'),
        itemInput(form),
        actor,
        {
          version: field(form, 'version'),
          sharedVersion: field(form, 'sharedVersion'),
          status: status === 'schedule' ? undefined : status,
          schedule,
          // The other published languages the editor confirmed the shared changes for.
          confirmShared: field(form, 'confirmShared').split(',').filter(Boolean),
        },
      );
    });

const editor = (id: string, locale: string, flag = '') =>
  `/catalog/${id}?locale=${encodeURIComponent(locale)}${flag}`;

export const actions: Actions = {
  // "用 AI 翻译", "仍然有效", "采用", "已审核" and "已核对" (docs/adr/0078).
  ...aiContentActions('catalog_item'),
  ...aiReviewActions('catalog_item'),
  save: save('save', []),
  submit: save('submit', [], 'submit'),
  withdraw: save('withdraw', [], 'withdraw'),
  publish: save('publish', [CATALOG_PUBLISH], 'publish'),
  // Taking an item offline keeps the form's edits too, so nothing typed is lost.
  unpublish: save('unpublish', [CATALOG_PUBLISH], 'unpublish'),
  schedule: save('schedule', [CATALOG_PUBLISH], 'schedule'),
  unschedule: (event) =>
    catalogAction(event, [CATALOG_EDIT, CATALOG_PUBLISH], 'unschedule', (form, actor) =>
      unscheduleItem(getDatabase(), getJobs(), event.params.id, field(form, 'locale'), actor),
    ),
  // The live versions stay; the working copies go (docs/adr/0020).
  discard: (event) =>
    catalogAction(event, [CATALOG_EDIT], 'discard', (form, actor) =>
      discardItemCopy(getDatabase(), event.params.id, field(form, 'locale'), actor, {
        version: field(form, 'version'),
        sharedVersion: field(form, 'sharedVersion'),
      }),
    ),
  // Loads a snapshot into the working copy, from the history here or the snapshot's own page.
  rollback: (event) =>
    catalogAction(event, [CATALOG_EDIT], 'rollback', async (form, actor) => {
      const locale = field(form, 'locale');
      await rollbackItem(
        mediaContext(),
        event.params.id,
        locale,
        field(form, 'revisionId'),
        actor,
        { version: field(form, 'version'), sharedVersion: field(form, 'sharedVersion') },
      );
      redirect(303, editor(event.params.id, locale, '&rolledBack'));
    }),
  addTranslation: (event) =>
    catalogAction(event, [CATALOG_EDIT], 'addTranslation', async (form, actor) => {
      const locale = field(form, 'locale');
      await createItemTranslation(
        mediaContext(),
        event.params.id,
        {
          locale,
          name: field(form, 'name'),
          slug: field(form, 'slug'),
          copyFrom: field(form, 'copyFrom') || undefined,
        },
        actor,
      );
      redirect(303, editor(event.params.id, locale));
    }),
  // A new item in the chosen category, which may belong to another catalog type (chapter 8).
  copy: (event) =>
    catalogAction(event, [CATALOG_EDIT], 'copy', async (form, actor) => {
      const id = await copyItem(
        mediaContext(),
        event.params.id,
        { categoryId: field(form, 'copyCategoryId') },
        actor,
      );
      redirect(303, editor(id, field(form, 'locale'), '&copied'));
    }),
  deleteTranslation: (event) =>
    catalogAction(
      event,
      [CATALOG_EDIT, CATALOG_DELETE],
      'deleteTranslation',
      async (form, actor) => {
        await deleteItemTranslation(getDatabase(), event.params.id, field(form, 'locale'), actor);
        redirect(303, `/catalog/${event.params.id}`);
      },
    ),
  deleteItem: (event) =>
    catalogAction(event, [CATALOG_EDIT, CATALOG_DELETE], 'deleteItem', async (_form, actor) => {
      await deleteItem(getDatabase(), event.params.id, actor);
      redirect(303, '/catalog?deleted');
    }),
};
