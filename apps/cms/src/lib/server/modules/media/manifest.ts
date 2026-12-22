import { defineModule } from '@bluepax/core';
import { DEFAULT_CACHE_DAYS, DEFAULT_UPLOAD_LIMITS_MB } from '@bluepax/presets';

/** Content actions: upload, folders, alt texts, replace and delete (editors have it). */
export const MEDIA_PERMISSION = 'media.edit';
/** Storage settings (chapter 4: "存储设置仅管理员"). */
export const STORAGE_PERMISSION = 'media.storage';

// media module (chapter 4 and 10): upload, folders, localized alt texts, derived files (made by
// the worker, docs/adr/0028), usages; the storage settings are admin only.
export const mediaModule = defineModule({
  id: 'media',
  version: '1.0.0',
  migrations: 'media',
  permissions: [
    { name: MEDIA_PERMISSION, kind: 'content' },
    { name: STORAGE_PERMISSION, kind: 'settings' },
  ],
  menu: [{ label: 'nav_media', href: '/media', permission: MEDIA_PERMISSION }],
  // `media.replaced` on every replacement (docs/adr/0022), `media.processed` when the worker
  // made new derived files of a used item (docs/adr/0028); `media.origin_changed` is declared
  // for the switch of the distribution origin and sent from M3 (R2) on.
  webhookEvents: ['media.replaced', 'media.processed', 'media.origin_changed'],
  // Stored in the `storage` section of the instance configuration (chapter 3).
  settings: {
    'storage.cacheDays': DEFAULT_CACHE_DAYS,
    'storage.uploadLimitsMb': DEFAULT_UPLOAD_LIMITS_MB,
  },
});
