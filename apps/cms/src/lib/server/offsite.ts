// The off-site backup (chapter 23, "备份与可观测"; docs/adr/0032): the daily backups, encrypted with
// a key derived from ENCRYPTION_KEY, are copied to a private R2 bucket of their own. Its settings
// live in the settings row `backups.offsite`, never in the instance configuration or its export:
// the Access Key ID and the Secret are encrypted with ENCRYPTION_KEY, the Secret is never shown
// again. As with the media bucket (docs/adr/0027) every change of the values starts a new
// revision, and syncing needs a passed test of the current one. The sync itself
// (`runOffsiteSync`) is in @bluepax/jobs; this module holds the settings, the connection test,
// switching it on and off and starting a sync. All of it is on "设置 → 备份" (`site.backups`).
import { randomUUID } from 'node:crypto';
import { schema, type Database, type Executor } from '@bluepax/db';
import {
  OFFSITE_SYNC,
  offsiteKey,
  offsiteKeyId,
  type Jobs,
  type OffsiteCopy,
  type OffsiteRunDetails,
} from '@bluepax/jobs';
import {
  connectionTestKey,
  createR2Driver,
  isR2AccountId,
  isR2BucketName,
  R2_JURISDICTIONS,
  StorageError,
  type R2DriverOptions,
  type R2Jurisdiction,
  type StorageDriver,
} from '@bluepax/storage';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from './audit.ts';
import { readBackupSettings } from './backups.ts';
import { r2Readiness } from './modules/media/r2.ts';
import type { Actor } from './modules/site/settings.ts';
import { InvalidInputError, parseInput } from './modules/site/values.ts';
import { decrypt, encrypt } from './security/crypto.ts';

export type { OffsiteRunDetails };

export const OFFSITE_SETTINGS_KEY = 'backups.offsite';
/** How long each step of the connection test may take. */
const TEST_TIMEOUT_MS = 10_000;

/**
 * Why an off-site request is refused; shown as the message `backups_offsite_error_<code>`.
 * - `offsite_same_bucket`: the bucket is the media bucket (they must not be shared).
 * - `offsite_untested`: enabling or syncing needs a passed test of the current values.
 * - `offsite_enabled`: the settings cannot be removed while the off-site backup is on.
 * - `offsite_off`: syncing needs the off-site backup and the daily backup switched on.
 * - `offsite_pending`: a sync is already waiting.
 */
export type OffsiteErrorCode =
  | 'offsite_same_bucket'
  | 'offsite_untested'
  | 'offsite_enabled'
  | 'offsite_off'
  | 'offsite_pending';

/** A refusal shown on the form, like other settings errors (reason = the code). */
export function offsiteError(code: OffsiteErrorCode): InvalidInputError {
  return new InvalidInputError(['form'], `off-site backup: ${code}`, code);
}

export type OffsiteTestStepName = 'write' | 'read' | 'list' | 'delete';

export interface OffsiteTestStep {
  step: OffsiteTestStepName;
  status: 'ok' | 'failed' | 'skipped';
  /** R2's error code (`AccessDenied`, `NoSuchBucket` …), `network`, `mismatch` or `not_listed`. */
  code?: string;
}

export interface OffsiteTestResult {
  at: string;
  /** Revision of the settings that were tested. */
  revision: string;
  status: 'passed' | 'failed';
  steps: OffsiteTestStep[];
}

interface StoredOffsite {
  accountId: string;
  jurisdiction: R2Jurisdiction;
  bucket: string;
  /** AES-256-GCM ciphertexts, see security/crypto.ts. */
  accessKeyId: string;
  secretAccessKey: string;
  revision: string;
  savedAt: string;
  lastTest: OffsiteTestResult | null;
  /** When the off-site backup was switched on; null while it is off. */
  enabledAt: string | null;
}

