import { requireUser } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { INQUIRIES_MANAGE, INQUIRIES_VIEW } from '#lib/server/modules/inquiries/manifest.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { LayoutServerLoad } from './$types';

// What every inquiries page needs (chapter 11; docs/adr/0044). Each page and action checks its
// own permission, which also answers 404 while the module is off.
export const load: LayoutServerLoad = async ({ locals }) => {
  const user = requireUser(locals);
  const { languages, inquiries, site } = await instanceSettings(getDatabase());
  return {
    languages: languages.content,
    primaryLanguage: languages.primary,
    timeZone: site.timezone,
    businessTypes: inquiries.businessTypes,
    inquiriesNav: { view: can(user, INQUIRIES_VIEW), manage: can(user, INQUIRIES_MANAGE) },
  };
};
