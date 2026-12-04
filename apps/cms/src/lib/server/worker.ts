// The worker role (chapter 9, "接口与后台任务"; docs/adr/0019, 0021, 0022): registers the job
// handlers — those of @bluepax/jobs with the services they need, scheduled publishing, which
// calls the modules' publish functions, webhook deliveries and the daily clean-up — hands written
// webhook deliveries to their queue and keeps the schedules in line with the settings.
// Started only after the migrations and only in processes whose BLUEPAX_ROLES include
// `worker`; it never sees a request.
import type { Database } from '@bluepax/db';
import { runBackup, type Jobs } from '@bluepax/jobs';
import { readBackupSettings, retentionPolicy, syncBackupSchedule } from './backups.ts';
import { exportInstanceConfig } from './instance.ts';
import { log } from './log.ts';
import { cleanupLogs } from './modules/seo/not-found.ts';
import { runScheduledPublication } from './scheduled-publishing.ts';
import { cleanupWebhookDeliveries } from './webhooks/cleanup.ts';
import { runWebhookDelivery } from './webhooks/deliver.ts';
import { RELAY_INTERVAL_MS, relayDeliveries } from './webhooks/relay.ts';

/** How often the worker re-reads the settings the schedules depend on. */
const SYNC_INTERVAL_MS = 60_000;

/** Scheduled publications run side by side, e.g. a batch due at the same minute. */
const PUBLISH_CONCURRENCY = 2;

/** Webhook attempts run side by side: a slow receiver holds one for at most 10 seconds. */
const WEBHOOK_CONCURRENCY = 4;

/** The daily clean-up (docs/adr/0022): 04:30 UTC, away from the default 03:00 backup. */
export const CLEANUP_SCHEDULE = { key: 'daily', cron: '30 4 * * *', tz: 'UTC' } as const;

export interface WorkerOptions {
  jobs: Jobs;
  db: Database;
  /** Without a backups folder (`vite dev`) the backup jobs are not taken. */
  backupsDir: string | undefined;
  databaseUrl: string;
  /** ENCRYPTION_KEY: the webhook secret is stored with it. */
  encryptionKey: Buffer;
  /** `BluePax-CMS-Webhook/<version>`. */
  userAgent: string;
}

export interface Worker {
  stop(): Promise<void>;
}

export async function startWorker(options: WorkerOptions): Promise<Worker> {
  const { jobs, db, backupsDir: dir } = options;
  const timers: NodeJS.Timeout[] = [];
  const queues = ['publish', 'webhook', 'cleanup'];

  // Scheduled publications (docs/adr/0021). Jobs that came due while no worker ran wait in the
  // queue and are taken now.
  await jobs.work('publish', (job) => runScheduledPublication(db, job), {
    concurrency: PUBLISH_CONCURRENCY,
  });

  // Webhook deliveries (docs/adr/0022): the rows modules write are handed to the queue here.
  await jobs.work(
    'webhook',
    (job) =>
      runWebhookDelivery({ db, key: options.encryptionKey, userAgent: options.userAgent }, job),
    { concurrency: WEBHOOK_CONCURRENCY },
  );
  let relaying = false;
  const relay = async () => {
    if (relaying) return;
    relaying = true;
    try {
      await relayDeliveries(db, jobs);
    } catch (error) {
      log('error', 'could not hand webhook deliveries to the queue', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      relaying = false;
    }
  };
  await relay();
  const relayTimer = setInterval(() => void relay(), RELAY_INTERVAL_MS);
  relayTimer.unref();
  timers.push(relayTimer);

  // Daily: webhook deliveries (30 days), the 404 log and the audit log (the `logs` section of
  // the configuration, chapter 13: 90 and 365 days; docs/adr/0023).
  await jobs.work('cleanup', async () => {
    const webhookDeliveries = await cleanupWebhookDeliveries(db);
    const { logs } = await exportInstanceConfig(db);
    const removed = await cleanupLogs(db, logs);
    log('info', 'cleaned up', {
      webhookDeliveries,
      notFoundLog: removed.notFound,
      auditLog: removed.audit,
    });
  });
  await jobs.schedule(
    'cleanup',
    CLEANUP_SCHEDULE.cron,
    {},
    {
      key: CLEANUP_SCHEDULE.key,
      tz: CLEANUP_SCHEDULE.tz,
      singletonKey: CLEANUP_SCHEDULE.key,
      missed: 'once',
    },
  );

  if (dir) {
    await jobs.work('backup', (job) =>
      runBackup(
        {
          db,
          dir,
          databaseUrl: options.databaseUrl,
          policy: async () => {
            const settings = await readBackupSettings(db);
            if (!settings) throw new Error('the instance is not initialised');
            return retentionPolicy(settings);
          },
          log,
        },
        { kind: job.data.kind, jobId: job.id, attempt: job.retryCount, signal: job.signal },
      ),
    );
    const sync = async () => {
      try {
        await syncBackupSchedule(db, jobs);
      } catch (error) {
        log('error', 'could not update the backup schedule', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    await sync();
    const timer = setInterval(() => void sync(), SYNC_INTERVAL_MS);
    timer.unref();
    timers.push(timer);
    queues.push('backup');
  } else {
    log('warn', 'backups are off in this process: BLUEPAX_BACKUPS_DIR is not set');
  }

  log('info', 'worker started', { queues });
  return {
    async stop() {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