/** What "设置 → 备份" sees: the settings without the Secret. */
export interface OffsiteView {
  accountId: string;
  jurisdiction: R2Jurisdiction;
  accessKeyId: string;
  bucket: string;
  revision: string;
  savedAt: string;
  lastTest: OffsiteTestResult | null;
  /** The last test was of these values and passed (needed to enable and to sync). */
  tested: boolean;
  enabled: boolean;
  enabledAt: string | null;
}

export interface OffsiteOptions {
  /** ENCRYPTION_KEY. */
  key: Buffer;
  /** BLUEPAX_R2_ENDPOINT (development and tests): where R2 requests go instead of Cloudflare. */
  endpoint?: string | undefined;
}

const secretText = z.string().trim().min(1).max(256).regex(/^\S+$/);

const inputSchema = z.strictObject({
  accountId: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => isR2AccountId(v)),
  jurisdiction: z.enum(R2_JURISDICTIONS),
  accessKeyId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9]+$/),
  bucket: z
    .string()
    .trim()
    .refine((v) => isR2BucketName(v)),
});

const isTested = (value: StoredOffsite) =>
  value.lastTest?.revision === value.revision && value.lastTest.status === 'passed';

async function stored(db: Executor): Promise<StoredOffsite | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
  return (row?.value as StoredOffsite | undefined) ?? null;
}

async function write(db: Executor, value: StoredOffsite): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: OFFSITE_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

function viewOf(value: StoredOffsite, key: Buffer): OffsiteView {
  return {
    accountId: value.accountId,
    jurisdiction: value.jurisdiction,
    accessKeyId: decrypt(value.accessKeyId, key),
    bucket: value.bucket,
    revision: value.revision,
    savedAt: value.savedAt,
    lastTest: value.lastTest,
    tested: isTested(value),
    enabled: value.enabledAt !== null,
    enabledAt: value.enabledAt,
  };
}

export async function readOffsiteSettings(db: Executor, key: Buffer): Promise<OffsiteView | null> {
  const value = await stored(db);
  return value ? viewOf(value, key) : null;
}

/** Whether it is on and its values passed a test, without decrypting anything. */
export async function offsiteReadiness(
  db: Executor,
): Promise<{ enabled: boolean; tested: boolean; enabledAt: Date | null; bucket: string } | null> {
  const value = await stored(db);
  if (!value) return null;
  return {
    enabled: value.enabledAt !== null,
    tested: isTested(value),
    enabledAt: value.enabledAt ? new Date(value.enabledAt) : null,
    bucket: value.bucket,
  };
}

/** A driver for the saved bucket (decrypted), or null when none is set up. */
export async function offsiteDriver(
  db: Executor,
  options: OffsiteOptions & Pick<R2DriverOptions, 'timeoutMs' | 'retries' | 'fetch'>,
): Promise<{ driver: StorageDriver; bucket: string } | null> {
  const value = await stored(db);
  if (!value) return null;
  return {
    bucket: value.bucket,
    driver: createR2Driver({
      accountId: value.accountId,
      jurisdiction: value.jurisdiction,
      bucket: value.bucket,
      accessKeyId: decrypt(value.accessKeyId, options.key),
      secretAccessKey: decrypt(value.secretAccessKey, options.key),
      endpoint: options.endpoint,
      timeoutMs: options.timeoutMs,
      retries: options.retries,
      fetch: options.fetch,
    }),
  };
}

/** Whether two buckets are the same: same account, jurisdiction and name. */
export function sameBucket(
  a: { accountId: string; jurisdiction: string; bucket: string },
  b: { accountId: string; jurisdiction: string; bucket: string },
): boolean {
  return a.accountId === b.accountId && a.jurisdiction === b.jurisdiction && a.bucket === b.bucket;
}

/** The saved off-site bucket, for the media R2 settings to refuse it (no decryption). */
export async function offsiteTarget(
  db: Executor,
): Promise<{ accountId: string; jurisdiction: R2Jurisdiction; bucket: string } | null> {
  const value = await stored(db);
  return value
    ? { accountId: value.accountId, jurisdiction: value.jurisdiction, bucket: value.bucket }
    : null;
}

