// The off-site sync (chapter 23, "备份与可观测"; docs/adr/0032): the daily backups the retention
// rules keep locally are encrypted and copied to the off-site bucket, and copies the same rules
// no longer keep are removed there. Recorded in `backup_runs` as kind `offsite`. A failed upload
// throws, so pg-boss retries the job; a failed removal is only recorded and tried again next time.
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { schema, type Database } from '@bluepax/db';
import type { StorageDriver } from '@bluepax/storage';
import { eq } from 'drizzle-orm';
import type { Logger } from '../jobs.ts';
import { listBackups } from './files.ts';
import {
  encryptBackup,
  encryptedSize,
  listOffsiteObjects,
  offsiteKeyId,
  offsiteObjectKey,
  type OffsiteObject,
} from './offsite-files.ts';
import { dailyBackupsToRemove, type RetentionPolicy } from './retention.ts';
import { markInterrupted } from './run.ts';

export interface OffsiteServices {
  db: Database;
  /** The backups folder (`BLUEPAX_BACKUPS_DIR`). */
  dir: string;
  /** The off-site bucket. */
  driver: StorageDriver;
  /** Its name, recorded with the run. */
  bucket: string;
  /** The key the copies are encrypted with (`offsiteKey(ENCRYPTION_KEY)`). */
  key: Buffer;
  /** The retention rules and time zone as they are set now. */
  policy: () => Promise<RetentionPolicy>;
  log: Logger;
  now?: () => Date;
}

export interface OffsiteRequest {
  /** The pg-boss job and its retry count. */
  jobId?: string;
  attempt?: number;
  /** Aborted when the job runs out of time or the process stops. */
  signal?: AbortSignal;
}

/** A copy in the bucket as recorded with a run. */
export interface OffsiteCopy {
  name: string;
  bytes: number;
  takenAt: string;
}

/** What one sync did and found, stored in `backup_runs.details`. */
export interface OffsiteRunDetails {
  bucket: string;
  keyId: string;
  /** Backups copied by this run, newest first. */
  uploaded: string[];
  /** Copies the retention rules no longer keep that could not be removed (tried again next time). */
  removeFailed: string[];
  /** The daily backup copies in the bucket after the run, newest first. */
  remote: OffsiteCopy[];
}

const copyView = (o: OffsiteObject): OffsiteCopy => ({
  name: o.name,
  bytes: o.bytes,
  takenAt: o.takenAt.toISOString(),
});

export async function runOffsiteSync(
  services: OffsiteServices,
  request: OffsiteRequest = {},
): Promise<OffsiteRunDetails> {
  const now = services.now ?? (() => new Date());
  const startedAt = now();
  const { db, dir, driver, log } = services;
  await markInterrupted(db, startedAt, request.jobId);
  const details: OffsiteRunDetails = {
    bucket: services.bucket,
    keyId: offsiteKeyId(services.key),
    uploaded: [],
    removeFailed: [],
    remote: [],
  };
  const [run] = await db
    .insert(schema.backupRuns)
    .values({
      kind: 'offsite',
      status: 'running',
      jobId: request.jobId ?? null,
      attempt: request.attempt ?? 0,
      details: { ...details },
      startedAt,
    })
    .returning({ id: schema.backupRuns.id });
  if (!run) throw new Error('could not record the off-site sync');

  let bytes = 0;
  try {
    const policy = await services.policy();
    const local = (await listBackups(dir)).filter((f) => f.kind === 'daily');
    const dropped = new Set(dailyBackupsToRemove(local, policy));
    const keep = local.filter((f) => !dropped.has(f.name));
    const remote = new Map(
      (await listOffsiteObjects(driver)).filter((o) => o.kind === 'daily').map((o) => [o.name, o]),
    );

    // Newest first: the copy that matters most arrives first.
    for (const file of keep) {
      if (request.signal?.aborted) throw new Error('the off-site sync was stopped');
      const size = encryptedSize(file.bytes);
      if (remote.get(file.name)?.bytes === size) continue;
      const key = offsiteObjectKey(file.name);
      const source = createReadStream(join(dir, file.name));
      const stop = () => source.destroy(new Error('the off-site sync was stopped'));
      request.signal?.addEventListener('abort', stop, { once: true });
      try {
        await new Promise<void>((resolve, reject) => {
          source.once('open', () => resolve());
          source.once('error', reject);
        });
      } catch (error) {
        request.signal?.removeEventListener('abort', stop);
        // Removed in the meantime (the retention rules of a newer backup): nothing to copy.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const encrypted = encryptBackup(services.key);
      // A read error or a stop destroys the encrypted stream too, which ends the upload.
      const piping = pipeline(source, encrypted);
      piping.catch(() => {});
      try {
        await driver.put(key, encrypted, { contentType: 'application/octet-stream', size });
        await piping;
      } finally {
        request.signal?.removeEventListener('abort', stop);
        source.destroy();
      }
      const stored = await driver.stat(key);
      if (stored?.size !== size) {
        throw new Error(`the copy of ${file.name} has ${stored?.size ?? 'no'} bytes, not ${size}`);
      }
      remote.set(file.name, { ...file, bytes: size });
      details.uploaded.push(file.name);
      bytes += size;
    }

    const removed: string[] = [];
    for (const name of dailyBackupsToRemove([...remote.values()], policy)) {
      try {
        await driver.delete(offsiteObjectKey(name));
        remote.delete(name);
        removed.push(name);
      } catch (error) {
        details.removeFailed.push(name);
        log('warn', 'could not remove an off-site backup', {
          file: name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    details.remote = [...remote.values()]
      .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime())
      .map(copyView);

    await db
      .update(schema.backupRuns)
      .set({
        status: 'succeeded',
        file: details.remote[0]?.name ?? null,
        bytes,
        removed,
        details: { ...details },
        finishedAt: now(),
      })
      .where(eq(schema.backupRuns.id, run.id));
    log('info', 'off-site backups synced', {
      bucket: details.bucket,
      uploaded: details.uploaded,
      removed,
      removeFailed: details.removeFailed,
    });
    return details;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .update(schema.backupRuns)
      .set({
        status: 'failed',
        error: message.slice(0, 2000),
        bytes,
        details: { ...details },
        finishedAt: now(),
      })
      .where(eq(schema.backupRuns.id, run.id));
    throw error;
  }
}
