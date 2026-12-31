// Process startup, see docs/spec/README.md chapter 21 ("启动顺序") and docs/adr/0015, 0019:
// take the advisory lock, back up the database when migrations are pending, apply them,
// install or upgrade the job queue's schema, release the lock, then start the configured
// roles. Any failure throws, so the process exits before adapter-node listens and never
// serves traffic.
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  type Database,
  type Pool,
} from '@bluepax/db';
import { DEFAULT_IMAGE_CONCURRENCY, Jobs, recordStartupBackup } from '@bluepax/jobs';
import { parseConfigYaml } from '@bluepax/presets';
import { dev } from '$app/env';
import { createLocalDriver, DEFAULT_LOCAL_ROOT, type StorageDriver } from '@bluepax/storage';
import {
  APP_SECRET,
  BLUEPAX_AI_ENDPOINT,
  BLUEPAX_BACKUPS_DIR,
  BLUEPAX_CLOUDFLARE_IPS_ENDPOINT,
  BLUEPAX_CRAWLER_RANGES_ENDPOINT,
  BLUEPAX_GEO_ENDPOINT,
  BLUEPAX_GOOGLE_ENDPOINT,
  BLUEPAX_CONFIG_FILE,
  BLUEPAX_IMAGE_CONCURRENCY,
  BLUEPAX_INSIGHTS_SCHEDULES,
  BLUEPAX_MIGRATIONS_DIR,
  BLUEPAX_R2_ENDPOINT,
  BLUEPAX_ROLES,
  BLUEPAX_TURNSTILE_ENDPOINT,
  BLUEPAX_UPLOADS_DIR,
  BODY_SIZE_LIMIT,
  DATABASE_URL,
  ENCRYPTION_KEY,
  ORIGIN,
} from '$app/env/private';
import {
  backupBeforeMigrate,
  DEFAULT_BACKUPS_DIR,
  finishPendingUpgrade,
  type PreMigrateBackup,
} from './backups.ts';
import { followCloudflareRanges, refreshCloudflareRanges } from './client-address.ts';
import { parseBodySizeLimit } from './http.ts';
import { initializeInstance, instanceState } from './instance.ts';
import { log } from './log.ts';
import { grantArrivedModules, offerArrivedBlocks } from './module-switches.ts';
import { migrationSetNames, registry } from './modules.ts';
import { aiEndpointFor } from './modules/ai/adapters.ts';
import type { MailServices } from './mail/deliver.ts';
import { mailEnabled } from './mail/outbox.ts';
import type { PushServices } from './modules/inquiries/webhooks/deliveries.ts';
import { UPLOADS_PATH } from './modules/media/files.ts';
import { RESET_KEY_PURPOSE } from './modules/users/password-reset.ts';
import type { Role } from './roles.ts';
import { deriveKey, parseEncryptionKey } from './security/crypto.ts';
import { builtInCrawlersReady, refreshCrawlerRanges } from './modules/seo/crawlers.ts';
import { replayRedirectHistory } from './modules/seo/replay.ts';
import { fillBodyText } from './search/fill.ts';
import { startWorker, type Worker } from './worker.ts';

let pool: Pool | undefined;
let database: Database | undefined;
let storage: StorageDriver | undefined;
let jobs: Jobs | undefined;
let worker: Worker | undefined;
/** Becomes true once the instance is initialised and has an admin; it never turns back. */
let ready = false;

export function getPool(): Pool {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');
  pool ??= createPool(DATABASE_URL);
  return pool;
}

export function getDatabase(): Database {
  database ??= createDatabase(getPool());
  return database;
}

/** The folder of the local media storage. */
export function uploadsDir(): string {
  return BLUEPAX_UPLOADS_DIR ?? DEFAULT_LOCAL_ROOT;
}

/** Local media storage (chapter 10); the primary copy of every media file. */
export function getStorage(): StorageDriver {
  storage ??= createLocalDriver({ root: uploadsDir(), publicBaseUrl: UPLOADS_PATH });
  return storage;
}

