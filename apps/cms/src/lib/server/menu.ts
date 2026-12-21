// The admin menu (chapter 3): the menu items of the active modules' manifests that the user may
// see. A module can declare several items with the same label, one per section and permission
// (the catalog: items, categories, definitions); the user gets one entry per label, leading to
// the first of them they may open.
import type { ModuleManifest } from '@bluepax/core';
import { can, type AuthUser } from './modules/users/auth.ts';

export interface AdminMenuItem {
  /** Message key of the label. */
  label: string;
  href: string;
}

export function adminMenu(
  user: Pick<AuthUser, 'role' | 'permissions' | 'inactiveModules'>,
  modules: readonly ModuleManifest[],
): AdminMenuItem[] {
  const menu: AdminMenuItem[] = [];
  for (const item of modules.flatMap((module) => module.menu ?? [])) {
    if (!can(user, item.permission)) continue;
    if (menu.some((entry) => entry.label === item.label)) continue;
    menu.push({ label: item.label, href: item.href });
  }
  return menu;
}
