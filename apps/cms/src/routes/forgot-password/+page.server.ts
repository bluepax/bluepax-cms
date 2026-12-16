// Asking for a link to reset the password (docs/adr/0043). Only there while SMTP is set up;
// otherwise an admin sets a new password. Every address gets the same answer after the same time.
import { error, fail, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { field } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { resetLimiter } from '#lib/server/modules/users/limits.ts';
import {
  requestPasswordReset,
  RESET_KEY_PURPOSE,
  RESET_LIMIT,
  RESET_TTL_MS,
} from '#lib/server/modules/users/password-reset.ts';
import { getDatabase, resetByMail, signingKey } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.user) redirect(303, '/');
  if (!(await resetByMail())) error(404, m.error_not_found());
  return { minutes: RESET_TTL_MS / 60_000, limit: RESET_LIMIT };
};

export const actions: Actions = {
  default: async (event) => {
    if (!(await resetByMail())) error(404, m.error_not_found());
    const ip = clientIp(event);
    const limit = resetLimiter.hit(ip ?? 'unknown');
    if (!limit.allowed) {
      return fail(429, { sent: false, minutes: Math.ceil(limit.retryAfterMs / 60_000) });
    }
    const email = field(await event.request.formData(), 'email');
    await requestPasswordReset(getDatabase(), { email, ip, key: signingKey(RESET_KEY_PURPOSE) });
    return { sent: true, minutes: 0 };
  },
};