/**
 * The S3 endpoint that replaces R2's in development and tests (BLUEPAX_R2_ENDPOINT, the local
 * emulator), or undefined in production (docs/adr/0027).
 */
export function r2EndpointOverride(): string | undefined {
  return BLUEPAX_R2_ENDPOINT;
}

/** What stands in for Cloudflare's Turnstile check in development and tests (docs/adr/0044). */
/** BLUEPAX_CRAWLER_RANGES_ENDPOINT: where the crawlers' address ranges are read from instead. */
export function crawlerRangesEndpointOverride(): string | undefined {
  return BLUEPAX_CRAWLER_RANGES_ENDPOINT;
}

/**
 * The address of the CMS itself, for links that lead back to it from elsewhere (the callback
 * of the Google authorization, docs/adr/0064): ORIGIN, which a production instance cannot do
 * without; in development the address the request came to.
 */
export function cmsOrigin(url: URL): string {
  return ORIGIN || url.origin;
}

/** BLUEPAX_GOOGLE_ENDPOINT: what stands in for Google in development and tests (docs/adr/0058). */
export function googleEndpointOverride(): string | undefined {
  return BLUEPAX_GOOGLE_ENDPOINT;
}

/**
 * BLUEPAX_AI_ENDPOINT: what stands in for the providers of the ai module (docs/adr/0074).
 * Only `vite dev` uses it; a built instance ignores it, except in a test run that says so
 * with BLUEPAX_INSIGHTS_SCHEDULES=off (docs/adr/0081).
 */
export function aiEndpointOverride(): string | undefined {
  return aiEndpointFor(BLUEPAX_AI_ENDPOINT, {
    // Every built instance counts, whatever NODE_ENV its operator set or left out.
    production: !dev || process.env.NODE_ENV === 'production',
    testRun: BLUEPAX_INSIGHTS_SCHEDULES === 'off',
  });
}

/** BLUEPAX_GEO_ENDPOINT: what stands in for the monitoring engines (docs/adr/0060). */
export function geoEndpointOverride(): string | undefined {
  return BLUEPAX_GEO_ENDPOINT;
}

export function turnstileEndpointOverride(): string | undefined {
  return BLUEPAX_TURNSTILE_ENDPOINT;
}

/** The job queue: every role sends jobs; only the worker role takes them. Ready after startup. */
export function getJobs(): Jobs {
  if (!jobs) throw new Error('the job queue is not started');
  return jobs;
}

export function hasRole(role: Role): boolean {
  return BLUEPAX_ROLES.has(role);
}

/** Key for one kind of signed data, derived from APP_SECRET. */
export function signingKey(purpose: string): Buffer {
  if (!APP_SECRET) throw new Error('APP_SECRET is not set');
  return deriveKey(APP_SECRET, purpose);
}

