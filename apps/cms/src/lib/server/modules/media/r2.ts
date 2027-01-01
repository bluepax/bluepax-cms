// Cloudflare R2 connection ("媒体库 → 存储设置", admin only; docs/spec/README.md chapter 10
// "接入 R2"; docs/adr/0027). The credentials live in the settings row `storage.r2`, never in the
// instance configuration or its export: the Access Key ID and the Secret are encrypted with
// ENCRYPTION_KEY, the Secret is never shown again. Saving and testing are separate steps; every
// change of the values gives them a new revision, and mirroring (M3 item 3) needs a test of the
// current revision that did not fail. While R2 is the distribution origin (docs/adr/0030), the
// public domain stays as it is.
import { randomUUID } from 'node:crypto';
import { schema, type Database, type Executor } from '@bluepax/db';
import {
  connectionTestKey,
  createR2Driver,
  isR2AccountId,
  isR2BucketName,
  R2_JURISDICTIONS,
  StorageError,
  withoutTrailingSlashes,
  type R2DriverOptions,
  type R2Jurisdiction,
  type StorageDriver,
} from '@bluepax/storage';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { decrypt, encrypt } from '../../security/crypto.ts';
import { fetchChecked, headerValue, type OutboundResult } from '../../security/outbound.ts';
import { InvalidInputError, parseInput } from '../site/values.ts';
import { MediaError } from './errors.ts';
import { blocksIndexing, mediaIndexable } from './indexing.ts';
import type { Actor } from './library.ts';
import { readStorageConfig } from './storage.ts';

export const R2_SETTINGS_KEY = 'storage.r2';
/**
 * The off-site backup's settings row (docs/adr/0032, `offsite.ts`): its bucket must not be the
 * media bucket. Read here directly, since that module reads this one.
 */
const OFFSITE_SETTINGS_KEY = 'backups.offsite';
/** How long each step of the connection test may take. */
const TEST_TIMEOUT_MS = 10_000;

export interface R2Settings {
  accountId: string;
  jurisdiction: R2Jurisdiction;
  accessKeyId: string;
  bucket: string;
  /** Where the bucket is served publicly, without a trailing slash. */
  publicBaseUrl: string;
}

export type R2TestStepName = 'write' | 'read' | 'public' | 'delete';
export type R2TestStepStatus = 'ok' | 'warning' | 'failed' | 'skipped';

export interface R2TestStep {
  step: R2TestStepName;
  status: R2TestStepStatus;
  /**
   * Why it failed or warns: R2's error code (`AccessDenied`, `NoSuchBucket`,
   * `SignatureDoesNotMatch` …), `network`, `timeout`, `mismatch`, `http_<status>`, the outbound
   * errors (`dns_failed`, `address_not_allowed` …), `no_robots_header` or
   * `robots_header`.
   */
  code?: string;
}

export interface R2TestResult {
  /** ISO time the test ran. */
  at: string;
  /** Revision of the settings that were tested. */
  revision: string;
  status: 'passed' | 'warning' | 'failed';
  steps: R2TestStep[];
}

interface StoredR2 extends Omit<R2Settings, 'accessKeyId'> {
  /** AES-256-GCM ciphertexts, see security/crypto.ts. */
  accessKeyId: string;
  secretAccessKey: string;
  /** Changes whenever a value changes; a test result names the revision it tested. */
  revision: string;
  savedAt: string;
  lastTest: R2TestResult | null;
}

/** What the admin UI sees: the settings without the Secret, and the last test. */
export interface R2View extends R2Settings {
  revision: string;
  savedAt: string;
  lastTest: R2TestResult | null;
  /** The last test was of these values and did not fail (needed to enable mirroring). */
  tested: boolean;
}

export interface R2Options {
  /** ENCRYPTION_KEY. */
  key: Buffer;
  /** BLUEPAX_R2_ENDPOINT (development and tests): allows http and private addresses. */
  endpoint?: string | undefined;
}

