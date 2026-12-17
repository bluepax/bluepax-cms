import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { ruleInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import {
  deleteRule,
  readRouting,
  routingOptions,
  saveRule,
} from '#lib/server/modules/inquiries/routing.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const db = getDatabase();
  const [routing, options, { inquiries }] = await Promise.all([
    readRouting(db),
    routingOptions(db),
    instanceSettings(db),
  ]);
  const rule = routing.rules.find((entry) => entry.id === params.id);
  if (!rule) error(404, m.error_not_found());
  return { rule, options, fields: inquiries.fields.filter((field) => field.type === 'select') };
};

export const actions: Actions = {
  rule: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'rule', (form, actor) =>
      saveRule(getDatabase(), event.params.id, ruleInput(form), actor),
    ),
  delete: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'delete', async (_form, actor) => {
      await deleteRule(getDatabase(), event.params.id, actor);
      redirect(303, '/inquiries/routing?deleted');
    }),
};