/** The media bucket's Account ID and jurisdiction, for "使用媒体 R2 的 Account ID". */
export async function mediaR2Account(
  db: Executor,
): Promise<{ accountId: string; jurisdiction: R2Jurisdiction } | null> {
  const media = await r2Readiness(db);
  return media
    ? { accountId: media.target.accountId, jurisdiction: media.target.jurisdiction }
    : null;
}

export interface OffsiteInput {
  accountId: string;
  jurisdiction: string;
  accessKeyId: string;
  /** Empty keeps the saved Secret. */
  secretAccessKey: string;
  bucket: string;
}

/**
 * Saves the off-site bucket's credentials. The Secret is required the first time; later an empty
 * one keeps the saved Secret. Any changed value starts a new revision: while the off-site backup
 * is on, syncing pauses until the new values pass a test. The media bucket is refused.
 */
export async function saveOffsiteSettings(
  db: Database,
  input: OffsiteInput,
  actor: Actor,
  options: OffsiteOptions,
): Promise<OffsiteView> {
  const { secretAccessKey, ...rest } = input;
  const settings = parseInput(inputSchema, rest);
  const newSecret = secretAccessKey.trim() === '' ? null : secretAccessKey.trim();
  if (newSecret !== null && !secretText.safeParse(newSecret).success) {
    throw new InvalidInputError(['secretAccessKey']);
  }
  return db.transaction(async (tx) => {
    // One save at a time; the media R2 settings take the same lock to refuse this bucket.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${OFFSITE_SETTINGS_KEY}))`);
    const media = await r2Readiness(tx);
    if (media && sameBucket(media.target, settings)) throw offsiteError('offsite_same_bucket');
    const before = await stored(tx);
    if (!before && newSecret === null) throw new InvalidInputError(['secretAccessKey']);
    const beforeKeyId = before ? decrypt(before.accessKeyId, options.key) : null;
    const secretChanged =
      newSecret !== null && (!before || decrypt(before.secretAccessKey, options.key) !== newSecret);
    const fields = (['accountId', 'jurisdiction', 'bucket'] as const).filter(
      (f) => before?.[f] !== settings[f],
    );
    const keyIdChanged = beforeKeyId !== settings.accessKeyId;
    if (before && fields.length === 0 && !keyIdChanged && !secretChanged) {
      return viewOf(before, options.key);
    }
    const value: StoredOffsite = {
      ...settings,
      accessKeyId: encrypt(settings.accessKeyId, options.key),
      secretAccessKey: secretChanged ? encrypt(newSecret!, options.key) : before!.secretAccessKey,
      revision: randomUUID(),
      savedAt: new Date().toISOString(),
      lastTest: before?.lastTest ?? null,
      enabledAt: before?.enabledAt ?? null,
    };
    await write(tx, value);
    await audit(tx, {
      action: 'site.offsite_update',
      actorId: actor.id,
      targetType: 'settings',
      targetId: OFFSITE_SETTINGS_KEY,
      // Never the Access Key ID or the Secret: only whether they changed.
      details: {
        ...Object.fromEntries(
          fields.map((f) => [f, { from: before?.[f] ?? null, to: settings[f] }]),
        ),
        accessKeyId: keyIdChanged ? 'changed' : 'kept',
        secretAccessKey: secretChanged ? 'changed' : 'kept',
      },
      ip: actor.ip,
    });
    return viewOf(value, options.key);
  });
}

