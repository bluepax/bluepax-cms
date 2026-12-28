import { LIST_ROUTE_KINDS } from '@bluepax/presets';
import { defaultListTitle } from '#lib/server/delivery/list-pages.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import {
  DEFAULT_DESCRIPTION_MAX,
  LIST_TITLE_MAX,
  readSeoData,
  saveListPages,
  saveSeoDefaults,
} from '#lib/server/modules/seo/settings.ts';
import { localizedText, text } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Global defaults (docs/adr/0023): the last fallback of the `seo` object's description per
// language and of its share image (1200×630 JPG, docs/adr/0008); and the titles and descriptions
// of the pages of all posts and of all categories (docs/adr/0069).
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, SEO_EDIT);
  const { db, storage } = mediaContext();
  const [defaults, lists, config] = await Promise.all([
    readSeoData(db, 'seo.defaults'),
    readSeoData(db, 'seo.lists'),
    instanceSettings(db),
  ]);
  const [image] = defaults.image ? await getMediaViews(db, storage, [defaults.image]) : [];
  return {
    defaults,
    image: image ?? null,
    languages: config.languages.content,
    max: DEFAULT_DESCRIPTION_MAX,
    maxTitle: LIST_TITLE_MAX,
    lists: LIST_ROUTE_KINDS.map((type) => ({
      type,
      ...lists[type],
      /** Empty while the page is switched off. */
      template: config.frontend.routes[type],
      /** The titles while none is entered. */
      titles: Object.fromEntries(
        config.languages.content.map(({ code }) => [code, defaultListTitle(type, code)]),
      ),
    })),
  };
};

export const actions: Actions = {
  defaults: (event) =>
    seoAction(event, SEO_EDIT, 'defaults', async (form, actor) => {
      const media = mediaContext();
      const { languages } = await instanceSettings(media.db);
      await saveSeoDefaults(
        media,
        {
          description: localizedText(
            form,
            'description',
            languages.content.map((l) => l.code),
          ),
          image: text(form, 'image') || null,
        },
        actor,
      );
    }),
  lists: (event) =>
    seoAction(event, SEO_EDIT, 'lists', async (form, actor) => {
      const db = getDatabase();
      const codes = (await instanceSettings(db)).languages.content.map((l) => l.code);
      await saveListPages(
        db,
        Object.fromEntries(
          LIST_ROUTE_KINDS.map((type) => [
            type,
            {
              title: localizedText(form, `${type}.title`, codes),
              description: localizedText(form, `${type}.description`, codes),
            },
          ]),
        ),
        actor,
      );
    }),
};
