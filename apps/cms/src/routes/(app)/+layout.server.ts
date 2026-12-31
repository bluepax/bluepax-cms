import { requireUser } from '#lib/server/guard.ts';
import { activeModules, instanceSettings } from '#lib/server/instance.ts';
import { adminMenu } from '#lib/server/menu.ts';
import { registry } from '#lib/server/modules.ts';
import { AI_USE } from '#lib/server/modules/ai/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
  const user = requireUser(locals);
  // The menu comes from the manifests of active modules, filtered by the user's permissions.
  const db = getDatabase();
  const [active, settings] = await Promise.all([activeModules(db, registry), instanceSettings(db)]);
  const menu = adminMenu(
    user,
    registry.all().filter((module) => active.has(module.id)),
  );
  return {
    user: { displayName: user.displayName, email: user.email, roleName: user.role.name },
    menu,
    // Every time in the admin is shown in the account's time zone (formatDate in lib/ui.ts), so
    // lists, editors and the home page agree, and server and browser render the same text.
    timeZone: locals.timeZone,
    timeZoneAuto: user.timeZone === null,
    // Forms of names show "Translate with AI" (chapter 14); the module off counts as no permission.
    aiFill: can(user, AI_USE),
    contentPrimary: settings.languages.primary,
  };
};
