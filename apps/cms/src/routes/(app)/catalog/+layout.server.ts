import { CATALOG_CATEGORIES, CATALOG_EDIT, CATALOG_MANAGE } from '#lib/server/catalog-actions.ts';
import { requireUser } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { LayoutServerLoad } from './$types';

// What every catalog page needs (chapter 4; docs/adr/0037): the content languages and which
// sections of the module the user may open. Each page and action checks its own permission,
// which also answers 404 while the module is off.
export const load: LayoutServerLoad = async ({ locals }) => {
  const user = requireUser(locals);
  const { languages, inquiries } = await instanceSettings(getDatabase());
  return {
    languages: languages.content,
    primaryLanguage: languages.primary,
    /** For the default business type; null while the inquiries module is off. */
    businessTypes: user.inactiveModules?.has('inquiries') ? null : inquiries.businessTypes,
    catalogNav: {
      items: can(user, CATALOG_EDIT),
      categories: can(user, CATALOG_CATEGORIES),
      manage: can(user, CATALOG_MANAGE),
    },
  };
};
