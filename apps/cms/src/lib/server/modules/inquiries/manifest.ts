import { defineModule } from '@bluepax/core';
import { inquiriesConfigSchema } from '@bluepax/presets';

/** See the list, the statistics and every inquiry. */
export const INQUIRIES_VIEW = 'inquiries.view';
/** Change the status, write notes, assign. */
export const INQUIRIES_EDIT = 'inquiries.edit';
export const INQUIRIES_EXPORT = 'inquiries.export';
/** Delete an inquiry for good, with its notes. */
export const INQUIRIES_DELETE = 'inquiries.delete';
/**
 * Business types, form fields, limits, Turnstile: settings, admins only. It also shows the
 * visitor's address and browser, which nobody else sees.
 */
export const INQUIRIES_MANAGE = 'inquiries.manage';

// inquiries module (chapter 4; chapter 11; docs/adr/0044), optional: the form definition in the
// instance configuration, the Inquiry API that takes submissions with the form key, and the
// list in the admin. Mails are the core's (docs/adr/0043) and the instant messaging channel is
// the site module's; both work without this module. While it is off the API answers 404 and
// `GET /site` gives out no form; nothing stored is touched.
export const inquiriesModule = defineModule({
  id: 'inquiries',
  version: '1.0.0',
  // The form is part of `GET /site`; the form key is issued on the "接入与 API" page.
  dependsOn: ['site', 'api'],
  migrations: 'inquiries',
  permissions: [
    { name: INQUIRIES_VIEW, kind: 'content' },
    { name: INQUIRIES_EDIT, kind: 'content' },
    { name: INQUIRIES_EXPORT, kind: 'content' },
    { name: INQUIRIES_DELETE, kind: 'content' },
    { name: INQUIRIES_MANAGE, kind: 'settings' },
  ],
  // One entry "询盘": it opens the first section the user may use (see adminMenu).
  menu: [
    { label: 'nav_inquiries', href: '/inquiries', permission: INQUIRIES_VIEW },
    { label: 'nav_inquiries', href: '/inquiries/fields', permission: INQUIRIES_MANAGE },
  ],
  endpoints: [{ method: 'POST', path: '/inquiry/v1/inquiries' }],
  conversionEvents: [{ key: 'inquiry_submit', label: 'tracking_event_inquiry_submit' }],
  settings: { inquiries: inquiriesConfigSchema.parse(undefined) },
});
