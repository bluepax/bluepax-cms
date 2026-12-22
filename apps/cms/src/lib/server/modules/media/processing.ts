// Derived files made by the worker, see docs/spec/README.md chapter 10 ("媒体处理") and
// docs/adr/0028. Changes to the library only mark an item `pending` (library.ts,
// `requestDerived`); the worker's hand-over sends each such item a job on the `image` queue,
// and the job makes whatever the item lacks: responsive AVIF / WebP variants, the OG image and
// the site icons, depending on the file and the purposes it is used for. The job checks the
// item again before it records anything, so a replacement, a deletion or a newer request made
// meanwhile never ends up with wrong files.
import { schema, type Database } from '@bluepax/db';
import { IMAGE_RETRY_LIMIT, type Jobs } from '@bluepax/jobs';
import { variantKey, type StorageDriver } from '@bluepax/storage';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { log } from '../../log.ts';
import { emitMediaProcessed } from '../../webhooks/outbox.ts';
import { MediaError } from './errors.ts';
import {
  hasResponsiveVariants,
  ogImage,
  readImage,
  responsiveVariants,
  siteIcons,
  variantWidths,
  type DerivedFile,
  type ImageInfo,
} from './images.ts';
import {
  deleteStored,
  purposesOf,
  writeDerived,
  type DerivedError,
  type UsagePurpose,
} from './library.ts';

/** How often the worker looks for items to hand to the queue (as the webhook hand-over). */
export const IMAGE_RELAY_INTERVAL_MS = 2_000;

/** Items handed over per round; more wait for the next one. */
const BATCH = 100;

/**
 * An item still pending after this long probably lost its job (e.g. the worker was killed on
 * the last attempt); the admin then offers to try again.
 */
export const STALE_PENDING_MS = 10 * 60_000;

/**
 * Hands pending items that have no job yet to the `image` queue; returns how many. The media ID
 * is the job's singleton key, so an item that already has a job waiting gets no second one: the
 * waiting job reads the item when it runs.
 */
export async function relayImageJobs(db: Database, jobs: Pick<Jobs, 'send'>): Promise<number> {
  const m = schema.media;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: m.id })
      .from(m)
      .where(and(eq(m.derivedStatus, 'pending'), isNull(m.derivedQueuedAt)))
      .orderBy(asc(m.derivedUpdatedAt))
      .limit(BATCH)
      // Not `for update`: saves that use media lock the rows `for key share` meanwhile.
      .for('no key update', { skipLocked: true });
    if (rows.length === 0) return 0;
    for (const row of rows) {
      await jobs.send('image', { mediaId: row.id }, { singletonKey: row.id });
    }
    await tx
      .update(m)
      .set({ derivedQueuedAt: sql`now()` })
      .where(
        inArray(
          m.id,
          rows.map((r) => r.id),
        ),
      );
    return rows.length;
  });
}

/** A failure that trying again does not cure. */
class Unprocessable extends Error {
  readonly code: Exclude<DerivedError, 'error'>;
  constructor(code: Exclude<DerivedError, 'error'>) {
    super(code);
    this.code = code;
  }
}

/** One group of derived files: all of them are made together, the missing ones are written. */
interface FileGroup {
  keys: string[];
  make: () => Promise<DerivedFile[]>;
}

/** The derived files the item needs now, by group. */
function neededGroups(
  original: string,
  data: Uint8Array,
  mimeType: string,
  info: ImageInfo,
  purposes: ReadonlySet<UsagePurpose>,
): FileGroup[] {
  const groups: FileGroup[] = [];
  if (hasResponsiveVariants(mimeType, info)) {
    groups.push({
      keys: variantWidths(info.width).flatMap((w) => [
        variantKey(original, `w${w}`, 'avif'),
        variantKey(original, `w${w}`, 'webp'),
      ]),
      make: () => responsiveVariants(data, info),
    });
  }
  if (purposes.has('og')) {
    groups.push({
      keys: [variantKey(original, 'og', 'jpg')],
      make: async () => [await ogImage(data, info)],
    });
  }
  if (purposes.has('site_icon')) {
    groups.push({
      keys: [
        variantKey(original, 'favicon', 'ico'),
        variantKey(original, 'apple-touch', 'png'),
        variantKey(original, 'pwa-192', 'png'),
        variantKey(original, 'pwa-512', 'png'),
      ],
      make: () => siteIcons(data),
    });
  }
  return groups;
}

export type ProcessOutcome =
  /** The item is gone, or nothing is pending for it. */
  | 'skipped'
  /** Files made (or none were missing) and recorded. */
  | 'done'
  /** The item was replaced or deleted while the job ran; what it made was thrown away. */
  | 'stale'
  /** Recorded as failed. */
  | 'failed';

export interface ProcessContext {
  db: Database;
  storage: StorageDriver;
}

/**
 * Deletes files this job wrote that no object row knows: a job that overran its expiry may meet
 * its own retry, and neither may delete what the other recorded.
 */
