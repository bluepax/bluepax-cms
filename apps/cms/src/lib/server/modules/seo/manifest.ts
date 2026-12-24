import { defineModule } from '@bluepax/core';
import { SEO_DATA_DEFAULTS, SEO_EDIT, SEO_MANAGE } from './settings.ts';

// seo module (chapter 4, docs/adr/0023): the redirect table (301 / 410, CSV import, automatic
// entries for moved and deleted addresses), the 404 log the frontend reports through the Event
// API, the global defaults of the `seo` object, robots, the list of crawlers behind robots.txt
// and the crawler statistics (docs/adr/0057) and the site verification tags (admins only), and the data of sitemap, robots, llms.txt, the redirect table and RSS for the frontend.
// Content health checks belong to the insights dashboards (1.1).
export const seoModule = defineModule({
  id: 'seo',
  version: '1.0.0',
  // Addresses of pages and posts (redirects, sitemap, llms.txt, RSS); the default share image
  // is a media item; the site name and languages come from the site settings.
  dependsOn: ['media', 'pages', 'posts', 'site'],
  migrations: 'seo',
  permissions: [
    { name: SEO_EDIT, kind: 'content' },
    { name: SEO_MANAGE, kind: 'settings' },
  ],
  menu: [{ label: 'nav_seo', href: '/seo', permission: SEO_EDIT }],
  endpoints: [
    { method: 'GET', path: '/delivery/v1/seo/sitemap' },
    { method: 'GET', path: '/delivery/v1/seo/sitemap/{type}' },
    { method: 'GET', path: '/delivery/v1/seo/robots' },
    { method: 'GET', path: '/delivery/v1/seo/crawlers' },
    { method: 'GET', path: '/delivery/v1/seo/llms' },
    { method: 'GET', path: '/delivery/v1/seo/redirects' },
    { method: 'GET', path: '/delivery/v1/feed' },
    { method: 'POST', path: '/delivery/v1/events' },
  ],
  webhookEvents: ['redirects.updated'],
  settings: { ...SEO_DATA_DEFAULTS },
});
