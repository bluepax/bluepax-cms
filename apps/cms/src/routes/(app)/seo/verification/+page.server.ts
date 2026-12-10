import { requirePermission } from '#lib/server/guard.ts';
import {
  MAX_OTHER_TAGS,
  readSeoData,
  saveVerification,
  VERIFICATION_ENGINES,
} from '#lib/server/modules/seo/settings.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_MANAGE, seoAction } from '#lib/server/seo-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Site verification tags (docs/adr/0023), sent to the frontend in `GET /site`. Admin only
// (chapter 12).
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, SEO_MANAGE);
  return {
    verification: await readSeoData(getDatabase(), 'seo.verification'),
    engines: VERIFICATION_ENGINES,
    maxOthers: MAX_OTHER_TAGS,
  };
};

export const actions: Actions = {
  verification: (event) =>
    seoAction(event, SEO_MANAGE, 'verification', async (form, actor) => {
      const others = Array.from({ length: MAX_OTHER_TAGS }, (_, i) => ({
        name: text(form, `others.${i}.name`),
        content: text(form, `others.${i}.content`),
      })).filter((o) => o.name !== '' || o.content !== '');
      await saveVerification(
        getDatabase(),
        {
          google: text(form, 'google'),
          bing: text(form, 'bing'),
          baidu: text(form, 'baidu'),
          yandex: text(form, 'yandex'),
          others,
        },
        actor,
      );
    }),
};
