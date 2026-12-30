// The worker role (chapter 2, "接口与后台任务"; docs/adr/0019, 0021, 0022, 0028, 0029, 0030, 0031,
// 0032, 0043): registers the job handlers — those of @bluepax/jobs with the services they need
// (backups and their off-site sync), scheduled publishing, which calls the modules' publish
// functions, webhook deliveries, mails, the derived files of media, the R2 mirror, full
// verifications against R2, origin checks of the frontend and the daily clean-up — hands written
// webhook deliveries and mails, pending media and mirror work to their queues and keeps the
// schedules in line with the settings.
// Started only after the migrations and only in processes whose BLUEPAX_ROLES include
// `worker`; it never sees a request.
import type { Database } from '@bluepax/db';
import { offsiteKey, runBackup, runOffsiteSync, type Jobs } from '@bluepax/jobs';
import type { StorageDriver } from '@bluepax/storage';
import { readBackupSettings, retentionPolicy, syncBackupSchedule } from './backups.ts';
import { RANGES_CHECK_MS } from './client-address.ts';
import { instanceSettings } from './instance.ts';
import { log } from './log.ts';
import { runMailJob } from './mail/deliver.ts';
import { inactiveModules, whileModuleActive } from './module-switches.ts';
import { registry } from './modules.ts';
import { cleanupMails, MAIL_RELAY_INTERVAL_MS, relayMails } from './mail/relay.ts';
import { cleanupHoneypot } from './modules/inquiries/inquiries.ts';
import {
  IMAGE_RELAY_INTERVAL_MS,
  relayImageJobs,
  runImageJob,
} from './modules/media/processing.ts';
import {
  MIRROR_CONCURRENCY,
  MIRROR_RELAY_INTERVAL_MS,
  mirrorRelay,
  retryMirrorFailures,
  runMirrorJob,
} from './modules/media/mirror.ts';
import { runOriginCheck } from './modules/media/origin-check.ts';
import { r2Driver } from './modules/media/r2.ts';
import { runVerification } from './modules/media/verification.ts';
import {
  runContentScan,
  SCAN_SCHEDULE,
  syncScanSchedule,
} from './modules/insights/content-scans.ts';
import { cleanupCrawlerData } from './modules/insights/crawler-stats.ts';
import { GA4_SCHEDULE, GA4_SYNC } from './modules/insights/ga4.ts';
import { cleanupGa4Data, runGa4Sync } from './modules/insights/ga4-sync.ts';
import { geoEndpoints } from './modules/insights/geo-engines.ts';
import { checkedTransport } from './modules/ai/adapters.ts';
import { cleanupAiCalls } from './modules/ai/calls.ts';
import { runTranslationJob } from './modules/ai/translation.ts';
import { runDraftJob } from './modules/ai/writing.ts';
import { cleanupGeoData, GEO_SCHEDULE, runGeoMonitor } from './modules/insights/geo-run.ts';
import { GSC_SCHEDULE, GSC_SYNC } from './modules/insights/gsc.ts';
import { cleanupGscData, runGscSync } from './modules/insights/gsc-sync.ts';
import { googleEndpoints } from './modules/insights/google.ts';
import { CRAWLER_RANGES_CHECK_MS } from './modules/seo/crawlers.ts';
import { cleanupLogs } from './modules/seo/not-found.ts';
import { cleanupResets } from './modules/users/password-reset.ts';
import { offsiteDriver, offsiteSyncAllowed, requestOffsiteSync } from './offsite.ts';
import { runScheduledPublication } from './scheduled-publishing.ts';
import {
  cleanupInquiryWebhooks,
  PUSH_RELAY_INTERVAL_MS,
  relayInquiryWebhooks,
  runInquiryWebhook,
} from './modules/inquiries/webhooks/deliveries.ts';
import { cleanupWebhookDeliveries } from './webhooks/cleanup.ts';
import { runWebhookDelivery } from './webhooks/deliver.ts';
import { RELAY_INTERVAL_MS, relayDeliveries } from './webhooks/relay.ts';

/** How often the worker re-reads the settings the schedules depend on. */
const SYNC_INTERVAL_MS = 60_000;

/** Scheduled publications run side by side, e.g. a batch due at the same minute. */
const PUBLISH_CONCURRENCY = 2;

