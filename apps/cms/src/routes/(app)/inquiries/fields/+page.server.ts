import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { moveField } from '#lib/server/modules/inquiries/definitions.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const { inquiries } = await instanceSettings(getDatabase());
  return {
    builtIn: inquiries.builtIn,
    fields: inquiries.fields,
    deleted: url.searchParams.has('deleted'),
  };
};

export const actions: Actions = {
  move: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'move', (form, actor) =>
      moveField(
        getDatabase(),
        text(form, 'key'),
        text(form, 'direction') === 'up' ? 'up' : 'down',
        actor,
      ),
    ),
};
