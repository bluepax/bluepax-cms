import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import type { ObjectInfo, StorageDriver } from '@bluepax/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BackupDecryptionError,
  backupOfObjectKey,
  decryptBackupToFile,
  encryptBackup,
  encryptedSize,
  listOffsiteObjects,
  OFFSITE_OVERHEAD_BYTES,
  offsiteKey,
  offsiteKeyId,
  offsiteObjectKey,
  parseEncryptionKey,
} from './offsite-files.ts';

const KEY = offsiteKey(Buffer.alloc(32, 7));
const OTHER = offsiteKey(Buffer.alloc(32, 8));

/** The copy of `plain`, encrypted in chunks of `chunk` bytes. */
async function encrypt(plain: Buffer, key = KEY, chunk = 7_001): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (let i = 0; i < plain.length; i += chunk) parts.push(plain.subarray(i, i + chunk));
  const out: Buffer[] = [];
  for await (const piece of Readable.from(parts).pipe(encryptBackup(key))) out.push(piece);
  return Buffer.concat(out);
}

/** Feeds `bytes` to the decryption in chunks of `chunk` bytes. */
function chunks(bytes: Buffer, chunk = 4_096): AsyncIterable<Uint8Array> {
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += chunk) parts.push(bytes.subarray(i, i + chunk));
  return Readable.from(parts);
}

describe('off-site backup files', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bluepax-offsite-files-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('derives the key and its fingerprint from ENCRYPTION_KEY', () => {
    const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 7).toString('base64'));
    expect(offsiteKey(encryptionKey)).toEqual(KEY);
    expect(KEY).toHaveLength(32);
    // Not ENCRYPTION_KEY itself: the stored secrets and the copies use different keys.
    expect(KEY.equals(encryptionKey)).toBe(false);
    expect(offsiteKeyId(KEY)).toMatch(/^[0-9a-f]{16}$/);
    expect(offsiteKeyId(KEY)).not.toBe(offsiteKeyId(OTHER));
    expect(() => parseEncryptionKey('c2hvcnQ=')).toThrow('32 bytes');
  });

  it('round-trips a backup through its encrypted copy', async () => {
    const plain = randomBytes(300_000);
    const copy = await encrypt(plain);
    expect(copy).toHaveLength(encryptedSize(plain.length));
    expect(copy.subarray(0, 6).toString('latin1')).toBe('BPXBAK');
    expect(copy.subarray(8, 16).toString('hex')).toBe(offsiteKeyId(KEY));
    // Random nonces: two copies of the same backup differ.
    expect((await encrypt(plain)).equals(copy)).toBe(false);

    const file = join(dir, 'daily-20261213-030000Z.dump');
    expect(await decryptBackupToFile(chunks(copy, 1_000), KEY, file)).toEqual({
      bytes: plain.length,
    });
    expect((await readFile(file)).equals(plain)).toBe(true);
    expect(await readdir(dir)).toEqual(['daily-20261213-030000Z.dump']);
  });

  it('round-trips an empty backup and reads chunks smaller than the header', async () => {
    const copy = await encrypt(Buffer.alloc(0));
    expect(copy).toHaveLength(OFFSITE_OVERHEAD_BYTES);
    const file = join(dir, 'empty.dump');
    expect(await decryptBackupToFile(chunks(copy, 5), KEY, file)).toEqual({ bytes: 0 });
    expect(await readFile(file)).toHaveLength(0);
  });

  it('decrypts a copy streamed from a file', async () => {
    const plain = Buffer.from('PGDMP '.repeat(50_000));
    await writeFile(join(dir, 'copy.enc'), await encrypt(plain));
    const file = join(dir, 'restored.dump');
    await decryptBackupToFile(createReadStream(join(dir, 'copy.enc')), KEY, file);
    expect(await text(createReadStream(file))).toBe(plain.toString());
  });

  const refusals: [string, (copy: Buffer) => Buffer, BackupDecryptionError['code']][] = [
    ['a changed ciphertext byte', (c) => flip(c, 1_000), 'damaged'],
    ['a changed nonce', (c) => flip(c, 20), 'damaged'],
    ['a changed tag', (c) => flip(c, c.length - 1), 'damaged'],
    ['a missing last byte', (c) => c.subarray(0, -1), 'damaged'],
    ['only part of the header', (c) => c.subarray(0, 20), 'damaged'],
    [
      'a plain pg_dump file',
      () => Buffer.from('PGDMP\u0001\u000e\u0000'.repeat(10)),
      'not_a_backup',
    ],
    ['a newer format version', (c) => flip(c, 6), 'unsupported_version'],
  ];

  it.each(refusals)('refuses %s and leaves no file behind', async (_, change, code) => {
    const copy = change(await encrypt(randomBytes(5_000)));
    const file = join(dir, 'daily-20261213-030000Z.dump');
    const error = await decryptBackupToFile(chunks(copy, 333), KEY, file).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackupDecryptionError);
    expect((error as BackupDecryptionError).code).toBe(code);
    expect(await readdir(dir)).toEqual([]);
  });

  it('names the wrong key before decrypting anything', async () => {
    const copy = await encrypt(randomBytes(5_000), OTHER);
    const error = await decryptBackupToFile(chunks(copy), KEY, join(dir, 'x.dump')).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: 'wrong_key' });
    expect((error as Error).message).toContain(offsiteKeyId(OTHER));
    expect(await readdir(dir)).toEqual([]);
  });

  it('never overwrites an existing file', async () => {
    const file = join(dir, 'daily-20261213-030000Z.dump');
    await writeFile(file, 'kept');
    await expect(
      decryptBackupToFile(chunks(await encrypt(Buffer.from('new'))), KEY, file),
    ).rejects.toThrow('exists already');
    expect(await readFile(file, 'utf8')).toBe('kept');
  });

  it('names copies after their backups and lists only those, newest first', async () => {
    expect(offsiteObjectKey('daily-20261213-030000Z.dump')).toBe('daily-20261213-030000Z.dump.enc');
    expect(backupOfObjectKey('daily-20261213-030000Z.dump.enc')).toEqual({
      name: 'daily-20261213-030000Z.dump',
      kind: 'daily',
      takenAt: new Date('2026-12-13T03:00:00Z'),
    });
    for (const key of [
      'daily-20261213-030000Z.dump',
      '_bluepax/connection-test/x.txt',
      'daily-20261313-030000Z.dump.enc',
      'notes.enc',
    ]) {
      expect(backupOfObjectKey(key)).toBeNull();
    }
    const objects: ObjectInfo[] = [
      { key: '_bluepax/connection-test/x.txt', size: 3, modifiedAt: new Date() },
      { key: 'daily-20261211-030000Z.dump.enc', size: 100, modifiedAt: new Date() },
      { key: 'manual-20261212-100000Z.dump.enc', size: 50, modifiedAt: new Date() },
      { key: 'daily-20261213-030000Z.dump.enc', size: 120, modifiedAt: new Date() },
    ];
    const driver = {
      async *list() {
        yield* objects;
      },
    } as unknown as StorageDriver;
    expect((await listOffsiteObjects(driver)).map((o) => [o.name, o.kind, o.bytes])).toEqual([
      ['daily-20261213-030000Z.dump', 'daily', 120],
      ['manual-20261212-100000Z.dump', 'manual', 50],
      ['daily-20261211-030000Z.dump', 'daily', 100],
    ]);
  });
});

function flip(bytes: Buffer, at: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[at] = copy[at]! ^ 0x01;
  return copy;
}
