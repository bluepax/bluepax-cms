import { defineModule } from '@bluepax/core';
import { trackingConfigSchema } from '@bluepax/presets';
import { TRACKING_PERMISSION } from './settings.ts';

// tracking module (chapter 4; chapter 13, "追踪"; docs/adr/0035), optional and for admins only:
// the GTM container ID, custom head and body code, the conversion event switches and the hosts
// for the frontend's Content-Security-Policy. No tables, endpoints or jobs of its own: the
// settings are the `tracking` section of the instance configuration and reach the frontend as
// the `tracking` field of `GET /site`. The admin never loads any tracking code.
export const trackingModule = defineModule({
  id: 'tracking',
  version: '1.0.0',
  // Sent with `GET /site`, announced as `site.updated`.
  dependsOn: ['site'],
  permissions: [{ name: TRACKING_PERMISSION, kind: 'settings' }],
  menu: [{ label: 'nav_tracking', href: '/tracking', permission: TRACKING_PERMISSION }],
  settings: { tracking: trackingConfigSchema.parse(undefined) },
});
