import { fail } from '@sveltejs/kit';
import { availableBlocks, setAvailableBlocks } from '#lib/server/available-blocks.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { moduleSwitches, ModuleSwitchError, switchModule } from '#lib/server/module-switches.ts';
import { registry } from '#lib/server/modules.ts';
import { syncAfterSwitchingOn } from '#lib/server/modules/insights/sources.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import { getDatabase, getJobs } from '#lib/server/runtime.ts';
import { SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Switches of the optional modules and the available blocks (chapter 4, "模块开关";
// docs/adr/0035, docs/adr/0037). Admin only.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, SITE_PERMISSION);
  const db = getDatabase();
  return {
    modules: await moduleSwitches(db, registry),
    blocks: await availableBlocks(db, registry),
  };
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
      // The dashboards are back: their data sources catch up now, not at their next daily time.
      if (result.changed && enabled && id === 'insights') {
        await syncAfterSwitchingOn(getDatabase(), getJobs());
      }
      return {
        saved: enabled ? 'enabled' : 'disabled',
        module: id,
        granted: result.granted,
        blocksAdded: result.blocksAdded,
      };
    } catch (error) {
      if (!(error instanceof ModuleSwitchError)) throw error;
      // Asking for the confirmation is no failure of the form: the page shows the question.
      return fail(error.code === 'confirm_required' ? 409 : 400, {
        failed: 'modules',
        error: error.code,
        module: id,
        modules: error.details.modules ?? [],
        count: error.details.count ?? 0,
        blocks: [] as string[],
      });
    }
  },

  // The available blocks. Unticking blocks that content uses asks first, like switching off.
  blocks: async (event) => {
    const user = requirePermission(event.locals, SITE_PERMISSION);
    const form = await event.request.formData();
    const blocks = form
      .getAll('blocks')
      .filter((value): value is string => typeof value === 'string');
    const confirm = field(form, 'confirm');
    try {
      const result = await setAvailableBlocks(
        getDatabase(),
        registry,
        { blocks, confirm: /^\d{1,9}$/.test(confirm) ? Number(confirm) : null },
        { id: user.id, ip: clientIp(event) },
      );
      return {
        saved: result.changed ? 'blocks' : 'blocks_unchanged',
        module: '',
        granted: [] as string[],
        blocksAdded: [] as string[],
      };
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      const count = error.details?.count;
      return fail(error.reason === 'confirm_required' ? 409 : 400, {
        failed: 'blocks',
        error: error.reason ?? 'unknown_block',
        module: '',
        modules: [],
        count: typeof count === 'number' ? count : 0,
        // What was ticked, so the page can ask and send the same list again.
        blocks,
      });
    }
  },
};
