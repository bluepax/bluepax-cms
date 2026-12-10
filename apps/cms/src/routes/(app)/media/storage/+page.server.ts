import { requirePermission } from '#lib/server/guard.ts';
import { STORAGE_PERMISSION, mediaAction, mediaContext } from '#lib/server/media-actions.ts';
import { storageStats } from '#lib/server/modules/media/library.ts';
import {
  readR2Settings,
  removeR2Settings,
  saveR2Settings,
  testR2Connection,
} from '#lib/server/modules/media/r2.ts';
import { readStorageConfig, saveStorageSettings } from '#lib/server/modules/media/storage.ts';
import { integer } from '#lib/server/modules/site/forms.ts';
import { siteTimeZone } from '#lib/server/instance.ts';
import { encryptionKey, r2EndpointOverride } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

const text = (form: FormData, name: string) => String(form.get(name) ?? '');
const r2Options = () => ({ key: encryptionKey(), endpoint: r2EndpointOverride() });

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, STORAGE_PERMISSION);
  const { db, storage } = mediaContext();
  const [config, stats, r2, timeZone] = await Promise.all([
    readStorageConfig(db),
    storageStats(db),
    readR2Settings(db, encryptionKey()),
    siteTimeZone(db),
  ]);
  return {
    config,
    local: stats.find((s) => s.driver === storage.name) ?? { objects: 0, bytes: 0 },
    r2,
    timeZone,
    /** BLUEPAX_R2_ENDPOINT is set: R2 requests go to a local S3 emulator. */
    r2Endpoint: r2EndpointOverride() ?? null,
  };
};

export const actions: Actions = {
  save: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'save', (form, actor) =>
      saveStorageSettings(
        mediaContext().db,
        {
          cacheDays: integer(form, 'cacheDays'),
          uploadLimitsMb: {
            image: integer(form, 'image'),
            document: integer(form, 'document'),
            video: integer(form, 'video'),
          },
        },
        actor,
      ),
    ),
  r2Save: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'r2Save', async (form, actor) => {
      await saveR2Settings(
        mediaContext().db,
        {
          accountId: text(form, 'accountId'),
          jurisdiction: text(form, 'jurisdiction'),
          accessKeyId: text(form, 'accessKeyId'),
          secretAccessKey: text(form, 'secretAccessKey'),
          bucket: text(form, 'bucket'),
          publicBaseUrl: text(form, 'publicBaseUrl'),
        },
        actor,
        r2Options(),
      );
    }),
  r2Test: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'r2Test', async (_form, actor) => {
      const result = await testR2Connection(mediaContext().db, actor, r2Options());
      return { tested: result?.status ?? null };
    }),
  r2Remove: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'r2Remove', (_form, actor) =>
      removeR2Settings(mediaContext().db, actor),
    ),
};
