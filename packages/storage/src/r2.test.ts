import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driverConformance } from './conformance.ts';
import {
  connectionTestKey,
  createR2Driver,
  isR2AccountId,
  isR2BucketName,
  r2Endpoint,
  StorageError,
  type R2DriverOptions,
  type StorageDriver,
} from './index.ts';
import { createTestBucket, s3TestServer, type TestBucket } from './testing.ts';
import { decodeXmlText, xmlElements, xmlText } from './xml.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const hash = 'ef'.repeat(32);

describe('xml', () => {
  it('decodes named and numeric entities and leaves stray ampersands', () => {
    expect(decodeXmlText('&#34;abc&#34; &amp; &lt;x&gt; &quot;&apos; &#x41;')).toBe(
      `"abc" & <x> "' A`,
    );
    expect(decodeXmlText('a & b &unknown; &#; &#xZZ; &#99999999;')).toBe(
      'a & b &unknown; &#; &#xZZ; &#99999999;',
    );
  });

  it('reads flat elements in order', () => {
    const xml =
      '<R><Contents><Key>a&amp;b</Key></Contents><Contents><Key>c</Key></Contents><Code>X</Code></R>';
    expect(xmlElements(xml, 'Contents')).toEqual(['<Key>a&amp;b</Key>', '<Key>c</Key>']);
    expect(xmlText(xml, 'Key')).toBe('a&b');
    expect(xmlText(xml, 'Missing')).toBeNull();
    expect(xmlElements('<Contents>unclosed', 'Contents')).toEqual([]);
  });

  it('stays fast on large hostile input', () => {
    const started = performance.now();
    xmlElements('<Contents>'.repeat(100_000), 'Contents');
    decodeXmlText('&'.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('r2 settings', () => {
  it('derives the S3 endpoint from the account and jurisdiction', () => {
    expect(r2Endpoint(ACCOUNT)).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com`);
    expect(r2Endpoint(ACCOUNT, 'eu')).toBe(`https://${ACCOUNT}.eu.r2.cloudflarestorage.com`);
    expect(r2Endpoint(ACCOUNT, 'fedramp')).toBe(
      `https://${ACCOUNT}.fedramp.r2.cloudflarestorage.com`,
    );
    expect(() => r2Endpoint('evil.example.com/x')).toThrow();
  });

  it('checks account IDs and bucket names', () => {
    expect(isR2AccountId(ACCOUNT)).toBe(true);
    expect(isR2AccountId(ACCOUNT.toUpperCase())).toBe(false);
    expect(isR2AccountId(`${ACCOUNT}0`)).toBe(false);
    for (const ok of ['abc', 'media-bucket', 'a1-b2', 'x'.repeat(63)]) {
      expect(isR2BucketName(ok), ok).toBe(true);
    }
    for (const bad of ['ab', '-abc', 'abc-', 'ABC', 'a_b', 'a.b', 'x'.repeat(64)]) {
      expect(isR2BucketName(bad), bad).toBe(false);
    }
    expect(() =>
      createR2Driver({ ...options(async () => new Response()), bucket: 'Bad_Name' }),
    ).toThrow(/invalid R2 bucket/);
  });

  it('makes connection test keys that no media object can have', () => {
    const key = connectionTestKey();
    expect(key).toMatch(/^_bluepax\/connection-test\/[0-9a-f-]{36}\.txt$/);
    expect(connectionTestKey()).not.toBe(key);
  });
});

interface Call {
  method: string;
  url: string;
  headers: Headers;
}

function options(fetchImpl: typeof fetch, extra: Partial<R2DriverOptions> = {}): R2DriverOptions {
  return {
    accountId: ACCOUNT,
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    bucket: 'media',
    publicBaseUrl: 'https://media.example.com/',
    fetch: fetchImpl,
    ...extra,
  };
}

/** A fake fetch that answers from `answers` in turn and records the requests. */
function fakeFetch(answers: (Response | Error | 'hang')[], calls: Call[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: new Headers(init?.headers),
    });
    const answer = answers.shift() ?? new Response(null, { status: 500 });
    if (answer === 'hang') {
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    }
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof fetch;
}

const xmlError = (code: string, status: number) =>
  new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>m</Message></Error>`, {
    status,
  });

describe('r2 driver requests', () => {
  it('signs path-style requests to the account endpoint with the body hash', async () => {
    const calls: Call[] = [];
    const driver = createR2Driver(options(fakeFetch([new Response(null)], calls)));
    const body = new TextEncoder().encode('hello');
    const info = await driver.put(`2026/11/${hash}.txt`, body, {
      contentType: 'text/plain',
      cacheControl: 'public, max-age=60, immutable',
    });
    const sha = createHash('sha256').update(body).digest('hex');
    expect(info).toMatchObject({ size: 5, sha256: sha, contentType: 'text/plain' });
    const [call] = calls;
    expect(call!.method).toBe('PUT');
    expect(call!.url).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com/media/2026/11/${hash}.txt`);
    expect(call!.headers.get('authorization')).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=/,
    );
    expect(call!.headers.get('x-amz-content-sha256')).toBe(sha);
    expect(call!.headers.get('x-amz-meta-sha256')).toBe(sha);
    expect(call!.headers.get('cache-control')).toBe('public, max-age=60, immutable');
    expect(driver.publicUrl(`2026/11/${hash}.txt`)).toBe(
      `https://media.example.com/2026/11/${hash}.txt`,
    );
  });

  it('asks for the stored bytes, so a compressing proxy keeps the size', async () => {
    // Cloudflare compresses SVG and ICO answers for a client that accepts gzip, and a HEAD then
    // has no Content-Length: every full verification sent those files again (docs/adr/0033).
    const calls: Call[] = [];
    const compressing = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', url: String(input), headers });
      const plain = headers.get('accept-encoding') === 'identity';
      return new Response(null, {
        headers: {
          'content-type': 'image/svg+xml',
          'x-amz-meta-sha256': hash,
          ...(plain ? { 'content-length': '275' } : { 'content-encoding': 'gzip' }),
        },
      });
    }) as typeof fetch;
    const driver = createR2Driver(options(compressing));
    expect(await driver.stat(`2026/12/${hash}.svg`)).toMatchObject({ size: 275, sha256: hash });
    await driver.get(`2026/12/${hash}.svg`);
    expect(calls.map((c) => c.headers.get('accept-encoding'))).toEqual(['identity', 'identity']);
    // Left out of the signature: a proxy on the way may rewrite it.
    const signed = /SignedHeaders=([^,]+)/.exec(calls[0]!.headers.get('authorization')!)![1]!;
    expect(signed.split(';')).not.toContain('accept-encoding');
  });

  it('works without a public domain but cannot name a public URL then', async () => {
    const calls: Call[] = [];
    const driver = createR2Driver(
      options(fakeFetch([new Response(null)], calls), { publicBaseUrl: undefined }),
    );
    await driver.put('backup.enc', new Uint8Array([1, 2, 3]), {
      contentType: 'application/octet-stream',
    });
    expect(calls[0]!.url).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com/media/backup.enc`);
    expect(() => driver.publicUrl('backup.enc')).toThrow('has no public domain');
  });

  it('refuses a body whose SHA-256 is not the one given', async () => {
    const calls: Call[] = [];
    const driver = createR2Driver(options(fakeFetch([], calls)));
    await expect(
      driver.put(`2026/11/${hash}.txt`, new Uint8Array([1]), {
        contentType: 'text/plain',
        sha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(/does not match/);
    expect(calls).toHaveLength(0);
  });

  it('sends streams unsigned with their length, once', async () => {
    const calls: Call[] = [];
    const driver = createR2Driver(options(fakeFetch([new Response(null, { status: 503 })], calls)));
    await expect(
      driver.put(`2026/11/${hash}.mp4`, Readable.from([Buffer.from('abc')]), {
        contentType: 'video/mp4',
      }),
    ).rejects.toThrow(/needs its size/);
    await expect(
      driver.put(`2026/11/${hash}.mp4`, Readable.from([Buffer.from('abc')]), {
        contentType: 'video/mp4',
        size: 3,
      }),
    ).rejects.toMatchObject({ code: 'http_503', status: 503 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('x-amz-content-sha256')).toBe('UNSIGNED-PAYLOAD');
    expect(calls[0]!.headers.get('content-length')).toBe('3');
  });

  it('retries server errors and lost connections, not refusals', async () => {
    const calls: Call[] = [];
    const ok = new Response(null, {
      headers: { 'content-length': '7', 'last-modified': 'Thu, 10 Dec 2026 12:00:00 GMT' },
    });
    const driver = createR2Driver(
      options(fakeFetch([new Response(null, { status: 503 }), new Error('reset'), ok], calls)),
    );
    expect(await driver.stat(`2026/11/${hash}.txt`)).toMatchObject({ size: 7 });
    expect(calls).toHaveLength(3);

    const refused: Call[] = [];
    const denied = createR2Driver(options(fakeFetch([xmlError('AccessDenied', 403)], refused)));
    await expect(denied.delete(`2026/11/${hash}.txt`)).rejects.toMatchObject({
      name: 'StorageError',
      code: 'AccessDenied',
      status: 403,
    });
    expect(refused).toHaveLength(1);

    const lost: Call[] = [];
    const offline = createR2Driver(
      options(fakeFetch([new Error('a'), new Error('b'), new Error('c')], lost)),
    );
    const error = await offline.exists(`2026/11/${hash}.txt`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageError);
    expect(error).toMatchObject({ code: 'network', status: null });
    expect(lost).toHaveLength(3);
  });

  it('gives up when no answer comes in time', async () => {
    const calls: Call[] = [];
    const driver = createR2Driver(
      options(fakeFetch(['hang'], calls), { timeoutMs: 20, retries: 0 }),
    );
    await expect(driver.get(`2026/11/${hash}.txt`)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('reads every page of a listing and encodes the continuation token', async () => {
    const page = (keys: string[], next: string | null) =>
      new Response(
        `<ListBucketResult><IsTruncated>${next ? 'true' : 'false'}</IsTruncated>` +
          keys.map((k) => `<Contents><Key>${k}</Key><Size>3</Size></Contents>`).join('') +
          (next ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
          '</ListBucketResult>',
      );
    const calls: Call[] = [];
    const driver = createR2Driver(
      options(fakeFetch([page(['2026/a.txt'], 'tok+/='), page(['2026/b.txt'], null)], calls)),
    );
    const keys: string[] = [];
    for await (const o of driver.list('2026/')) keys.push(o.key);
    expect(keys).toEqual(['2026/a.txt', '2026/b.txt']);
    expect(calls[0]!.url).toBe(
      `https://${ACCOUNT}.r2.cloudflarestorage.com/media?list-type=2&max-keys=1000&prefix=2026%2F`,
    );
    expect(calls[1]!.url).toContain('continuation-token=tok%2B%2F%3D');
  });

  it('treats an error body after a copy status 200 as a failure', async () => {
    const calls: Call[] = [];
    const driver = createR2Driver(
      options(fakeFetch([new Response('<Error><Code>InternalError</Code></Error>')], calls)),
    );
    await expect(
      driver.setHeaders!(`2026/11/${hash}.txt`, { contentType: 'text/plain' }),
    ).rejects.toMatchObject({ code: 'InternalError' });
    expect(calls[0]!.headers.get('x-amz-copy-source')).toBe(`/media/2026/11/${hash}.txt`);
    expect(calls[0]!.headers.get('x-amz-metadata-directive')).toBe('REPLACE');
  });
});

