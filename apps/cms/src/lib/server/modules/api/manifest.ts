import { defineModule } from '@bluepax/core';

/** The "接入与 API" page: frontend base URL, Delivery Tokens, preview secret, webhook (admins). */
export const API_MANAGE = 'api.manage';

// api module (chapter 4): the frontend (its base URL), its secrets and its webhook (docs/adr/0022),
// the OpenAPI document and the Delivery API layer (tokens, rate limits, CORS; docs/adr/0012). The
// content endpoints and webhook events are declared by the modules that own them. The form
// key of the inquiries module is issued on the same page while that module is on (docs/adr/0044).
export const apiModule = defineModule({
  id: 'api',
  version: '1.0.0',
  // Delivers the content and settings of these modules.
  dependsOn: ['media', 'pages', 'posts', 'site'],
  migrations: 'api',
  permissions: [{ name: API_MANAGE, kind: 'settings' }],
  menu: [{ label: 'nav_api', href: '/integration', permission: API_MANAGE }],
  endpoints: [
    { method: 'GET', path: '/delivery/v1/routes/resolve' },
    { method: 'GET', path: '/delivery/v1/schema/blocks' },
    { method: 'GET', path: '/delivery/v1/preview/{token}' },
    { method: 'GET', path: '/delivery/v1/openapi.json' },
  ],
  // A visitor searching the site through `GET /search` (docs/adr/0024, 0035).
  conversionEvents: [{ key: 'search', label: 'tracking_event_search' }],
});