/** Removes the credentials; refused while the off-site backup is on. Copies in R2 stay. */
export async function removeOffsiteSettings(db: Database, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${OFFSITE_SETTINGS_KEY}))`);
    const before = await stored(tx);
    if (!before) return;
    if (before.enabledAt !== null) throw offsiteError('offsite_enabled');
    await tx.delete(schema.settings).where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
    await audit(tx, {
      action: 'site.offsite_remove',
      actorId: actor.id,
      targetType: 'settings',
      targetId: OFFSITE_SETTINGS_KEY,
      ip: actor.ip,
    });
  });
}

/** Queues a sync; false when one is already waiting (it reads the folder when it starts). */
export async function requestOffsiteSync(jobs: Pick<Jobs, 'send'>): Promise<boolean> {
  return (await jobs.send('offsite', {}, { singletonKey: OFFSITE_SYNC })) !== null;
}

/** Switches it on; needs a passed test of the current values. Sends a first sync. */
export async function enableOffsite(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<void> {
  const changed = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${OFFSITE_SETTINGS_KEY}))`);
    const before = await stored(tx);
    if (!before || !isTested(before)) throw offsiteError('offsite_untested');
    if (before.enabledAt !== null) return false;
    await write(tx, { ...before, enabledAt: new Date().toISOString() });
    await audit(tx, {
      action: 'site.offsite_enable',
      actorId: actor.id,
      targetType: 'settings',
      targetId: OFFSITE_SETTINGS_KEY,
      details: { bucket: before.bucket },
      ip: actor.ip,
    });
    return true;
  });
  if (changed) await requestOffsiteSync(jobs);
}

