import { requirePermission } from '#lib/server/guard.ts';
import { STORAGE_PERMISSION, mediaAction, mediaContext } from '#lib/server/media-actions.ts';
import {
  disableMirror,
  enableMirror,
  mirrorFailures,
  mirrorState,
  mirrorStats,
  retryMirrorFailures,
} from '#lib/server/modules/media/mirror.ts';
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

/** How many failed items the page lists. */
const FAILURES_SHOWN = 20;

export const load: PageServerLoad = async ({ locals, depends }) => {
  requirePermission(locals, STORAGE_PERMISSION);
  // The page reloads this while the mirror has work waiting (docs/adr/0029).
  depends('app:storage');
  const { db } = mediaContext();
  const [config, mirror, r2, timeZone, failures] = await Promise.all([
    readStorageConfig(db),
    mirrorState(db),
    readR2Settings(db, encryptionKey()),
    siteTimeZone(db),
    mirrorFailures(db, FAILURES_SHOWN),
  ]);
  return {
    config,
    mirror: { ...mirror, stats: await mirrorStats(db, mirror), failures },
    failuresShown: FAILURES_SHOWN,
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
  mirrorEnable: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'mirrorEnable', (_form, actor) =>
      enableMirror(mediaContext().db, actor),
    ),
  mirrorDisable: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'mirrorDisable', (_form, actor) =>
      disableMirror(mediaContext().db, actor),
    ),
  mirrorRetry: (event) =>
    mediaAction(event, STORAGE_PERMISSION, 'mirrorRetry', async (_form, actor) => {
      await retryMirrorFailures(mediaContext().db, { actor });
    }),
};
