// The page a reset link opens (docs/adr/0043). Opening it changes nothing: mail scanners open links
// too. The form uses the link up, ends every session of the account and leads to the login page,
// where two-step verification asks for its code as always.
import { fail, redirect } from '@sveltejs/kit';
import { secretField } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { AccountError } from '#lib/server/modules/users/accounts.ts';
import { resetPassword, usableReset } from '#lib/server/modules/users/password-reset.ts';
import { getDatabase, resetByMail } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, setHeaders }) => {
  // The address holds the token: nothing on the way may keep the page.
  setHeaders({ 'cache-control': 'no-store' });
  const token = url.searchParams.get('token') ?? '';
  const reset = token ? await usableReset(getDatabase(), { token }, new Date()) : null;
  return { email: reset?.email ?? null, canRequest: await resetByMail() };
};

export const actions: Actions = {
  default: async (event) => {
    const form = await event.request.formData();
    const password = secretField(form, 'password');
    if (password !== secretField(form, 'repeat')) return fail(400, { error: 'mismatch' });
    try {
      const done = await resetPassword(getDatabase(), {
        token: event.url.searchParams.get('token') ?? '',
        password,
        ip: clientIp(event),
      });
      if (!done) return fail(400, { error: 'invalid' });
    } catch (err) {
      if (err instanceof AccountError) return fail(400, { error: err.code as string });
      throw err;
    }
    redirect(303, '/login?reset=done');
  },
};