const secretText = z.string().trim().min(1).max(256).regex(/^\S+$/);

function inputSchema(devEndpoint: boolean) {
  return z.strictObject({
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
    publicBaseUrl: z
      .string()
      .trim()
      .max(500)
      .refine((v) => publicBaseUrl(v, devEndpoint) !== null)
      .transform((v) => publicBaseUrl(v, devEndpoint)!),
  });
}

/**
 * The public domain as stored: https (http only with the development endpoint), no credentials,
 * query or fragment; a path is kept (e.g. the emulator serves buckets below `/<bucket>`).
 */
export function publicBaseUrl(value: string, devEndpoint: boolean): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(devEndpoint && url.protocol === 'http:')) return null;
  if (url.username || url.password || url.search || url.hash || !url.hostname) return null;
  if (value.includes('?') || value.includes('#')) return null;
  return withoutTrailingSlashes(url.origin + url.pathname);
}

async function stored(db: Executor): Promise<StoredR2 | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, R2_SETTINGS_KEY));
  return (row?.value as StoredR2 | undefined) ?? null;
}

function viewOf(value: StoredR2, key: Buffer): R2View {
  return {
    accountId: value.accountId,
    jurisdiction: value.jurisdiction,
    accessKeyId: decrypt(value.accessKeyId, key),
    bucket: value.bucket,
    publicBaseUrl: value.publicBaseUrl,
    revision: value.revision,
    savedAt: value.savedAt,
    lastTest: value.lastTest,
    tested: value.lastTest?.revision === value.revision && value.lastTest.status !== 'failed',
  };
}

/** What identifies the bucket: mirroring refuses changes of it (docs/adr/0029). */
export interface R2Target {
  accountId: string;
  jurisdiction: R2Jurisdiction;
  bucket: string;
}

const TARGET_FIELDS = ['accountId', 'jurisdiction', 'bucket'] as const;

/**
 * The saved bucket and whether the current revision passed a test, without decrypting anything:
 * the worker and the system status check it often.
 */
export async function r2Readiness(
  db: Executor,
): Promise<{ target: R2Target; tested: boolean; testedAt: Date | null } | null> {
  const value = await stored(db);
  if (!value) return null;
  const tested = value.lastTest?.revision === value.revision && value.lastTest.status !== 'failed';
  return {
    target: { accountId: value.accountId, jurisdiction: value.jurisdiction, bucket: value.bucket },
    tested,
    testedAt: tested ? new Date(value.lastTest!.at) : null,
  };
}

/** The public domain of the saved settings (no decryption): media URLs on R2 start with it. */
export async function r2PublicBaseUrl(db: Executor): Promise<string | null> {
  return (await stored(db))?.publicBaseUrl ?? null;
}

export async function readR2Settings(db: Executor, key: Buffer): Promise<R2View | null> {
  const value = await stored(db);
  return value ? viewOf(value, key) : null;
}

/** A driver for the saved R2 settings (decrypted), or null when R2 is not set up. */
export async function r2Driver(
  db: Executor,
  options: R2Options & Pick<R2DriverOptions, 'timeoutMs' | 'retries' | 'fetch'>,
): Promise<StorageDriver | null> {
  const value = await stored(db);
  if (!value) return null;
  return createR2Driver({
    accountId: value.accountId,
    jurisdiction: value.jurisdiction,
    bucket: value.bucket,
    publicBaseUrl: value.publicBaseUrl,
    accessKeyId: decrypt(value.accessKeyId, options.key),
    secretAccessKey: decrypt(value.secretAccessKey, options.key),
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    retries: options.retries,
    fetch: options.fetch,
  });
}

export interface R2Input {
  accountId: string;
  jurisdiction: string;
  accessKeyId: string;
  /** Empty keeps the saved Secret. */
  secretAccessKey: string;
  bucket: string;
  publicBaseUrl: string;
}

