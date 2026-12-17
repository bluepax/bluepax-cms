// Form actions of the settings pages (site module). Admin only: the default editor role has no
// `site.*` permission, so pages, actions and downloads all answer 403 (chapter 12).
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from './guard.ts';
import { clientIp } from './http.ts';
import type { Actor } from './modules/site/settings.ts';
import { InvalidInputError } from './modules/site/values.ts';

export const SITE_PERMISSION = 'site.manage';

/**
 * Runs one settings form. Invalid input comes back as 400 with the form's name and the
 * failing fields, a missing record as 404; `run` may redirect. The name tells the page which
 * of its forms the result belongs to; it may depend on the form, e.g. `location:<id>`.
 */
export function siteAction(
  event: RequestEvent,
  formName: string | ((form: FormData) => string),
  run: (form: FormData, actor: Actor) => Promise<unknown>,
) {
  return settingsAction(event, SITE_PERMISSION, formName, run);
}

/** siteAction for the settings-like forms of another module, under that module's permission. */
export async function settingsAction(
  event: RequestEvent,
  permission: string,
  formName: string | ((form: FormData) => string),
  run: (form: FormData, actor: Actor) => Promise<unknown>,
) {
  const outcome = await resultAction(event, permission, formName, async (form, actor) => {
    await run(form, actor);
    return null;
  });
  return 'result' in outcome ? { saved: outcome.saved } : outcome;
}

/**
 * settingsAction whose page shows what `run` returns, such as a secret made this once:
 * `{ saved, result }`.
 */
export async function resultAction<T>(
  event: RequestEvent,
  permission: string,
  formName: string | ((form: FormData) => string),
  run: (form: FormData, actor: Actor) => Promise<T>,
) {
  const user = requirePermission(event.locals, permission);
  const form = await event.request.formData();
  const name = typeof formName === 'string' ? formName : formName(form);
  try {
    return { saved: name, result: await run(form, { id: user.id, ip: clientIp(event) }) };
  } catch (err) {
    if (!(err instanceof InvalidInputError)) throw err;
    if (err.fields.includes('not_found')) error(404, m.error_not_found());
    return fail(400, {
      failed: name,
      invalid: err.fields,
      ...(err.reason && { reason: err.reason }),
      ...(err.details && { details: err.details }),
    });
  }
}
