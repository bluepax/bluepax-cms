import { error, fail, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { getMail, MailLogError, resendMail } from '#lib/server/mail/log.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

// One mail of the log (docs/adr/0043): to whom, the result and why it failed, and sending a failed
// one again. Its text and links are not kept.
export const load: PageServerLoad = async ({ locals, params }) => {
  requirePermission(locals, SITE_PERMISSION);
  const mail = await getMail(getDatabase(), params.id);
  if (!mail) error(404, m.error_not_found());
  return { mail };
};

export const actions: Actions = {
  resend: async (event) => {
    const user = requirePermission(event.locals, SITE_PERMISSION);
    let id: string;
    try {
      id = await resendMail(getDatabase(), event.params.id, { id: user.id, ip: clientIp(event) });
    } catch (err) {
      if (!(err instanceof MailLogError)) throw err;
      if (err.code === 'not_found') error(404, m.error_not_found());
      return fail(409, { reason: err.code });
    }
    redirect(303, `/settings/email/${id}`);
  },
};
