import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import {
  readTurnstile,
  saveFormSettings,
  saveTurnstile,
} from '#lib/server/modules/inquiries/definitions.ts';
import { formSettingsInput, turnstileInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { encryptionKey, getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const db = getDatabase();
  const { inquiries } = await instanceSettings(db);
  return {
    builtIn: inquiries.builtIn,
    rateLimit: inquiries.rateLimit,
    turnstile: await readTurnstile(db),
  };
};

export const actions: Actions = {
  form: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'form', (form, actor) =>
      saveFormSettings(getDatabase(), formSettingsInput(form), actor),
    ),
  turnstile: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'turnstile', (form, actor) =>
      saveTurnstile(getDatabase(), turnstileInput(form), encryptionKey(), actor),
    ),
};
