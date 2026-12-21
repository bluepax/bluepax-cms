import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { instanceSettings } from '#lib/server/instance.ts';
import { inquiryMails } from '#lib/server/mail/log.ts';
import {
  addNote,
  assignees,
  deleteInquiry,
  getInquiry,
  updateInquiry,
} from '#lib/server/modules/inquiries/inquiries.ts';
import {
  INQUIRIES_DELETE,
  INQUIRIES_EDIT,
  INQUIRIES_MANAGE,
  INQUIRIES_VIEW,
} from '#lib/server/modules/inquiries/manifest.ts';
import { fieldValues } from '#lib/server/modules/inquiries/values.ts';
import { text } from '#lib/server/modules/site/forms.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { settingsAction, SITE_PERMISSION } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
  const user = requirePermission(locals, INQUIRIES_VIEW);
  const db = getDatabase();
  const found = await getInquiry(db, params.id);
  if (!found) error(404, m.error_not_found());
  const config = await instanceSettings(db);
  const { clientIp, userAgent, fields, honeypotAt, releasedAt, ...inquiry } = found.inquiry;
  const people = await assignees(db);
  return {
    // The key only tells two submissions apart; it is nothing to show.
    inquiry: { ...inquiry, submissionKey: null },
    /** Stopped by the honeypot: `waiting` until it first leaves the spam, then `kept`. */
    trapped: honeypotAt && (releasedAt ? ('kept' as const) : ('waiting' as const)),
    fields: fieldValues(config.inquiries, fields, config.languages.primary),
    // The visitor's address and browser are for admins only.
    technical: can(user, INQUIRIES_MANAGE) ? { clientIp, userAgent } : null,
    /** What became of its mails; admins only, like the mail log. */
    mails: can(user, SITE_PERMISSION) ? await inquiryMails(db, inquiry.id) : null,
    notes: found.notes,
    assignees: people,
    /** Whoever it is assigned to no longer has access: shown, but not offered again. */
    formerAssignee: inquiry.assigneeId !== null && !people.some((p) => p.id === inquiry.assigneeId),
    may: { edit: can(user, INQUIRIES_EDIT), delete: can(user, INQUIRIES_DELETE) },
  };
};

export const actions: Actions = {
  update: (event) =>
    settingsAction(event, INQUIRIES_EDIT, 'update', (form, actor) =>
      updateInquiry(
        getDatabase(),
        event.params.id,
        {
          status: text(form, 'status'),
          assigneeId: text(form, 'assigneeId'),
          seen: { status: text(form, 'seenStatus'), assigneeId: text(form, 'seenAssigneeId') },
        },
        actor,
      ),
    ),
  note: (event) =>
    settingsAction(event, INQUIRIES_EDIT, 'note', (form, actor) =>
      addNote(getDatabase(), event.params.id, text(form, 'note'), actor),
    ),
  delete: (event) =>
    settingsAction(event, INQUIRIES_DELETE, 'delete', async (_form, actor) => {
      await deleteInquiry(getDatabase(), event.params.id, actor);
      redirect(303, '/inquiries?deleted');
    }),
};
