import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { mailEnabled } from '#lib/server/mail/outbox.ts';
import { defaultRuleInput } from '#lib/server/modules/inquiries/forms.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import {
  moveRule,
  readRouting,
  routingOptions,
  saveDefaultRule,
} from '#lib/server/modules/inquiries/routing.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Who an inquiry belongs to and who gets the mail (chapter 11, "归属"; docs/adr/0045): the rules in
// the order they are tried and the default rule.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const db = getDatabase();
  const [routing, options, mail, { inquiries }] = await Promise.all([
    readRouting(db),
    routingOptions(db),
    mailEnabled(db),
    instanceSettings(db),
  ]);
  return {
    ...routing,
    options,
    fields: inquiries.fields.filter((field) => field.type === 'select'),
    mailEnabled: mail,
    created: url.searchParams.has('created'),
    deleted: url.searchParams.has('deleted'),
  };
};

export const actions: Actions = {
  default_rule: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'default_rule', (form, actor) =>
      saveDefaultRule(getDatabase(), defaultRuleInput(form), actor),
    ),
  move: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'move', (form, actor) =>
      moveRule(
        getDatabase(),
        text(form, 'id'),
        text(form, 'direction') === 'up' ? 'up' : 'down',
        actor,
      ),
    ),
};
