import { error, fail, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { API_MANAGE } from '#lib/server/modules/api/manifest.ts';
import { getDelivery, resendDelivery, WebhookError } from '#lib/server/modules/api/webhooks.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// One webhook delivery (docs/adr/0022): its payload, every attempt with its error and the start
// of the response body, and a resend. Admin only, like the rest of "接入与 API".
export const load: PageServerLoad = async ({ locals, params }) => {
  requirePermission(locals, API_MANAGE);
  const delivery = await getDelivery(getDatabase(), params.id);
  if (!delivery) error(404, m.error_not_found());
  return { delivery };
};

export const actions: Actions = {
  resend: async (event) => {
    const user = requirePermission(event.locals, API_MANAGE);
    let id: string;
    try {
      id = await resendDelivery(getDatabase(), event.params.id, {
        id: user.id,
        ip: clientIp(event),
      });
    } catch (err) {
      if (!(err instanceof WebhookError)) throw err;
      if (err.code === 'not_found') error(404, m.error_not_found());
      return fail(err.code === 'in_progress' ? 409 : 400, { reason: err.code });
    }
    redirect(303, `/integration/webhooks/${id}`);
  },
};
