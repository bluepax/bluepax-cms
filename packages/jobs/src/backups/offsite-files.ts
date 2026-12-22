// Off-site copies of the daily backups (chapter 23, "备份与可观测"; docs/adr/0032): the file format
// and the object names in the off-site bucket. Every copy is encrypted with AES-256-GCM under a
// key derived from ENCRYPTION_KEY, so a restored instance, which needs that key anyway, can always
// read it. This module loads no queue code: the restore command (`apps/cms/cli/offsite.ts`) uses
// it as `@bluepax/jobs/offsite`.
//
// Format: a 28-byte header (8-byte magic `BPXBAK` 0x01 0x00, 8-byte key ID, 12-byte nonce), the
// ciphertext (as long as the backup), a 16-byte GCM tag. The header is the GCM's additional data,
// so a changed byte anywhere fails the decryption.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  type DecipherGCM,
} from 'node:crypto';
import { access, open, rename, rm } from 'node:fs/promises';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StorageDriver } from '@bluepax/storage';
import { parseBackupFileName, type BackupKind } from './files.ts';

/** First bytes of every off-site copy: `BPXBAK`, format version 1, a zero byte. */
const MAGIC = Buffer.from([0x42, 0x50, 0x58, 0x42, 0x41, 0x4b, 0x01, 0x00]);
const KEY_ID_BYTES = 8;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
export const OFFSITE_HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + NONCE_BYTES;
/** What encryption adds to a backup: the header and the tag. */
export const OFFSITE_OVERHEAD_BYTES = OFFSITE_HEADER_BYTES + TAG_BYTES;
/**
 * Largest backup one copy may hold: GCM allows about 64 GiB under one nonce; a CMS database is
 * far smaller.
 */
export const OFFSITE_MAX_BYTES = 64 * 1024 ** 3 - 64;
/** Suffix of a copy's object name: `daily-20261213-030000Z.dump.enc`. */
export const OFFSITE_SUFFIX = '.enc';

/** Parses ENCRYPTION_KEY: 32 bytes, base64 (the same rule as the CMS). */
export function parseEncryptionKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes encoded as base64');
  return key;
}

/** The key the off-site copies are encrypted with, derived from ENCRYPTION_KEY with HKDF. */
export function offsiteKey(encryptionKey: Buffer): Buffer {
  return Buffer.from(
    hkdfSync('sha256', encryptionKey, Buffer.alloc(0), 'bluepax:offsite-backup:v1', 32),
  );
}

/** The key's fingerprint (16 hex digits), written into every copy and shown to the admin. */
export function offsiteKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest().subarray(0, KEY_ID_BYTES).toString('hex');
}

/** Size of the copy of a backup of `bytes` bytes. */
export function encryptedSize(bytes: number): number {
  return bytes + OFFSITE_OVERHEAD_BYTES;
}

/** `daily-20261213-030000Z.dump` → `daily-20261213-030000Z.dump.enc`. */
export function offsiteObjectKey(backupName: string): string {
  return `${backupName}${OFFSITE_SUFFIX}`;
}

/** The backup a copy holds, from its object key; null for anything else in the bucket. */
export function backupOfObjectKey(
  key: string,
): { name: string; kind: BackupKind; takenAt: Date } | null {
  if (!key.endsWith(OFFSITE_SUFFIX)) return null;
  const name = key.slice(0, -OFFSITE_SUFFIX.length);
  const parsed = parseBackupFileName(name);
  return parsed ? { name, ...parsed } : null;
}

export interface OffsiteObject {
  /** The backup's file name (without `.enc`). */
  name: string;
  kind: BackupKind;
  takenAt: Date;
  /** Size of the copy (the backup + 44 bytes). */
  bytes: number;
}

/** The backup copies in the bucket, newest first; other objects are left out. */
export async function listOffsiteObjects(driver: StorageDriver): Promise<OffsiteObject[]> {
  const found: OffsiteObject[] = [];
  for await (const object of driver.list()) {
    const backup = backupOfObjectKey(object.key);
    if (backup) found.push({ ...backup, bytes: object.size });
  }
  return found.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
}

export type BackupDecryptionCode = 'not_a_backup' | 'unsupported_version' | 'wrong_key' | 'damaged';

const DECRYPTION_MESSAGES: Record<BackupDecryptionCode, string> = {
  not_a_backup: 'the file is not an encrypted BluePax backup',
  unsupported_version: 'the file was written by a newer version of BluePax CMS',
  wrong_key: 'the file was encrypted with another ENCRYPTION_KEY',
  damaged: 'the file is damaged or incomplete',
};

