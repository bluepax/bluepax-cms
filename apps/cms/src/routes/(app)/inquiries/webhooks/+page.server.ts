import { requirePermission } from '#lib/server/guard.ts';
import { INQUIRIES_MANAGE } from '#lib/server/modules/inquiries/manifest.ts';
import {
  listPushes,
  listWebhooks,
  MAX_WEBHOOKS,
  resendAllFailed,
  resendPush,
} from '#lib/server/modules/inquiries/webhooks/addresses.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { resultAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// "询盘 → 推送" (chapter 11, "推送"; docs/adr/0048): the push addresses and the record of pushes
// with resends. Admins only (`inquiries.manage`): editors get 403, also for every form.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, INQUIRIES_MANAGE);
  const db = getDatabase();
  const failedOnly = url.searchParams.get('pushes') === 'failed';
  const [webhooks, pushes] = await Promise.all([
    listWebhooks(db),
    listPushes(db, { failedOnly, page: Number(url.searchParams.get('page')) || 1 }),
  ]);
  return {
    webhooks,
    pushes,
    failedOnly,
    full: webhooks.length >= MAX_WEBHOOKS,
    deleted: url.searchParams.has('deleted'),
  };
};

export const actions: Actions = {
  resend: (event) =>
    resultAction(event, INQUIRIES_MANAGE, 'resend', (form, actor) =>
      resendPush(getDatabase(), text(form, 'id'), actor),
    ),
  resendAll: (event) =>
    resultAction(event, INQUIRIES_MANAGE, 'resendAll', (_form, actor) =>
      resendAllFailed(getDatabase(), actor),
    ),
};