/** Switches it off: nothing more is copied; the copies in R2 and the results stay. */
export async function disableOffsite(db: Database, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${OFFSITE_SETTINGS_KEY}))`);
    const before = await stored(tx);
    if (!before || before.enabledAt === null) return;
    await write(tx, { ...before, enabledAt: null });
    await audit(tx, {
      action: 'site.offsite_disable',
      actorId: actor.id,
      targetType: 'settings',
      targetId: OFFSITE_SETTINGS_KEY,
      ip: actor.ip,
    });
  });
}

/**
 * Whether a sync may run now: on, tested and the daily backup switched on. The sync job checks
 * it when it starts and does nothing otherwise.
 */
export async function offsiteSyncAllowed(db: Executor): Promise<boolean> {
  const [readiness, backups] = await Promise.all([offsiteReadiness(db), readBackupSettings(db)]);
  return !!readiness?.enabled && readiness.tested && backups?.enabled !== false;
}

/** "立即同步": refused unless a sync may run, or while one is waiting. */
export async function startOffsiteSync(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
): Promise<void> {
  const readiness = await offsiteReadiness(db);
  if (!readiness?.enabled || (await readBackupSettings(db))?.enabled === false) {
    throw offsiteError('offsite_off');
  }
  if (!readiness.tested) throw offsiteError('offsite_untested');
  if (!(await requestOffsiteSync(jobs))) throw offsiteError('offsite_pending');
  await audit(db, {
    action: 'site.offsite_sync',
    actorId: actor.id,
    targetType: 'settings',
    targetId: OFFSITE_SETTINGS_KEY,
    ip: actor.ip,
  });
}

export interface OffsiteTestServices extends OffsiteOptions {
  /** Driver for the saved settings; replaced in tests. */
  driver?: StorageDriver;
}

const codeOf = (error: unknown): string => (error instanceof StorageError ? error.code : 'network');

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * "测试连接": writes a small test object, reads it back, finds it by listing (the sync lists the
 * bucket) and deletes it. Each step stops after 10 s and is not retried. The result is stored for
 * the revision it tested and audited; a passed test while the off-site backup is on sends a sync.
 */
export async function testOffsiteConnection(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
  services: OffsiteTestServices,
): Promise<OffsiteTestResult | null> {
  const before = await stored(db);
  if (!before) return null;
  const driver =
    services.driver ??
    (await offsiteDriver(db, { ...services, timeoutMs: TEST_TIMEOUT_MS, retries: 0 }))!.driver;
  const key = connectionTestKey();
  const at = new Date().toISOString();
  const body = new TextEncoder().encode(`BluePax CMS off-site backup connection test ${at}\n`);
  const steps: OffsiteTestStep[] = [];

  let written = false;
  try {
    await driver.put(key, body, { contentType: 'text/plain; charset=utf-8' });
    written = true;
    steps.push({ step: 'write', status: 'ok' });
  } catch (error) {
    steps.push({ step: 'write', status: 'failed', code: codeOf(error) });
  }

  if (written) {
    try {
      const stream = await driver.get(key);
      const read = stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : null;
      steps.push(
        read && sameBytes(read, body)
          ? { step: 'read', status: 'ok' }
          : { step: 'read', status: 'failed', code: read ? 'mismatch' : 'NoSuchKey' },
      );
    } catch (error) {
      steps.push({ step: 'read', status: 'failed', code: codeOf(error) });
    }
    try {
      let listed = false;
      for await (const object of driver.list(key)) if (object.key === key) listed = true;
      steps.push(
        listed
          ? { step: 'list', status: 'ok' }
          : { step: 'list', status: 'failed', code: 'not_listed' },
      );
    } catch (error) {
      steps.push({ step: 'list', status: 'failed', code: codeOf(error) });
    }
    try {
      await driver.delete(key);
      steps.push({ step: 'delete', status: 'ok' });
    } catch (error) {
      steps.push({ step: 'delete', status: 'failed', code: codeOf(error) });
    }
  } else {
    for (const step of ['read', 'list', 'delete'] as const) steps.push({ step, status: 'skipped' });
  }

  const result: OffsiteTestResult = {
    at,
    revision: before.revision,
    status: steps.some((s) => s.status === 'failed') ? 'failed' : 'passed',
    steps,
  };
  const stillCurrent = await db.transaction(async (tx) => {
    const updated = await tx
      .update(schema.settings)
      .set({
        value: sql`jsonb_set(${schema.settings.value}, '{lastTest}', ${JSON.stringify(result)}::jsonb)`,
      })
      .where(
        and(
          eq(schema.settings.key, OFFSITE_SETTINGS_KEY),
          sql`${schema.settings.value}->>'revision' = ${before.revision}`,
        ),
      )
      .returning({ value: schema.settings.value });
    await audit(tx, {
      action: 'site.offsite_test',
      actorId: actor.id,
      targetType: 'settings',
      targetId: OFFSITE_SETTINGS_KEY,
      details: { status: result.status, steps },
      ip: actor.ip,
    });
    return (updated[0]?.value as StoredOffsite | undefined) ?? null;
  });
  // Resumes a sync paused by changed values.
  if (result.status === 'passed' && stillCurrent?.enabledAt) await requestOffsiteSync(jobs);
  return result;
}

/** What the backups page shows of the off-site backup besides the settings. */
export interface OffsiteState {
  settings: OffsiteView | null;
  /** Fingerprint of the key the copies are encrypted with (`offsite.js key-id` prints it). */
  keyId: string;
  /** The media bucket's Account ID and jurisdiction, to fill in. */
  mediaAccount: { accountId: string; jurisdiction: R2Jurisdiction } | null;
  /** The daily backups in the bucket as the latest successful sync left them. */
  remote: OffsiteCopy[];
  /** When that sync finished and which bucket it wrote to. */
  syncedAt: string | null;
  syncedBucket: string | null;
}

export async function offsiteState(db: Executor, key: Buffer): Promise<OffsiteState> {
  const [settings, mediaAccount, [latest]] = await Promise.all([
    readOffsiteSettings(db, key),
    mediaR2Account(db),
    db
      .select()
      .from(schema.backupRuns)
      .where(and(eq(schema.backupRuns.kind, 'offsite'), eq(schema.backupRuns.status, 'succeeded')))
      .orderBy(desc(schema.backupRuns.startedAt))
      .limit(1),
  ]);
  const details = latest?.details as OffsiteRunDetails | null | undefined;
  return {
    settings,
    keyId: offsiteKeyId(offsiteKey(key)),
    mediaAccount,
    remote: details?.remote ?? [],
    syncedAt: latest ? (latest.finishedAt ?? latest.startedAt).toISOString() : null,
    syncedBucket: details?.bucket ?? null,
  };
}
