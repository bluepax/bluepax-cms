import { defineModule } from '@bluepax/core';
import { regionsConfigSchema } from '@bluepax/presets';

/** The module's only permission: settings, so admins only (chapter 3: "编辑" is ✗). */
export const REGIONS_PERMISSION = 'regions.manage';

// regions module (chapter 3; chapter 4, "区域与分部"; docs/adr/0036), optional and for admins
// only: region groups and their offices, the relation types offices can have, `GET /regions`
// and block 10 "服务网络". Regions and offices are site data that is live once saved.
export const regionsModule = defineModule({
  id: 'regions',
  version: '1.0.0',
  // Office logos are media items; the service network block also shows the site module's
  // legal entities and sits on pages.
  dependsOn: ['media', 'pages', 'site'],
  migrations: 'regions',
  permissions: [{ name: REGIONS_PERMISSION, kind: 'settings' }],
  menu: [{ label: 'nav_regions', href: '/regions', permission: REGIONS_PERMISSION }],
  endpoints: [{ method: 'GET', path: '/delivery/v1/regions' }],
  blocks: ['service-network'],
  webhookEvents: ['regions.updated'],
  settings: { regions: regionsConfigSchema.parse(undefined) },
});
