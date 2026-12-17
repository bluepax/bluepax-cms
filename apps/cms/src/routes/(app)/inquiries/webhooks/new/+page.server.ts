import { redirect } from '@sveltejs/kit';
import { requirePermission } from '#lib/server/guard.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import {
  createWebhook,
  listWebhooks,
  MAX_WEBHOOKS,
  webhookInput,
} from '#lib/server/modules/inquiries/webhooks/addresses.ts';
import { encryptionKey, getDatabase } from '#lib/server/runtime.ts';
import { resultAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// Adds a push address (docs/adr/0048). A generic address gets its signing secret here, shown in
// the answer to this form only; any other goes on to its page.
export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  return { full: (await listWebhooks(getDatabase())).length >= MAX_WEBHOOKS };
};

export const actions: Actions = {
  create: (event) =>
    resultAction(event, INQUIRIES_MANAGE, 'create', async (form, actor) => {
      const created = await createWebhook(
        getDatabase(),
        encryptionKey(),
        webhookInput(form),
        actor,
      );
      if (!created.secret) redirect(303, `/inquiries/webhooks/${created.id}?created`);
      return created;
    }),
};