/** Webhook attempts run side by side: a slow receiver holds one for at most 10 seconds. */
const WEBHOOK_CONCURRENCY = 4;

/** Mails sent side by side: few, as mail servers limit connections per account. */
const MAIL_CONCURRENCY = 2;

/** The daily clean-up (docs/adr/0022): 04:30 UTC, away from the default 03:00 backup. */
export const CLEANUP_SCHEDULE = { key: 'daily', cron: '30 4 * * *', tz: 'UTC' } as const;

export interface WorkerOptions {
  jobs: Jobs;
  db: Database;
  /** Where media files are stored; image jobs read originals and write derived files there. */
  storage: StorageDriver;
  /** Image jobs this process runs side by side (BLUEPAX_IMAGE_CONCURRENCY, docs/adr/0028). */
  imageConcurrency: number;
  /** Without a backups folder (`vite dev`) the backup and off-site jobs are not taken. */
  backupsDir: string | undefined;
  databaseUrl: string;
  /**
   * ENCRYPTION_KEY: the webhook secret, the SMTP password and the R2 keys are stored with it; the
   * off-site copies are encrypted with a key derived from it.
   */
  encryptionKey: Buffer;
  /** BLUEPAX_R2_ENDPOINT (development and tests): where R2 requests go instead of Cloudflare. */
  r2Endpoint: string | undefined;
  /** `BluePax-CMS-Webhook/<version>`. */
  userAgent: string;
  /** Mails (docs/adr/0043): ORIGIN, with which their links start, and the key of reset tokens. */
  mail: { origin: string | undefined; resetKey: Buffer };
  /**
   * Reads Cloudflare's address ranges when that is due (docs/adr/0052); it never throws. Left
   * out, the worker reads none.
   */
  refreshRanges?: () => Promise<unknown>;
  /**
   * Reads the address ranges of the crawlers that are due (docs/adr/0057); it never throws.
   * Left out, the worker reads none.
   */
  refreshCrawlerRanges?: () => Promise<unknown>;
  /** BLUEPAX_GOOGLE_ENDPOINT (development and tests): what is asked instead of Google. */
  googleEndpoint?: string | undefined;
  /** BLUEPAX_GEO_ENDPOINT (development and tests): what is asked instead of the engines. */
  geoEndpoint?: string | undefined;
  /** BLUEPAX_AI_ENDPOINT (development and tests): what is asked instead of the AI providers. */
  aiEndpoint?: string | undefined;
  /**
   * BLUEPAX_INSIGHTS_SCHEDULES (tests): false keeps the timed jobs of the dashboards from
   * being started by the clock — the daily content scan, the two Google syncs, the daily
   * look of citation monitoring. Jobs somebody asks for run as ever (docs/adr/0062).
   */
  insightsSchedules?: boolean | undefined;
}

export interface Worker {
  stop(): Promise<void>;
}

