import { fail } from '@sveltejs/kit';
import { TRACKING_CODE_MAX_BYTES, TRACKING_CSP_DOMAINS_MAX } from '@bluepax/presets';
import { requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { activeModules } from '#lib/server/instance.ts';
import { registry } from '#lib/server/modules.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import {
  conversionEventSwitches,
  readTracking,
  saveTracking,
  TRACKING_PERMISSION,
  trackingWarnings,
} from '#lib/server/modules/tracking/settings.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// Tracking settings (chapter 13, "追踪"; docs/adr/0035): admins only, and only while the module
// is on (404 otherwise). Nothing entered here is ever output by the admin itself.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, TRACKING_PERMISSION);
  const db = getDatabase();
  const tracking = await readTracking(db);
  return {
    tracking,
    events: conversionEventSwitches(tracking, registry, await activeModules(db, registry)),
    warnings: trackingWarnings(tracking),
    limits: { codeBytes: TRACKING_CODE_MAX_BYTES, cspDomains: TRACKING_CSP_DOMAINS_MAX },
  };
};

/** A textarea as typed, with the line breaks browsers submit (CRLF) written as LF. */
function code(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.replaceAll('\r\n', '\n') : '';
}

export const actions: Actions = {
  save: async (event) => {
    const user = requirePermission(event.locals, TRACKING_PERMISSION);
    const form = await event.request.formData();
    const container = form.get('gtmContainerId');
    const cspDomains = code(form, 'cspDomains')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const db = getDatabase();
    try {
      const { warnings } = await saveTracking(
        db,
        registry,
        await activeModules(db, registry),
        {
          gtmContainerId: typeof container === 'string' ? container : '',
          headCode: code(form, 'headCode'),
          bodyCode: code(form, 'bodyCode'),
          events: form.getAll('events').filter((key): key is string => typeof key === 'string'),
          cspDomains,
        },
        { id: user.id, ip: clientIp(event) },
      );
      return { saved: 'tracking', warnings };
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      // `cspDomains.3` names the fourth line that was not empty; `cspDomains` alone: too many.
      const badHosts = error.fields.flatMap((field) => {
        const index = /^cspDomains\.(\d+)$/.exec(field)?.[1];
        const line = index === undefined ? undefined : cspDomains[Number(index)];
        return line === undefined ? [] : [line];
      });
      return fail(400, { failed: 'tracking', invalid: error.fields, badHosts });
    }
  },
};