// Integration tests: need the S3 emulator (TEST_S3_ENDPOINT, see deploy/dev/compose.yaml).
const server = s3TestServer();

describe.skipIf(!server)('r2 driver on the S3 emulator', { timeout: 30_000 }, () => {
  let bucket: TestBucket;
  let driver: StorageDriver;

  beforeAll(async () => {
    bucket = await createTestBucket(server!, 'driver');
    driver = createR2Driver(bucket.driverOptions);
  });

  afterAll(async () => {
    await bucket?.remove();
  });

  driverConformance(
    () => driver,
    () => bucket.publicBaseUrl,
  );

  it('stores the response headers and the SHA-256 with the object', async () => {
    const key = `2026/12/${hash}.svg`;
    const body = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const sha = createHash('sha256').update(body).digest('hex');
    await driver.put(key, body, {
      contentType: 'image/svg+xml',
      cacheControl: 'public, max-age=86400, immutable',
      contentDisposition: 'attachment',
    });
    expect(await driver.stat(key)).toMatchObject({
      size: body.length,
      contentType: 'image/svg+xml',
      cacheControl: 'public, max-age=86400, immutable',
      contentDisposition: 'attachment',
      sha256: sha,
    });

    // The public domain serves the object without credentials, with its headers.
    const response = await fetch(driver.publicUrl(key));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400, immutable');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);

    // New headers without sending the bytes again (a changed media cache lifetime).
    await driver.setHeaders!(key, {
      contentType: 'image/svg+xml',
      cacheControl: 'public, max-age=172800, immutable',
      contentDisposition: 'attachment',
      sha256: sha,
    });
    expect(await driver.stat(key)).toMatchObject({
      size: body.length,
      cacheControl: 'public, max-age=172800, immutable',
      contentDisposition: 'attachment',
      sha256: sha,
    });
    expect(await new Response(await driver.get(key)).text()).toContain('<svg');
    await driver.delete(key);
  });

  it('names the reason of a refusal', async () => {
    const wrongSecret = createR2Driver({ ...bucket.driverOptions, secretAccessKey: 'wrong' });
    await expect(
      wrongSecret.put(`2026/12/${hash}.txt`, new Uint8Array([1]), { contentType: 'text/plain' }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch', status: 403 });

    const noBucket = createR2Driver({ ...bucket.driverOptions, bucket: 'bluepax-no-such-bucket' });
    await expect(
      noBucket.put(`2026/12/${hash}.txt`, new Uint8Array([1]), { contentType: 'text/plain' }),
    ).rejects.toMatchObject({ code: 'NoSuchBucket', status: 404 });

    await expect(
      driver.setHeaders!(`2026/12/${hash}.missing`, { contentType: 'text/plain' }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
