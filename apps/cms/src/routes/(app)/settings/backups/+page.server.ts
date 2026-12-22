import { error, fail } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import {
  BACKUPS_PERMISSION,
  backupOverview,
  deleteBackup,
  requestBackup,
  syncBackupSchedule,
} from '#lib/server/backups.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import { saveBackupSettings, setDailyBackups } from '#lib/server/modules/site/settings.ts';
import {
  disableOffsite,
  enableOffsite,
  offsiteState,
  removeOffsiteSettings,
  saveOffsiteSettings,
  startOffsiteSync,
  testOffsiteConnection,
} from '#lib/server/offsite.ts';
import {
  backupsDir,
  encryptionKey,
  getDatabase,
  getJobs,
  r2EndpointOverride,
} from '#lib/server/runtime.ts';
import { SITE_PERMISSION, siteAction } from '#lib/server/site-actions.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

// "设置 → 备份" (chapter 23, "备份与可观测"; docs/adr/0019, 0032): the switch, schedule and
// retention, the off-site backup, the backup files and the latest results. Admin only, like every
// settings page, and the backups have a permission of their own: downloading one hands out the
// whole database, and the off-site bucket holds all of them.

function allow(event: RequestEvent) {
  requirePermission(event.locals, SITE_PERMISSION);
  return requirePermission(event.locals, BACKUPS_PERMISSION);
}

const text = (form: FormData, name: string) => String(form.get(name) ?? '');
const offsiteOptions = () => ({ key: encryptionKey(), endpoint: r2EndpointOverride() });

export const load: PageServerLoad = async (event) => {
  allow(event);
  const db = getDatabase();
  const [overview, offsite] = await Promise.all([
    backupOverview(db, getJobs(), backupsDir()),
    offsiteState(db, encryptionKey()),
  ]);
  return {
    overview,
    offsite,
    /** BLUEPAX_R2_ENDPOINT is set: R2 requests go to a local S3 emulator. */
    r2Endpoint: r2EndpointOverride() ?? null,
  };
};

export const actions: Actions = {
  settings: (event) =>
    siteAction(event, 'settings', async (form, actor) => {
      allow(event);
      const db = getDatabase();
      await saveBackupSettings(
        db,
        {
          time: field(form, 'time'),
          keepDaily: Number(field(form, 'keepDaily') || Number.NaN),
          keepWeekly: Number(field(form, 'keepWeekly') || Number.NaN),
        },
        actor,
      );
      await syncBackupSchedule(db, getJobs());
    }),

  /** The switch of the daily backup (docs/adr/0032); the form says which way. */
  toggle: (event) =>
    siteAction(event, 'toggle', async (form, actor) => {
      allow(event);
      const db = getDatabase();
      await setDailyBackups(db, field(form, 'enabled') === 'true', actor);
      await syncBackupSchedule(db, getJobs());
    }),

  offsiteSave: (event) =>
    siteAction(event, 'offsiteSave', async (form, actor) => {
      allow(event);
      await saveOffsiteSettings(
        getDatabase(),
        {
          accountId: text(form, 'accountId'),
          jurisdiction: text(form, 'jurisdiction'),
          accessKeyId: text(form, 'accessKeyId'),
          secretAccessKey: text(form, 'secretAccessKey'),
          bucket: text(form, 'bucket'),
        },
        actor,
        offsiteOptions(),
      );
    }),

  offsiteTest: (event) =>
    siteAction(event, 'offsiteTest', async (_form, actor) => {
      allow(event);
      await testOffsiteConnection(getDatabase(), getJobs(), actor, offsiteOptions());
    }),

  offsiteRemove: (event) =>
    siteAction(event, 'offsiteRemove', async (_form, actor) => {
      allow(event);
      await removeOffsiteSettings(getDatabase(), actor);
    }),

  offsiteEnable: (event) =>
    siteAction(event, 'offsiteEnable', async (_form, actor) => {
      allow(event);
      await enableOffsite(getDatabase(), getJobs(), actor);
    }),

  offsiteDisable: (event) =>
    siteAction(event, 'offsiteDisable', async (_form, actor) => {
      allow(event);
      await disableOffsite(getDatabase(), actor);
    }),

  offsiteSync: (event) =>
    siteAction(event, 'offsiteSync', async (_form, actor) => {
      allow(event);
      await startOffsiteSync(getDatabase(), getJobs(), actor);
    }),

  run: async (event) => {
    const user = allow(event);
    if (!backupsDir()) return fail(409, { failed: 'run', reason: 'backups_off' });
    const queued = await requestBackup(getDatabase(), getJobs(), {
      id: user.id,
      ip: clientIp(event),
    });
    if (!queued) return fail(409, { failed: 'run', reason: 'backup_pending' });
    return { saved: 'run' };
  },

  delete: async (event) => {
    const user = allow(event);
    const dir = backupsDir();
    const name = field(await event.request.formData(), 'name');
    if (!dir) error(404, m.error_not_found());
    const deleted = await deleteBackup(getDatabase(), dir, name, {
      id: user.id,
      ip: clientIp(event),
    });
    if (!deleted) error(404, m.error_not_found());
    return { saved: 'delete' };
  },
};