async function discard(ctx: ProcessContext, written: readonly string[]): Promise<void> {
  if (written.length === 0) return;
  const o = schema.mediaObjects;
  const known = await ctx.db
    .select({ key: o.key })
    .from(o)
    .where(and(eq(o.driver, ctx.storage.name), inArray(o.key, [...written])));
  const keep = new Set(known.map((k) => k.key));
  await deleteStored(
    ctx.storage,
    written.filter((key) => !keep.has(key)),
  );
}

/** Records that the worker gave up, unless a newer request came in meanwhile. */
async function recordFailure(
  db: Database,
  id: string,
  version: number,
  code: DerivedError,
): Promise<void> {
  const m = schema.media;
  await db
    .update(m)
    .set({ derivedStatus: 'failed', derivedError: code, derivedUpdatedAt: sql`now()` })
    .where(and(eq(m.id, id), eq(m.derivedVersion, version), eq(m.derivedStatus, 'pending')));
}

/**
 * Makes the derived files a media item lacks and records them. `final` is the job's last
 * attempt: an unexpected error is then recorded as `error` before it is thrown again; earlier
 * attempts just throw and are retried.
 */
export async function processMedia(
  ctx: ProcessContext,
  mediaId: string,
  options: { final: boolean },
): Promise<ProcessOutcome> {
  const m = schema.media;
  const [row] = await ctx.db.select().from(m).where(eq(m.id, mediaId));
  if (!row || row.derivedStatus !== 'pending') return 'skipped';
  const version = row.derivedVersion;
  const written: string[] = [];
  try {
    const stream = await ctx.storage.get(row.key);
    if (!stream) {
      // Replaced or deleted since the job read the item: its old file is gone, nothing failed.
      const [current] = await ctx.db.select({ key: m.key }).from(m).where(eq(m.id, mediaId));
      if (current?.key !== row.key) return 'stale';
      throw new Unprocessable('missing_original');
    }
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    let info: ImageInfo;
    try {
      info = await readImage(data);
    } catch (error) {
      if (error instanceof MediaError) throw new Unprocessable('invalid_file');
      throw error;
    }
    const existing = new Set(
      (
        await ctx.db
          .select({ key: schema.mediaObjects.key })
          .from(schema.mediaObjects)
          .where(
            and(
              eq(schema.mediaObjects.mediaId, mediaId),
              eq(schema.mediaObjects.driver, ctx.storage.name),
            ),
          )
      ).map((o) => o.key),
    );
    const groups = neededGroups(
      row.key,
      data,
      row.mimeType,
      info,
      await purposesOf(ctx.db, mediaId),
    );
    const files: DerivedFile[] = [];
    for (const group of groups) {
      if (group.keys.every((key) => existing.has(key))) continue;
      const made = await group.make();
      files.push(...made.filter((f) => !existing.has(variantKey(row.key, f.variant, f.ext))));
    }
    const objects = await writeDerived(ctx.storage, row.key, files, written);

    const outcome = await ctx.db.transaction(async (tx) => {
      const [current] = await tx
        .select({ key: m.key, version: m.derivedVersion })
        .from(m)
        .where(eq(m.id, mediaId))
        .for('no key update');
      if (!current || current.key !== row.key) return 'stale' as const;
      const inserted =
        objects.length === 0
          ? []
          : await tx
              .insert(schema.mediaObjects)
              .values(objects.map((o) => ({ ...o, mediaId })))
              .onConflictDoNothing()
              .returning({ key: schema.mediaObjects.key });
      if (current.version === version) {
        await tx
          .update(m)
          .set({ derivedStatus: 'ready', derivedError: null, derivedUpdatedAt: sql`now()` })
          .where(eq(m.id, mediaId));
      }
      // The pages that use the item can offer the new files now.
      if (inserted.length > 0) await emitMediaProcessed(tx, mediaId);
      // The R2 mirror's hand-over finds the new objects and uploads them (mirror.ts).
      return 'done' as const;
    });
    if (outcome === 'stale') {
      await discard(ctx, written);
      log('info', 'media changed while its files were made, discarded them', {
        media: mediaId,
      });
    }
    return outcome;
  } catch (error) {
    await discard(ctx, written);
    if (error instanceof Unprocessable) {
      await recordFailure(ctx.db, mediaId, version, error.code);
      log('warn', 'media cannot be processed', { media: mediaId, reason: error.code });
      return 'failed';
    }
    if (options.final) await recordFailure(ctx.db, mediaId, version, 'error');
    throw error;
  }
}

/** The part of a pg-boss job the handler reads. */
export interface ImageJob {
  data: { mediaId: string };
  retryCount: number;
}

/** Handler of the `image` queue. */
export function runImageJob(ctx: ProcessContext, job: ImageJob): Promise<ProcessOutcome> {
  return processMedia(ctx, job.data.mediaId, { final: job.retryCount >= IMAGE_RETRY_LIMIT });
}