export async function startWorker(options: WorkerOptions): Promise<Worker> {
  const { jobs, db, backupsDir: dir } = options;
  const timers: NodeJS.Timeout[] = [];
  const queues = [
    'publish',
    'webhook',
    'inquiry-webhook',
    'mail',
    'image',
    'mirror',
    'verify',
    'origin-check',
    'content-scan',
    'gsc-sync',
    'ga4-sync',
    'geo-monitor',
    'ai-draft',
    'ai-translate',
    'cleanup',
  ];

  /** Runs `task` now and then every `ms`, never twice at once; errors are logged. */
  const every = async (ms: number, failure: string, task: () => Promise<unknown>) => {
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      try {
        await task();
      } catch (error) {
        log('error', failure, {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        running = false;
      }
    };
    await run();
    const timer = setInterval(() => void run(), ms);
    timer.unref();
    timers.push(timer);
  };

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
  await every(RELAY_INTERVAL_MS, 'could not hand webhook deliveries to the queue', () =>
    relayDeliveries(db, jobs),
  );

  // Pushes of inquiries (docs/adr/0048): written with the inquiry's mails, a queue of their own.
  await jobs.work(
    'inquiry-webhook',
    (job) =>
      runInquiryWebhook(
        {
          db,
          key: options.encryptionKey,
          userAgent: options.userAgent,
          origin: options.mail.origin ?? '',
        },
        job,
      ),
    { concurrency: WEBHOOK_CONCURRENCY },
  );
  await every(PUSH_RELAY_INTERVAL_MS, 'could not hand inquiry pushes to the queue', () =>
    relayInquiryWebhooks(db, jobs),
  );

  // Mails (docs/adr/0043): written like webhook deliveries and handed over the same way.
  await jobs.work(
    'mail',
    (job) => runMailJob({ db, key: options.encryptionKey, ...options.mail }, job),
    { concurrency: MAIL_CONCURRENCY },
  );
  await every(MAIL_RELAY_INTERVAL_MS, 'could not hand mails to the queue', () =>
    relayMails(db, jobs),
  );

  // Derived files of media (docs/adr/0028): pending items are handed to the queue here; how many
  // jobs run at once is this process's BLUEPAX_IMAGE_CONCURRENCY. A backlog (a bulk upload) is
  // worked through without waiting for each poll (docs/adr/0033).
  await jobs.work('image', (job) => runImageJob({ db, storage: options.storage }, job), {
    concurrency: options.imageConcurrency,
    burst: true,
  });
  await every(IMAGE_RELAY_INTERVAL_MS, 'could not hand media to the image queue', () =>
    relayImageJobs(db, jobs),
  );

  // The R2 mirror (docs/adr/0029): missing uploads, header rewrites and deletions are handed to
  // the queue here; each job reads the R2 settings afresh, so changed keys apply at once.
  const r2 = () => r2Driver(db, { key: options.encryptionKey, endpoint: options.r2Endpoint });
  // A backfill or a header rewrite hands over every object at once (docs/adr/0033).
  await jobs.work('mirror', (job) => runMirrorJob({ db, storage: options.storage, r2 }, job), {
    concurrency: MIRROR_CONCURRENCY,
    burst: true,
  });
  await every(
    MIRROR_RELAY_INTERVAL_MS,
    'could not hand media to the mirror queue',
    mirrorRelay(db, jobs),
  );

  // Full verifications against R2 (docs/adr/0030), one at a time: an admin starts them.
  await jobs.work('verify', (job) => runVerification({ db, storage: options.storage, r2 }, job));
  // Origin checks of the frontend (docs/adr/0031), one at a time: an admin or a token starts them.
  await jobs.work('origin-check', (job) => runOriginCheck({ db }, job));

  // Daily: webhook deliveries and inquiry pushes (30 days), mails (90 days), old reset links,
  // inquiries the honeypot stopped (30 days), the 404 log and the
  // audit log (the `logs` section of the configuration, chapter 25: 90 and 365 days;
  // docs/adr/0023); failed mirror objects are tried once more (docs/adr/0029); the counts of
  // crawler visits and 301 hits (400 days) and the single visits (30 days, docs/adr/0057).
  await jobs.work('cleanup', async () => {
    const webhookDeliveries = await cleanupWebhookDeliveries(db);
    const inquiryPushes = await cleanupInquiryWebhooks(db);
    const mails = await cleanupMails(db);
    const passwordResets = await cleanupResets(db);
    // Also while the module is off: what the honeypot stopped is kept 30 days (docs/adr/0044).
    const honeypotInquiries = await cleanupHoneypot(db);
    const { logs } = await instanceSettings(db);
    const removed = await cleanupLogs(db, logs);
    const retried = await retryMirrorFailures(db, { daily: true });
    // Also while the module is off: counts stay 400 days, single visits 30 (docs/adr/0057).
    const crawlerData = await cleanupCrawlerData(db);
    // The same for Search Console's daily rows: 490 days (docs/adr/0058).
    const gscData = await cleanupGscData(db);
    // And for GA4's daily rows, 490 days as well (docs/adr/0059).
    const ga4Data = await cleanupGa4Data(db);
    // Citation monitoring: answers and links 90 days, results 490 (docs/adr/0060).
    const geoData = await cleanupGeoData(db);
    // AI call records: 90 days, also while the module is off (docs/adr/0074).
    const aiCalls = await cleanupAiCalls(db);
    log('info', 'cleaned up', {
      webhookDeliveries,
      inquiryPushes,
      mails,
      passwordResets,
      honeypotInquiries,
      notFoundLog: removed.notFound,
      auditLog: removed.audit,
      mirrorRetried: retried.objects + retried.deletions,
      ...crawlerData,
      ...gscData,
      ...ga4Data,
      ...geoData,
      aiCalls,
    });
  });
  // The content scan of the insights dashboards (docs/adr/0056): daily at 03:00 of the site's
  // time zone, and whenever someone asks. While the module is off a job is taken and does
  // nothing (chapter 4, "任务停用").
  await jobs.work(
    'content-scan',
    whileModuleActive(db, registry, 'insights', async (job: { data: { scanId?: string } }) => {
      await runContentScan({ db, registry }, job.data);
    }),
  );
  const timed = options.insightsSchedules !== false;
  if (timed) {
    await every(SYNC_INTERVAL_MS, 'could not update the content scan schedule', () =>
      syncScanSchedule(db, jobs),
    );
  } else {
    // An end-to-end run is on its own clock: nothing of the dashboards starts by itself, and
    // schedules an earlier start left in the database go.
    await jobs.unschedule('content-scan', SCAN_SCHEDULE.key);
    await jobs.unschedule('gsc-sync', GSC_SCHEDULE.key);
    await jobs.unschedule('ga4-sync', GA4_SCHEDULE.key);
    await jobs.unschedule('geo-monitor', GEO_SCHEDULE.key);
    log('warn', 'the timed jobs of the dashboards are off (BLUEPAX_INSIGHTS_SCHEDULES=off)');
  }
  // The sync of Google Search Console (docs/adr/0058): daily at 05:15 UTC and whenever an admin
  // asks; it does nothing while the source is not set up. While the module is off a job is
  // taken and does nothing.
  await jobs.work(
    'gsc-sync',
    whileModuleActive(db, registry, 'insights', async (job: { data: { backfill?: boolean } }) => {
      await runGscSync({
        backfill: job.data?.backfill === true,
        db,
        encryptionKey: options.encryptionKey,
        endpoints: googleEndpoints(options.googleEndpoint),
        registry,
        storage: options.storage,
        origin: options.mail.origin ?? '',
      });
    }),
  );
  if (timed) {
    await jobs.schedule(
      'gsc-sync',
      GSC_SCHEDULE.cron,
      {},
      { key: GSC_SCHEDULE.key, tz: GSC_SCHEDULE.tz, singletonKey: GSC_SYNC, missed: 'once' },
    );
  }
  // The sync of GA4 (docs/adr/0059): daily at 06:15 UTC and whenever an admin asks, under the
  // same rules as Search Console's.
  await jobs.work(
    'ga4-sync',
    whileModuleActive(db, registry, 'insights', async (job: { data: { backfill?: boolean } }) => {
      await runGa4Sync({
        backfill: job.data?.backfill === true,
        db,
        encryptionKey: options.encryptionKey,
        endpoints: googleEndpoints(options.googleEndpoint),
        registry,
        storage: options.storage,
        origin: options.mail.origin ?? '',
      });
    }),
  );
  if (timed) {
    await jobs.schedule(
      'ga4-sync',
      GA4_SCHEDULE.cron,
      {},
      { key: GA4_SCHEDULE.key, tz: GA4_SCHEDULE.tz, singletonKey: GA4_SYNC, missed: 'once' },
    );
  }
  // Citation monitoring (docs/adr/0060): a daily look at 07:15 UTC whether the frequency asks
  // for a run, and whenever an admin asks. Every question costs money, so a job is never
  // retried. While the module is off a job is taken and does nothing, and a run at work
  // stops before its next question (docs/adr/0062).
  await jobs.work(
    'geo-monitor',
    whileModuleActive(db, registry, 'insights', async (job: { data: { runId?: string } }) => {
      await runGeoMonitor(
        {
          db,
          encryptionKey: options.encryptionKey,
          endpoints: geoEndpoints(options.geoEndpoint),
          // Asked again before every question: switching the module off stops a run at work.
          moduleActive: async () => !(await inactiveModules(db, registry)).has('insights'),
        },
        job.data,
      );
    }),
  );
  if (timed) {
    await jobs.schedule(
      'geo-monitor',
      GEO_SCHEDULE.cron,
      {},
      {
        key: GEO_SCHEDULE.key,
        tz: GEO_SCHEDULE.tz,
        singletonKey: GEO_SCHEDULE.key,
        missed: 'once',
      },
    );
  }
  // Drafts of AI writing (docs/adr/0076): one call of the model each, never retried. With the
  // module off the job records that on its writing record and calls nothing.
  await jobs.work('ai-draft', async (job: { data: { briefId: string; jobId: string } }) => {
    const outcome = await runDraftJob(
      {
        db,
        services: {
          encryptionKey: options.encryptionKey,
          transport: checkedTransport(options.aiEndpoint),
          ...(options.aiEndpoint && { localPrefix: options.aiEndpoint }),
        },
        storage: options.storage,
        origin: options.mail.origin ?? '',
        registry,
      },
      job.data,
    );
    log('info', 'ai draft', { briefId: job.data.briefId, outcome });
  });
  // AI translations (docs/adr/0078): one content item into one language each, in as many
  // calls of the model as its length needs, never retried. A failure is recorded on the
  // translation record and nothing is written.
  await jobs.work(
    'ai-translate',
    async (job: { data: { translationId: string; jobId: string } }) => {
      const outcome = await runTranslationJob(
        {
          db,
          services: {
            encryptionKey: options.encryptionKey,
            transport: checkedTransport(options.aiEndpoint),
            ...(options.aiEndpoint && { localPrefix: options.aiEndpoint }),
          },
          registry,
        },
        job.data,
      );
      log('info', 'ai translation', { translationId: job.data.translationId, outcome });
    },
  );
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
    const policy = async () => {
      const settings = await readBackupSettings(db);
      if (!settings) throw new Error('the instance is not initialised');
      return retentionPolicy(settings);
    };
    await jobs.work('backup', async (job) => {
      const daily = job.data.kind === 'daily';
      // Switched off (docs/adr/0032): a daily backup queued before is not taken.
      if (daily && (await readBackupSettings(db))?.enabled === false) {
        log('info', 'daily backup skipped: daily backups are switched off', { job: job.id });
        return null;
      }
      const result = await runBackup(
        { db, dir, databaseUrl: options.databaseUrl, policy, log },
        { kind: job.data.kind, jobId: job.id, attempt: job.retryCount, signal: job.signal },
      );
      if (daily) {
        try {
          if (await offsiteSyncAllowed(db)) await requestOffsiteSync(jobs);
        } catch (error) {
          log('error', 'could not start the off-site sync', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return result;
    });
    await jobs.work('offsite', async (job) => {
      // Switched off, paused by untested values or the daily backup switched off: nothing to do.
      if (!(await offsiteSyncAllowed(db))) {
        log('info', 'off-site sync skipped: it is off or waits for a connection test', {
          job: job.id,
        });
        return null;
      }
      const target = await offsiteDriver(db, {
        key: options.encryptionKey,
        endpoint: options.r2Endpoint,
      });
      if (!target) return null;
      const details = await runOffsiteSync(
        {
          db,
          dir,
          driver: target.driver,
          bucket: target.bucket,
          key: offsiteKey(options.encryptionKey),
          policy,
          log,
        },
        { jobId: job.id, attempt: job.retryCount, signal: job.signal },
      );
      return { uploaded: details.uploaded, removeFailed: details.removeFailed };
    });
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
    queues.push('backup', 'offsite');
  } else {
    log('warn', 'backups are off in this process: BLUEPAX_BACKUPS_DIR is not set');
  }

  // Cloudflare's address ranges (docs/adr/0052): once a day, looked at every hour. Not awaited:
  // a server that cannot reach Cloudflare starts as fast as any other.
  if (options.refreshRanges) {
    const refresh = options.refreshRanges;
    void refresh();
    const timer = setInterval(() => void refresh(), RANGES_CHECK_MS);
    timer.unref();
    timers.push(timer);
  }

  // The address ranges the crawlers' operators publish (docs/adr/0057): once a day per file,
  // looked at every hour, only while the dashboards are on (chapter 4, "任务停用"). Not awaited,
  // like Cloudflare's ranges above.
  if (options.refreshCrawlerRanges) {
    const refresh = whileModuleActive(db, registry, 'insights', async () => {
      await options.refreshCrawlerRanges?.();
    });
    const run = () =>
      void refresh().catch((error: unknown) => {
        log('error', 'could not look at the address ranges of the crawlers', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    run();
    const timer = setInterval(run, CRAWLER_RANGES_CHECK_MS);
    timer.unref();
    timers.push(timer);
  }

  log('info', 'worker started', { queues, imageConcurrency: options.imageConcurrency });
  return {
    async stop() {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
