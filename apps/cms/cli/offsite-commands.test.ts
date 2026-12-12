// The restore helper (docs/adr/0032) against the S3 emulator standing in for the off-site bucket.
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { encryptBackup, offsiteKey, offsiteKeyId } from '@bluepax/jobs/offsite';
import { createR2Driver } from '@bluepax/storage';
import { createTestBucket, s3TestServer, type TestBucket } from '@bluepax/storage/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runOffsiteCli } from './offsite-commands.ts';

const s3 = s3TestServer();
const encryptionKey = randomBytes(32);
const KEY = offsiteKey(encryptionKey);

async function encrypted(plain: Buffer, key = KEY): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of Readable.from([plain]).pipe(encryptBackup(key))) parts.push(part);
  return Buffer.concat(parts);
}

/** Runs a command and collects what it prints. */
async function cli(argv: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runOffsiteCli(argv, env, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('offsite.js without a bucket', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bluepax-offsite-cli-'));
  });

  it('prints the key fingerprint and its usage', async () => {
    expect(await cli(['key-id'], { ENCRYPTION_KEY: encryptionKey.toString('base64') })).toEqual({
      code: 0,
      out: offsiteKeyId(KEY),
      err: '',
    });
    expect((await cli(['key-id'], {})).err).toBe('offsite: ENCRYPTION_KEY is not set');
    expect((await cli(['key-id'], { ENCRYPTION_KEY: 'c2hvcnQ=' })).code).toBe(1);
    expect((await cli([], {})).code).toBe(2);
    expect(await cli(['--help'], {})).toMatchObject({
      code: 0,
      out: expect.stringContaining('download'),
    });
    expect((await cli(['restore'], {})).err).toContain('unknown command: restore');
    expect((await cli(['list'], {})).err).toContain('BLUEPAX_OFFSITE_BUCKET');
  });

  it('decrypts a local copy and refuses a wrong key or an existing file', async () => {
    const plain = randomBytes(10_000);
    await writeFile(join(dir, 'copy.enc'), await encrypted(plain));
    const env = { ENCRYPTION_KEY: encryptionKey.toString('base64') };
    const out = join(dir, 'restored.dump');
    expect((await cli(['decrypt', join(dir, 'copy.enc'), out], env)).code).toBe(0);
    expect((await readFile(out)).equals(plain)).toBe(true);
    expect((await cli(['decrypt', join(dir, 'copy.enc'), out], env)).err).toContain(
      'exists already',
    );
    const wrong = await cli(['decrypt', join(dir, 'copy.enc'), join(dir, 'x.dump')], {
      ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    });
    expect(wrong).toMatchObject({
      code: 1,
      err: expect.stringContaining('another ENCRYPTION_KEY'),
    });
    await rm(dir, { recursive: true, force: true });
  });
});

describe.skipIf(!s3)('offsite.js with the off-site bucket', { timeout: 30_000 }, () => {
  let bucket: TestBucket;
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const daily = randomBytes(20_000);

  beforeAll(async () => {
    bucket = await createTestBucket(s3!, 'offsite-cli', { private: true });
    const driver = createR2Driver(bucket.driverOptions);
    for (const [name, body] of [
      ['daily-20261212-030000Z.dump.enc', await encrypted(randomBytes(100))],
      ['daily-20261213-030000Z.dump.enc', await encrypted(daily)],
      ['_bluepax/connection-test/x.txt', Buffer.from('x')],
    ] as const) {
      await driver.put(name, body, { contentType: 'application/octet-stream' });
    }
  });

  afterAll(async () => {
    await bucket?.remove();
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bluepax-offsite-cli-'));
    env = {
      ENCRYPTION_KEY: encryptionKey.toString('base64'),
      BLUEPAX_OFFSITE_ACCOUNT_ID: '0'.repeat(32),
      BLUEPAX_OFFSITE_BUCKET: bucket.name,
      BLUEPAX_OFFSITE_ACCESS_KEY_ID: s3!.accessKeyId,
      BLUEPAX_OFFSITE_SECRET_ACCESS_KEY: s3!.secretAccessKey,
      BLUEPAX_R2_ENDPOINT: s3!.endpoint,
      BLUEPAX_BACKUPS_DIR: dir,
    };
  });

  it('lists the backups newest first, with their own sizes', async () => {
    const { code, out } = await cli(['list'], env);
    expect(code).toBe(0);
    expect(out.split('\n')).toEqual([
      'daily-20261213-030000Z.dump  2026-12-13T03:00:00.000Z  0.0 MB',
      'daily-20261212-030000Z.dump  2026-12-12T03:00:00.000Z  0.0 MB',
    ]);
  });

  it('downloads and decrypts the latest backup into the backups folder', async () => {
    const result = await cli(['download', 'latest'], env);
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toContain(join(dir, 'daily-20261213-030000Z.dump'));
    expect((await readFile(join(dir, 'daily-20261213-030000Z.dump'))).equals(daily)).toBe(true);
    // Never overwritten.
    expect((await cli(['download', 'latest'], env)).err).toContain('exists already');
    // By name, also with .enc, into another folder.
    const other = await mkdtemp(join(tmpdir(), 'bluepax-offsite-cli-'));
    expect(
      (await cli(['download', 'daily-20261212-030000Z.dump.enc', '--dir', other], env)).code,
    ).toBe(0);
    expect(await readdir(other)).toEqual(['daily-20261212-030000Z.dump']);
    expect((await cli(['download', 'daily-20261111-030000Z.dump'], env)).err).toContain(
      'is not in the bucket',
    );
    await rm(other, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses wrong credentials', async () => {
    const result = await cli(['list'], { ...env, BLUEPAX_OFFSITE_SECRET_ACCESS_KEY: 'wrong' });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/^offsite: /);
  });
});