/**
 * Saves the R2 credentials. The Secret is required the first time; later an empty one keeps the
 * saved Secret. Any changed value starts a new revision, so the last test no longer counts; while
 * mirroring is on, that pauses it until the new values pass a test, and the bucket (Account ID,
 * jurisdiction, name) cannot change at all (docs/adr/0029).
 */
export async function saveR2Settings(
  db: Database,
  input: R2Input,
  actor: Actor,
  options: R2Options,
): Promise<R2View> {
  const { secretAccessKey, ...rest } = input;
  const settings = parseInput(inputSchema(options.endpoint !== undefined), rest);
  const newSecret = secretAccessKey.trim() === '' ? null : secretAccessKey;
  if (newSecret !== null && !secretText.safeParse(newSecret).success) {
    throw new InvalidInputError(['secretAccessKey']);
  }
  return db.transaction(async (tx) => {
    // One save at a time, so two admins saving at once cannot mix their values; the off-site
    // backup's lock too, so the two buckets cannot become the same one at once.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${R2_SETTINGS_KEY}))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${OFFSITE_SETTINGS_KEY}))`);
    const [offsite] = await tx
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, OFFSITE_SETTINGS_KEY));
    const other = offsite?.value as R2Target | undefined;
    if (other && TARGET_FIELDS.every((f) => other[f] === settings[f])) {
      throw new MediaError('r2_offsite_bucket');
    }
    const before = await stored(tx);
    if (!before && newSecret === null) throw new InvalidInputError(['secretAccessKey']);
    const beforeKeyId = before ? decrypt(before.accessKeyId, options.key) : null;
    const secretChanged =
      newSecret !== null &&
      (!before || decrypt(before.secretAccessKey, options.key) !== newSecret.trim());
    const fields = (['accountId', 'jurisdiction', 'bucket', 'publicBaseUrl'] as const).filter(
      (f) => before?.[f] !== settings[f],
    );
    const storage = before && fields.length > 0 ? await readStorageConfig(tx) : null;
    if (storage?.mode === 'mirror' && TARGET_FIELDS.some((f) => fields.includes(f))) {
      throw new MediaError('mirror_enabled');
    }
    // URLs the APIs hand out start with the public domain while R2 is the origin (docs/adr/0030).
    if (storage?.origin === 'r2' && fields.includes('publicBaseUrl')) {
      throw new MediaError('origin_r2');
    }
    const keyIdChanged = beforeKeyId !== settings.accessKeyId;
    const changed = fields.length > 0 || keyIdChanged || secretChanged;
    if (before && !changed) return viewOf(before, options.key);

    const value: StoredR2 = {
      accountId: settings.accountId,
      jurisdiction: settings.jurisdiction,
      bucket: settings.bucket,
      publicBaseUrl: settings.publicBaseUrl,
      accessKeyId: encrypt(settings.accessKeyId, options.key),
      secretAccessKey: secretChanged
        ? encrypt(newSecret!.trim(), options.key)
        : before!.secretAccessKey,
      revision: randomUUID(),
      savedAt: new Date().toISOString(),
      lastTest: before?.lastTest ?? null,
    };
    await tx
      .insert(schema.settings)
      .values({ key: R2_SETTINGS_KEY, value })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: { value, updatedAt: sql`now()` },
      });
    await audit(tx, {
      action: 'media.r2_update',
      actorId: actor.id,
      targetType: 'settings',
      targetId: R2_SETTINGS_KEY,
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

/** Removes the R2 credentials; refused while mirroring is on (docs/adr/0029). */
export async function removeR2Settings(db: Database, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${R2_SETTINGS_KEY}))`);
    if ((await readStorageConfig(tx)).mode === 'mirror') throw new MediaError('mirror_enabled');
    const removed = await tx
      .delete(schema.settings)
      .where(eq(schema.settings.key, R2_SETTINGS_KEY))
      .returning({ key: schema.settings.key });
    if (removed.length === 0) return;
    await audit(tx, {
      action: 'media.r2_remove',
      actorId: actor.id,
      targetType: 'settings',
      targetId: R2_SETTINGS_KEY,
      ip: actor.ip,
    });
  });
}

export interface R2TestServices extends R2Options {
  /** The request to the public domain; replaced in tests. */
  fetchPublic?: typeof fetchChecked;
  /** Driver for the saved settings; replaced in tests. */
  driver?: StorageDriver;
}

const codeOf = (error: unknown): string => (error instanceof StorageError ? error.code : 'network');

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * The public step: the object must come back unchanged. An `X-Robots-Tag` that says otherwise than
 * the indexing switch of the site only warns: the admin sets it at Cloudflare (docs/adr/0086).
 */
function publicStep(result: OutboundResult, expected: Uint8Array, indexable: boolean): R2TestStep {
  if (!result.ok) return { step: 'public', status: 'failed', code: result.error };
  const { status, headers, body } = result.response;
  if (status !== 200) return { step: 'public', status: 'failed', code: `http_${status}` };
  if (!sameBytes(body, expected)) return { step: 'public', status: 'failed', code: 'mismatch' };
  const blocked = blocksIndexing(headerValue(headers, 'x-robots-tag') ?? '');
  if (blocked === indexable) {
    const code = indexable ? 'robots_header' : 'no_robots_header';
    return { step: 'public', status: 'warning', code };
  }
  return { step: 'public', status: 'ok' };
}

/**
 * "测试连接" (chapter 10): writes a small test object, reads it back, fetches it through the public
 * domain and deletes it. Each step stops after 10 s and is not retried. The result is stored for
 * the revision it tested (unless the settings changed meanwhile) and audited.
 */
export async function testR2Connection(
  db: Database,
  actor: Actor,
  services: R2TestServices,
): Promise<R2TestResult | null> {
  const before = await stored(db);
  if (!before) return null;
  const driver =
    services.driver ??
    (await r2Driver(db, { ...services, timeoutMs: TEST_TIMEOUT_MS, retries: 0 }))!;
  const fetchPublic = services.fetchPublic ?? fetchChecked;
  const key = connectionTestKey();
  const at = new Date().toISOString();
  const body = new TextEncoder().encode(`BluePax CMS connection test ${at}\n`);
  const steps: R2TestStep[] = [];

  let written = false;
  try {
    await driver.put(key, body, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: 'no-store',
    });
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
    const response = await fetchPublic(driver.publicUrl(key), {
      allowPrivate: services.endpoint !== undefined,
      timeoutMs: TEST_TIMEOUT_MS,
      maxBytes: body.length + 1024,
    });
    steps.push(publicStep(response, body, await mediaIndexable(db)));
    try {
      await driver.delete(key);
      steps.push({ step: 'delete', status: 'ok' });
    } catch (error) {
      steps.push({ step: 'delete', status: 'failed', code: codeOf(error) });
    }
  } else {
    for (const step of ['read', 'public', 'delete'] as const)
      steps.push({ step, status: 'skipped' });
  }

  const result: R2TestResult = {
    at,
    revision: before.revision,
    status: steps.some((s) => s.status === 'failed')
      ? 'failed'
      : steps.some((s) => s.status === 'warning')
        ? 'warning'
        : 'passed',
    steps,
  };
  await db.transaction(async (tx) => {
    await tx
      .update(schema.settings)
      .set({
        value: sql`jsonb_set(${schema.settings.value}, '{lastTest}', ${JSON.stringify(result)}::jsonb)`,
      })
      .where(
        and(
          eq(schema.settings.key, R2_SETTINGS_KEY),
          sql`${schema.settings.value}->>'revision' = ${before.revision}`,
        ),
      );
    await audit(tx, {
      action: 'media.r2_test',
      actorId: actor.id,
      targetType: 'settings',
      targetId: R2_SETTINGS_KEY,
      details: { status: result.status, steps },
      ip: actor.ip,
    });
  });
  return result;
}