export function encryptionKey(): Buffer {
  if (!ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is not set');
  return parseEncryptionKey(ENCRYPTION_KEY);
}

/**
 * What sending a mail takes (docs/adr/0043). Links start with ORIGIN, which the operator sets:
 * never with the address of a request, which its sender can choose.
 */
export function mailServices(): MailServices {
  return {
    db: getDatabase(),
    key: encryptionKey(),
    resetKey: signingKey(RESET_KEY_PURPOSE),
    origin: ORIGIN,
  };
}

const WEBHOOK_USER_AGENT = `BluePax-CMS-Webhook/${__BLUEPAX_BUILD_INFO__.version}`;

/** What sending an inquiry push takes, here the test message of an address (docs/adr/0048). */
export function pushServices(): PushServices {
  return {
    db: getDatabase(),
    key: encryptionKey(),
    userAgent: WEBHOOK_USER_AGENT,
    origin: ORIGIN,
  };
}

/**
 * Whether passwords can be reset by mail: SMTP is set up and ORIGIN is known (always so in
 * production; `vite dev` runs without it).
 */
export async function resetByMail(): Promise<boolean> {
  return Boolean(ORIGIN) && (await mailEnabled(getDatabase()));
}

/** True when the setup wizard is done: the instance is initialised and has an admin. */
export async function isReady(): Promise<boolean> {
  if (ready) return true;
  const state = await instanceState(getDatabase());
  ready = state.initialized && state.hasAdmin;
  return ready;
}

/** Initialises an empty instance from BLUEPAX_CONFIG_FILE; import only happens once. */
async function initializeFromConfigFile(): Promise<void> {
  if (!BLUEPAX_CONFIG_FILE) return;
  const db = getDatabase();
  if ((await instanceState(db)).initialized) {
    log('info', 'instance already initialised, config file ignored', { file: BLUEPAX_CONFIG_FILE });
    return;
  }
  const config = parseConfigYaml(await readFile(BLUEPAX_CONFIG_FILE, 'utf8'));
  await initializeInstance(db, config, { registry, source: 'config-file' });
  log('info', 'instance initialised from config file', {
    file: BLUEPAX_CONFIG_FILE,
    type: config.site.type,
  });
}

/** Smallest BODY_SIZE_LIMIT that fits the default video upload limit (chapter 25). */
const MIN_BODY_SIZE_LIMIT = 200 * 1024 * 1024;

/** Settings adapter-node reads itself and a production instance cannot do without. */
function checkDeployment(): void {
  if (dev) return;
  if (!ORIGIN) {
    // Without it adapter-node trusts the Host header: media URLs in the Delivery API would
    // point at whatever host a request names (docs/adr/0012, 0015).
    throw new Error(
      'ORIGIN is not set: set it to the public URL of the CMS, e.g. https://cms.example.com',
    );
  }
  const limit = parseBodySizeLimit(BODY_SIZE_LIMIT);
  if (!(limit >= MIN_BODY_SIZE_LIMIT)) {
    log('warn', 'BODY_SIZE_LIMIT is below 200 MB: larger media uploads will fail', {
      BODY_SIZE_LIMIT: BODY_SIZE_LIMIT ?? '512K (adapter-node default)',
    });
  }
}

/**
 * Where backups go: the pre-migration backup, the daily backups and those an admin starts.
 * `vite dev` only backs up when the folder is set (developer machines rarely have pg_dump).
 */
export function backupsDir(): string | undefined {
  return BLUEPAX_BACKUPS_DIR ?? (dev ? undefined : DEFAULT_BACKUPS_DIR);
}

function createJobs(): Jobs {
  return new Jobs({
    connectionString: DATABASE_URL ?? '',
    worker: hasRole('worker'),
    name: [...BLUEPAX_ROLES].join(','),
    log,
  });
}

async function migrate(): Promise<void> {
  const root = BLUEPAX_MIGRATIONS_DIR ?? resolve('../../packages/db/migrations');
  const dir = backupsDir();
  let backup: PreMigrateBackup | undefined;
  const applied = await runMigrations(getPool(), migrationSets(root, migrationSetNames()), {
    beforeMigrate: async (pending, { fresh }) => {
      if (!dir) {
        log('warn', 'migrating without a backup: BLUEPAX_BACKUPS_DIR is not set', { pending });
        return;
      }
      log('info', 'migrations pending, backing up the database first', { pending });
      backup = await backupBeforeMigrate({
        dir,
        databaseUrl: DATABASE_URL ?? '',
        pending,
        fresh,
      });
      log('info', `backup before migrating: ${backup.action}`, { ...backup });
    },
    // After the migrations and still under the lock: pg-boss installs or upgrades its own
    // schema and the queues, so only one process ever does (docs/adr/0019).
    afterMigrate: async () => {
      jobs = createJobs();
      await jobs.start();
    },
  });
  if (applied.length > 0) log('info', 'migrations applied', { sets: applied });
  if (backup?.action === 'created') {
    await recordStartupBackup(getDatabase(), {
      file: basename(backup.file),
      bytes: backup.bytes,
      takenAt: new Date(backup.takenAt),
    });
  }
}

/**
 * On SIGTERM / SIGINT the worker stops taking jobs right away and waits for the running ones
 * (pg-boss fails and later retries what is still running after the timeout), while
 * adapter-node drains the HTTP connections; once both are done the pools close and the
 * process can exit (docs/adr/0019). `vite dev` handles its own signals.
 */
function stopOnShutdown(): void {
  if (dev) return;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      try {
        await worker?.stop();
        await jobs?.stop();
      } catch (error) {
        log('error', 'stopping the job queue failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return stopping;
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  process.once('sveltekit:shutdown', () => {
    void stop().then(async () => {
      await pool?.end();
      log('info', 'stopped');
    });
  });
}

export async function startup(): Promise<void> {
  try {
    checkDeployment();
    // Fail before serving when a required secret is missing.
    signingKey('startup-check');
    encryptionKey();
    await migrate();
    await initializeFromConfigFile();
    // The catalog of an instance from before its blocks could be edited gets blocks 7 and 8
    // into the available blocks, once (docs/adr/0040). Before the grants below, which mark the
    // modules that arrive now as settled.
    const offered = await offerArrivedBlocks(getDatabase(), registry);
    if (offered.length > 0) log('info', 'blocks of modules made available', { offered });
    // Modules that this version brings to an instance that had them switched on (docs/adr/0035).
    const granted = (await grantArrivedModules(getDatabase(), registry)).filter(
      (grant) => grant.permissions.length > 0,
    );
    if (granted.length > 0) log('info', 'editor role extended for new modules', { granted });
    // Moved addresses logged before the redirect table existed become its 301s, once.
    const replayed = await replayRedirectHistory(getDatabase());
    if (replayed !== null) log('info', 'redirect history replayed', { written: replayed });
    // The crawlers this version knows get their rules; the admin's ticks stay (docs/adr/0057).
    await builtInCrawlersReady(getDatabase());
    // Bodies saved before search existed get their plain text, once (docs/adr/0024).
    const filled = await fillBodyText(getDatabase());
    if (filled > 0) log('info', 'search text filled', { rows: filled });
    // The visitor's address is judged by Cloudflare's ranges (docs/adr/0052): the stored ones,
    // re-read every ten minutes; those shipped with the version until a worker has read any.
    await followCloudflareRanges(getDatabase());
    const dir = backupsDir();
    if (dir) await finishPendingUpgrade(dir);
    // Migrations are done and the lock is released: now the worker may take jobs.
    if (hasRole('worker')) {
      worker = await startWorker({
        jobs: getJobs(),
        db: getDatabase(),
        storage: getStorage(),
        imageConcurrency: BLUEPAX_IMAGE_CONCURRENCY ?? DEFAULT_IMAGE_CONCURRENCY,
        backupsDir: dir,
        databaseUrl: DATABASE_URL ?? '',
        encryptionKey: encryptionKey(),
        r2Endpoint: r2EndpointOverride(),
        userAgent: WEBHOOK_USER_AGENT,
        mail: { origin: ORIGIN, resetKey: signingKey(RESET_KEY_PURPOSE) },
        refreshRanges: () =>
          refreshCloudflareRanges(getDatabase(), { url: BLUEPAX_CLOUDFLARE_IPS_ENDPOINT }),
        refreshCrawlerRanges: () =>
          refreshCrawlerRanges(getDatabase(), { endpoint: crawlerRangesEndpointOverride() }),
        googleEndpoint: googleEndpointOverride(),
        geoEndpoint: geoEndpointOverride(),
        aiEndpoint: aiEndpointOverride(),
        insightsSchedules: BLUEPAX_INSIGHTS_SCHEDULES !== 'off',
      });
    }
    stopOnShutdown();
  } catch (error) {
    // Drizzle wraps the database's own message (e.g. a failed migration) in `cause`.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    log('error', 'startup failed, not serving', {
      error: error instanceof Error ? error.message : String(error),
      ...(cause ? { cause } : {}),
    });
    throw error;
  }
  log('info', 'started', { roles: [...BLUEPAX_ROLES], build: __BLUEPAX_BUILD_INFO__ });
}
