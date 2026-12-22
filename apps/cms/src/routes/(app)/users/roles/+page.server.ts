import { audit } from '#lib/server/audit.ts';
import { accountFailure } from '#lib/server/forms.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { registry } from '#lib/server/modules.ts';
import {
  createRole,
  deleteRole,
  listRoles,
  updateRole,
} from '#lib/server/modules/users/accounts.ts';
import { permissionModule } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

/**
 * The permission points that can be ticked: those declared by the manifests of the active
 * modules. The ones of a module that is switched off are not offered (chapter 4, "模块开关").
 */
function declaredPermissions(inactive: ReadonlySet<string> = new Set()) {
  return registry
    .all()
    .filter((module) => !inactive.has(module.id))
    .flatMap((module) => (module.permissions ?? []).map((p) => ({ ...p, module: module.id })));
}

function chosenPermissions(form: FormData, inactive: ReadonlySet<string>): string[] {
  const known = new Set(declaredPermissions(inactive).map((p) => p.name));
  return form
    .getAll('permission')
    .filter((p): p is string => typeof p === 'string' && known.has(p));
}

/**
 * What a role holds of modules that are switched off. The form cannot show these, so a save
 * keeps them as they are: they count again once the module is back.
 */
async function keptPermissions(roleId: string, inactive: ReadonlySet<string>): Promise<string[]> {
  if (inactive.size === 0) return [];
  const role = (await listRoles(getDatabase())).find((r) => r.id === roleId);
  return (role?.permissions ?? []).filter((p) => inactive.has(permissionModule(p)));
}

export const load: PageServerLoad = async ({ locals }) => {
  const user = requirePermission(locals, 'users.manage');
  const inactive = user.inactiveModules ?? new Set<string>();
  const permissions = declaredPermissions(inactive);
  const offered = new Set(permissions.map((p) => p.name));
  const roles = await listRoles(getDatabase());
  return {
    roles: roles.map((role) => ({
      ...role,
      permissions: role.permissions.filter((p) => offered.has(p)),
    })),
    permissions,
  };
};

export const actions: Actions = {
  create: async (event) => {
    const actor = requirePermission(event.locals, 'users.manage');
    const form = await event.request.formData();
    const input = {
      key: field(form, 'key'),
      name: field(form, 'name'),
      permissions: chosenPermissions(form, actor.inactiveModules ?? new Set()),
    };
    const db = getDatabase();
    let id: string;
    try {
      id = await createRole(db, input);
    } catch (error) {
      return accountFailure(error, { values: input });
    }
    await audit(db, {
      action: 'roles.create',
      actorId: actor.id,
      targetType: 'role',
      targetId: id,
      details: input,
      ip: clientIp(event),
    });
    return { saved: 'create' };
  },

  update: async (event) => {
    const actor = requirePermission(event.locals, 'users.manage');
    const form = await event.request.formData();
    const id = field(form, 'id');
    const inactive = actor.inactiveModules ?? new Set<string>();
    const input = {
      name: field(form, 'name'),
      permissions: [...chosenPermissions(form, inactive), ...(await keptPermissions(id, inactive))],
    };
    const db = getDatabase();
    try {
      await updateRole(db, id, input);
    } catch (error) {
      return accountFailure(error);
    }
    await audit(db, {
      action: 'roles.update',
      actorId: actor.id,
      targetType: 'role',
      targetId: id,
      details: input,
      ip: clientIp(event),
    });
    return { saved: 'update' };
  },

  delete: async (event) => {
    const actor = requirePermission(event.locals, 'users.manage');
    const form = await event.request.formData();
    const id = field(form, 'id');
    const db = getDatabase();
    try {
      await deleteRole(db, id);
    } catch (error) {
      return accountFailure(error);
    }
    await audit(db, {
      action: 'roles.delete',
      actorId: actor.id,
      targetType: 'role',
      targetId: id,
      ip: clientIp(event),
    });
    return { saved: 'delete' };
  },
};
