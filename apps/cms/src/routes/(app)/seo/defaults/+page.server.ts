import { requirePermission } from '#lib/server/guard.ts';
import { exportInstanceConfig } from '#lib/server/instance.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import {
  DEFAULT_DESCRIPTION_MAX,
  readSeoData,
  saveSeoDefaults,
} from '#lib/server/modules/seo/settings.ts';
import { localizedText, text } from '#lib/server/modules/site/forms.ts';
import { SEO_EDIT, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Global defaults (docs/adr/0023): the last fallback of the `seo` object's description per
// language and of its share image (1200×630 JPG, docs/adr/0008).
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, SEO_EDIT);
  const { db, storage } = mediaContext();
  const [defaults, config] = await Promise.all([
    readSeoData(db, 'seo.defaults'),
    exportInstanceConfig(db),
  ]);
  const [image] = defaults.image ? await getMediaViews(db, storage, [defaults.image]) : [];
  return {
    defaults,
    image: image ?? null,
    languages: config.languages.content,
    max: DEFAULT_DESCRIPTION_MAX,
  };
};

export const actions: Actions = {
  defaults: (event) =>
    seoAction(event, SEO_EDIT, 'defaults', async (form, actor) => {
      const media = mediaContext();
      const { languages } = await exportInstanceConfig(media.db);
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
};