export class BackupDecryptionError extends Error {
  override name = 'BackupDecryptionError';
  readonly code: BackupDecryptionCode;

  constructor(code: BackupDecryptionCode, detail?: string) {
    super(detail ? `${DECRYPTION_MESSAGES[code]} (${detail})` : DECRYPTION_MESSAGES[code]);
    this.code = code;
  }
}

/**
 * A stream that turns a backup into its encrypted copy: header, ciphertext, tag. Fails when more
 * than `OFFSITE_MAX_BYTES` pass through.
 */
export function encryptBackup(key: Buffer): Transform {
  const header = Buffer.concat([
    MAGIC,
    Buffer.from(offsiteKeyId(key), 'hex'),
    randomBytes(NONCE_BYTES),
  ]);
  const cipher = createCipheriv('aes-256-gcm', key, header.subarray(-NONCE_BYTES));
  cipher.setAAD(header);
  let total = 0;
  let started = false;
  const start = (stream: Transform) => {
    if (!started) stream.push(header);
    started = true;
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > OFFSITE_MAX_BYTES) {
        done(new Error(`a backup larger than ${OFFSITE_MAX_BYTES} bytes cannot be encrypted`));
        return;
      }
      start(this);
      done(null, cipher.update(chunk));
    },
    flush(done) {
      start(this);
      this.push(cipher.final());
      done(null, cipher.getAuthTag());
    },
  });
}

/**
 * Decrypts a copy into `file`. The plaintext goes to `<file>.partial` first and is renamed only
 * once the tag checked out, so nothing unauthenticated ever stands under the backup's name. An
 * existing `file` is never overwritten. Returns the size of the backup.
 */
export async function decryptBackupToFile(
  source: AsyncIterable<Uint8Array> | Readable,
  key: Buffer,
  file: string,
): Promise<{ bytes: number }> {
  if (await exists(file)) throw new Error(`${file} exists already`);
  const partial = `${file}.partial`;
  let bytes = 0;
  async function* plaintext(): AsyncGenerator<Buffer> {
    let head = Buffer.alloc(0);
    let decipher: DecipherGCM | null = null;
    // The last 16 bytes seen so far: the tag, once the input ends.
    let tail = Buffer.alloc(0);
    for await (const chunk of source as AsyncIterable<Uint8Array>) {
      let data = Buffer.from(chunk);
      if (!decipher) {
        head = Buffer.concat([head, data]);
        if (head.length < OFFSITE_HEADER_BYTES) continue;
        decipher = decipherFor(head.subarray(0, OFFSITE_HEADER_BYTES), key);
        data = head.subarray(OFFSITE_HEADER_BYTES);
      }
      const joined = Buffer.concat([tail, data]);
      if (joined.length <= TAG_BYTES) {
        tail = joined;
        continue;
      }
      tail = joined.subarray(joined.length - TAG_BYTES);
      const out = decipher.update(joined.subarray(0, joined.length - TAG_BYTES));
      bytes += out.length;
      if (out.length > 0) yield out;
    }
    if (!decipher) {
      throw head.length >= 6 && !head.subarray(0, 6).equals(MAGIC.subarray(0, 6))
        ? new BackupDecryptionError('not_a_backup')
        : new BackupDecryptionError('damaged', 'shorter than its header');
    }
    if (tail.length < TAG_BYTES) throw new BackupDecryptionError('damaged', 'no tag');
    decipher.setAuthTag(tail);
    let last: Buffer;
    try {
      last = decipher.final();
    } catch {
      throw new BackupDecryptionError('damaged', 'the tag does not match');
    }
    bytes += last.length;
    if (last.length > 0) yield last;
  }
  // Opened before anything is read, so removing it on failure cannot race its creation.
  const handle = await open(partial, 'wx');
  try {
    await pipeline(plaintext, handle.createWriteStream());
    if (await exists(file)) throw new Error(`${file} exists already`);
    await rename(partial, file);
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(partial, { force: true });
    throw error;
  }
  return { bytes };
}

/** Checks the header and returns a decipher for what follows it. */
function decipherFor(header: Buffer, key: Buffer): DecipherGCM {
  if (!header.subarray(0, 6).equals(MAGIC.subarray(0, 6))) {
    throw new BackupDecryptionError('not_a_backup');
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupDecryptionError('unsupported_version');
  }
  const keyId = header.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).toString('hex');
  if (keyId !== offsiteKeyId(key)) {
    throw new BackupDecryptionError(
      'wrong_key',
      `key ${keyId}, ENCRYPTION_KEY gives ${offsiteKeyId(key)}`,
    );
  }
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(-NONCE_BYTES));
  decipher.setAAD(header);
  return decipher;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
