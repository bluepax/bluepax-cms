import { requireUser } from '#lib/server/guard.ts';
import { activeModules } from '#lib/server/instance.ts';
import { adminMenu } from '#lib/server/menu.ts';
import { registry } from '#lib/server/modules.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
  const user = requireUser(locals);
  // The menu comes from the manifests of active modules, filtered by the user's permissions.
  const active = await activeModules(getDatabase(), registry);
  const menu = adminMenu(
    user,
    registry.all().filter((module) => active.has(module.id)),
  );
  return {
    user: { displayName: user.displayName, email: user.email, roleName: user.role.name },
    menu,
  };
};
