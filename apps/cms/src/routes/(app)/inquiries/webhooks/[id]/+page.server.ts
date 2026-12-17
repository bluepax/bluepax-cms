import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import {
  deleteWebhook,
  listWebhooks,
  rotateWebhookSecret,
  updateWebhook,
  webhookInput,
} from '#lib/server/modules/inquiries/webhooks/addresses.ts';
import { sendTestMessage } from '#lib/server/modules/inquiries/webhooks/deliveries.ts';
import { encryptionKey, getDatabase, pushServices } from '#lib/server/runtime.ts';
import { resultAction, settingsAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// One push address (docs/adr/0048): its settings, signing secret, test message and deletion.
export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const webhook = (await listWebhooks(getDatabase())).find((entry) => entry.id === params.id);
  if (!webhook) error(404, m.error_not_found());
  return { webhook, created: url.searchParams.has('created') };
};

export const actions: Actions = {
  save: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'save', (form, actor) =>
      updateWebhook(getDatabase(), encryptionKey(), event.params.id, webhookInput(form), actor),
    ),
  delete: (event) =>
    settingsAction(event, INQUIRIES_MANAGE, 'delete', async (_form, actor) => {
      await deleteWebhook(getDatabase(), event.params.id, actor);
      redirect(303, '/inquiries/webhooks?deleted');
    }),
  secret: (event) =>
    // Shown once, in this response only.
    resultAction(event, INQUIRIES_MANAGE, 'secret', (_form, actor) =>
      rotateWebhookSecret(getDatabase(), encryptionKey(), event.params.id, actor),
    ),
  test: (event) =>
    resultAction(event, INQUIRIES_MANAGE, 'test', async (_form, actor) => {
      const outcome = await sendTestMessage(pushServices(), event.params.id, actor);
      if (!outcome.delivered && outcome.error === 'webhook_deleted')
        error(404, m.error_not_found());
      return outcome;
    }),
};
