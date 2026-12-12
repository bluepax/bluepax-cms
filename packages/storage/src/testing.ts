// Test helpers for the r2 driver: a local S3 emulator (versitygw, docs/adr/0027) stands in for
// Cloudflare R2 in development and CI. Every suite gets its own bucket, readable without
// credentials like an R2 bucket behind its public domain, and removes it afterwards.
import { randomBytes } from 'node:crypto';
import type { R2DriverOptions } from './r2.ts';
import { S3Connection, s3Error } from './r2.ts';
import { xmlElements, xmlText } from './xml.ts';

export interface S3TestServer {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * The emulator named by TEST_S3_ENDPOINT, or null when it is not set (suites then skip, like the
 * database suites without TEST_DATABASE_URL). The credentials default to the dev compose ones.
 */
export function s3TestServer(env: NodeJS.ProcessEnv = process.env): S3TestServer | null {
  if (!env.TEST_S3_ENDPOINT) return null;
  return {
    endpoint: env.TEST_S3_ENDPOINT,
    accessKeyId: env.TEST_S3_ACCESS_KEY_ID ?? 'bluepax',
    secretAccessKey: env.TEST_S3_SECRET_ACCESS_KEY ?? 'bluepax-dev-secret',
  };
}

export interface TestBucket {
  name: string;
  /**
   * Where objects can be read without credentials, as through R2's public domain (for a private
   * bucket, the address an anonymous read is refused at).
   */
  publicBaseUrl: string;
  /** Options for `createR2Driver` that reach this bucket on the emulator. */
  driverOptions: R2DriverOptions;
  /** Deletes every object and the bucket. */
  remove(): Promise<void>;
}

/**
 * Creates (or empties) a bucket on the emulator and makes its objects publicly readable, unless
 * `private` is set (the off-site backups, docs/adr/0032: its driver options then have no public
 * domain). `name` becomes part of the bucket name; a random suffix keeps parallel suites apart
 * unless `exact` is set (the dev bucket).
 */
export async function createTestBucket(
  server: S3TestServer,
  name: string,
  { exact = false, private: isPrivate = false }: { exact?: boolean; private?: boolean } = {},
): Promise<TestBucket> {
  const bucket = exact ? name : `bluepax-test-${name}-${randomBytes(3).toString('hex')}`;
  const s3 = new S3Connection({ ...server, retries: 5 });
  const path = `/${bucket}`;
  const created = await s3.request('PUT', path, {
    body: new TextEncoder().encode(
      '<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        '<LocationConstraint>auto</LocationConstraint></CreateBucketConfiguration>',
    ),
    readBody: true,
  });
  if (created.status !== 200 && xmlText(created.text, 'Code') !== 'BucketAlreadyOwnedByYou') {
    throw s3Error('PUT', path, created);
  }
  if (isPrivate) {
    // A leftover bucket of the same name may still be public.
    const removed = await s3.request('DELETE', path, { query: { policy: '' }, readBody: true });
    if (removed.status >= 300 && removed.status !== 404) {
      throw s3Error('DELETE', `${path}?policy`, removed);
    }
  } else {
    const policy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: '*',
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${bucket}/*`],
        },
      ],
    });
    const allowed = await s3.request('PUT', path, {
      query: { policy: '' },
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(policy),
      readBody: true,
    });
    if (allowed.status >= 300) throw s3Error('PUT', `${path}?policy`, allowed);
  }

  async function empty(): Promise<void> {
    for (;;) {
      const listed = await s3.request('GET', path, {
        query: { 'list-type': '2' },
        readBody: true,
      });
      if (listed.status !== 200) throw s3Error('GET', path, listed);
      const keys = xmlElements(listed.text, 'Contents')
        .map((entry) => xmlText(entry, 'Key'))
        .filter((key): key is string => key !== null);
      if (keys.length === 0) return;
      for (const key of keys) {
        await s3.request('DELETE', `${path}/${key.split('/').map(encodeURIComponent).join('/')}`, {
          readBody: true,
        });
      }
    }
  }

  // A suite's leftover bucket from an aborted run starts empty; the dev bucket keeps its files.
  if (created.status !== 200 && !exact) await empty();
  return {
    name: bucket,
    publicBaseUrl: `${s3.endpoint}/${bucket}`,
    driverOptions: {
      accountId: '0'.repeat(32),
      bucket,
      accessKeyId: server.accessKeyId,
      secretAccessKey: server.secretAccessKey,
      ...(isPrivate ? {} : { publicBaseUrl: `${s3.endpoint}/${bucket}` }),
      endpoint: server.endpoint,
    },
    async remove() {
      await empty();
      const removed = await s3.request('DELETE', path, { readBody: true });
      if (removed.status >= 300 && removed.status !== 404) throw s3Error('DELETE', path, removed);
    },
  };
}
