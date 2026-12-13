import { fail } from '@sveltejs/kit';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { moduleSwitches, ModuleSwitchError, switchModule } from '#lib/server/module-switches.ts';
import { registry } from '#lib/server/modules.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Switches of the optional modules (chapter 3, "模块开关"; docs/adr/0035). Admin only.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, SITE_PERMISSION);
  return { modules: await moduleSwitches(getDatabase(), registry) };
};

export const actions: Actions = {
  switch: async (event) => {
    const user = requirePermission(event.locals, SITE_PERMISSION);
    const form = await event.request.formData();
    const id = field(form, 'id');
    const enabled = field(form, 'enabled') === 'true';
    const confirm = field(form, 'confirm');
    try {
      const result = await switchModule(
        getDatabase(),
        registry,
        { id, enabled, confirm: /^\d{1,9}$/.test(confirm) ? Number(confirm) : null },
        { id: user.id, ip: clientIp(event) },
      );
      return { saved: enabled ? 'enabled' : 'disabled', module: id, granted: result.granted };
    } catch (error) {
      if (!(error instanceof ModuleSwitchError)) throw error;
      // Asking for the confirmation is no failure of the form: the page shows the question.
      return fail(error.code === 'confirm_required' ? 409 : 400, {
        failed: 'modules',
        error: error.code,
        module: id,
        modules: error.details.modules ?? [],
        count: error.details.count ?? 0,
      });
    }
  },
};
