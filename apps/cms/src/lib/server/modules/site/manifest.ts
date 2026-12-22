import { defineModule } from '@bluepax/core';
import { SITE_DATA_DEFAULTS } from './settings.ts';

// site module (chapter 4): site type, name, languages, publisher, legal entities and locations,
// contact details, instant messaging, social links, navigation, footer, branding, time zone,
// SMTP, the export of the instance configuration, and the database backups ("设置 → 备份",
// docs/adr/0019). Admin only: editors get nothing here.
export const siteModule = defineModule({
  id: 'site',
  version: '1.0.0',
  // Logo, site icon and publisher logo are media items (docs/adr/0008); menu items link to
  // pages (docs/adr/0009), post categories and posts, and the Person publisher is an author
  // (docs/adr/0010).
  dependsOn: ['media', 'pages', 'posts'],
  migrations: 'site',
  permissions: [
    { name: 'site.manage', kind: 'settings' },
    // Downloading a backup hands out the whole database, so it is a permission of its own.
    { name: 'site.backups', kind: 'settings' },
  ],
  jobs: ['backup'],
  menu: [{ label: 'nav_settings', href: '/settings', permission: 'site.manage' }],
  endpoints: [{ method: 'GET', path: '/delivery/v1/site' }],
  // On changes of what `GET /site` returns: settings, site data, menus, entities and locations,
  // the main author (docs/adr/0022).
  webhookEvents: ['site.updated'],
  // Clicks on what the site settings give the frontend: the instant messaging channel, the
  // phone number and the e-mail address (chapter 13; docs/adr/0035).
  conversionEvents: [
    { key: 'im_click', label: 'tracking_event_im_click' },
    { key: 'phone_click', label: 'tracking_event_phone_click' },
    { key: 'email_click', label: 'tracking_event_email_click' },
  ],
  settings: { ...SITE_DATA_DEFAULTS, 'site.smtp': null },
});
