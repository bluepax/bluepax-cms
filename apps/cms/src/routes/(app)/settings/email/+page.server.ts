import { fail } from '@sveltejs/kit';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { listMails, MAIL_LIST_LIMIT, MailLogError, sendTestMail } from '#lib/server/mail/log.ts';
import { MAIL_RETENTION_DAYS } from '#lib/server/mail/relay.ts';
import { smtpInput } from '#lib/server/modules/site/forms.ts';
import { clearSmtp, readSmtp, saveSmtp } from '#lib/server/modules/site/settings.ts';
import { testMailLimiter } from '#lib/server/modules/users/limits.ts';
import { encryptionKey, getDatabase, mailServices } from '#lib/server/runtime.ts';
import { SITE_PERMISSION, siteAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const user = requirePermission(locals, SITE_PERMISSION);
  const db = getDatabase();
  const failedOnly = url.searchParams.get('mails') === 'failed';
  const [smtp, mails] = await Promise.all([readSmtp(db), listMails(db, { failedOnly })]);
  return {
    smtp,
    mails,
    failedOnly,
    limits: { count: MAIL_LIST_LIMIT, days: MAIL_RETENTION_DAYS },
    ownEmail: user.email,
  };
};

export const actions: Actions = {
  save: (event) =>
    siteAction(event, 'smtp', (form, actor) => {
      const { settings, password } = smtpInput(form);
      return saveSmtp(getDatabase(), settings, password, encryptionKey(), actor);
    }),
  clear: (event) => siteAction(event, 'clear', (_form, actor) => clearSmtp(getDatabase(), actor)),
  // Sends with the saved settings while the admin waits, see docs/adr/0043.
  test: async (event) => {
    const user = requirePermission(event.locals, SITE_PERMISSION);
    const to = field(await event.request.formData(), 'to');
    const limit = testMailLimiter.hit(user.id);
    if (!limit.allowed) {
      const minutes = Math.ceil(limit.retryAfterMs / 60_000);
      return fail(429, { test: { ok: false, error: 'limited', detail: null, minutes } });
    }
    const failed = (error: string, detail: string | null = null) =>
      fail(400, { test: { ok: false, error, detail, minutes: 0 } });
    try {
      const failure = await sendTestMail(
        mailServices(),
        { to, locale: user.locale },
        { id: user.id, ip: clientIp(event) },
      );
      if (failure) return failed(failure.code, failure.detail);
    } catch (err) {
      if (err instanceof MailLogError) return failed(err.code);
      throw err;
    }
    return { test: { ok: true, error: null, detail: null, minutes: 0 } };
  },
};
