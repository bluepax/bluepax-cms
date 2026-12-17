import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { ruleInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { routingOptions, saveRule } from '#lib/server/modules/inquiries/routing.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const db = getDatabase();
  const [options, { inquiries }] = await Promise.all([routingOptions(db), instanceSettings(db)]);
  return { options, fields: inquiries.fields.filter((field) => field.type === 'select') };
};

export const actions: Actions = {
  default: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'rule', async (form, actor) => {
      await saveRule(getDatabase(), null, ruleInput(form), actor);
      redirect(303, '/inquiries/routing?created');
    }),
};
