import { describe, expect, it } from 'vitest';
import type { FetchLike } from './client.ts';
import { CmsError } from './errors.ts';
import {
  createInquiryClient,
  inquiryMayHaveArrived,
  type InquiryClientOptions,
} from './inquiry-client.ts';
import type { InquiryRequest } from './contract.ts';

const BASE = 'https://cms.example.test/';
const KEY = 'bpxf_test-key';
const inquiry: InquiryRequest = { formVersion: 'v', locale: 'en', values: { name: 'Ada' } };
const visitor = { ip: '203.0.113.5', userAgent: 'Example/1.0' };

/** A client whose CMS gives one answer, with the requests it got. */
function setup(status: number, body: unknown, options: Partial<InquiryClientOptions> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...(status === 429 && { 'Retry-After': '9' }),
      },
    });
  };
  return { calls, client: createInquiryClient({ baseUrl: BASE, formKey: KEY, fetch, ...options }) };
}
const error = (code: string, details: Record<string, unknown> = {}) => ({
  error: { code, message: code, details },
});

describe('InquiryClient', () => {
  it('passes the form on with the key and the visitor', async () => {
    const receipt = { id: '1', receivedAt: '2027-01-05T10:00:00.000Z' };
    const { client, calls } = setup(201, receipt);
    expect(await client.submit(inquiry, { ...visitor, userAgent: 'A\r\nX-Evil: 1 中' })).toEqual({
      status: 'received',
      inquiry: receipt,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://cms.example.test/api/inquiry/v1/inquiries');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toMatchObject({
      Authorization: `Bearer ${KEY}`,
      'X-BluePax-Client-IP': '203.0.113.5',
      'X-BluePax-Client-UA': 'AX-Evil: 1 ',
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(inquiry);
  });

  it('gives back what the visitor can put right', async () => {
    const errors = [{ field: 'email', code: 'format' }];
    const submit = (code: string, details?: Record<string, unknown>) =>
      setup(422, error(code, details)).client.submit(inquiry, visitor);
    expect(await submit('invalid_values', { errors })).toEqual({ status: 'invalid', errors });
    expect(await submit('form_outdated')).toEqual({ status: 'outdated' });
    expect(await submit('turnstile_failed')).toEqual({ status: 'unverified' });
    await expect(submit('something_else')).rejects.toBeInstanceOf(CmsError);
  });

  it('throws everything else, and never sends twice', async () => {
    for (const [status, kind] of [
      [429, 'rate_limited'],
      [401, 'unauthorized'],
      [503, 'server'],
    ] as const) {
      const { client, calls } = setup(status, error('x'));
      await expect(client.submit(inquiry, visitor)).rejects.toMatchObject({ status, kind });
      expect(calls).toHaveLength(1);
    }
    await expect(setup(429, error('x')).client.submit(inquiry, visitor)).rejects.toMatchObject({
      retryAfter: 9,
    });
    await expect(setup(201, 'no json').client.submit(inquiry, visitor)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    const offline = setup(0, '', { fetch: () => Promise.reject(new TypeError('offline')) });
    await expect(offline.client.submit(inquiry, visitor)).rejects.toMatchObject({
      kind: 'network',
    });
    const slow = setup(0, '', {
      timeout: 10,
      fetch: (_url, init) =>
        new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    });
    await expect(slow.client.submit(inquiry, visitor)).rejects.toMatchObject({ kind: 'timeout' });
  });

  describe('tells what certainly did not arrive from what nobody knows', () => {
    const failure = (client: ReturnType<typeof createInquiryClient>) =>
      client.submit(inquiry, visitor).then(
        () => expect.unreachable('it was received'),
        (error: unknown) => error,
      );

    it.each([
      [400, false],
      [401, false],
      [404, false],
      [413, false],
      [429, false],
      [408, true],
      [500, true],
      [502, true],
      [503, true],
    ])('an answer %i: %s', async (status, unsure) => {
      expect(inquiryMayHaveArrived(await failure(setup(status, '<html>').client))).toBe(unsure);
    });

    it('no connection', async () => {
      // Both addresses of a host were tried, each with an error of its own.
      const several = (...codes: string[]) =>
        setup(0, '', {
          fetch: () =>
            Promise.reject(
              new TypeError('fetch failed', {
                cause: new AggregateError(
                  codes.map((code) => Object.assign(new Error(), { code })),
                ),
              }),
            ),
        }).client;
      expect(inquiryMayHaveArrived(await failure(several('ECONNREFUSED', 'ENETUNREACH')))).toBe(
        false,
      );
      expect(inquiryMayHaveArrived(await failure(several('ECONNREFUSED', 'ECONNRESET')))).toBe(
        true,
      );
    });

    it('an answer that was nonsense, and errors of something else', async () => {
      expect(inquiryMayHaveArrived(await failure(setup(201, 'no json').client))).toBe(true);
      expect(inquiryMayHaveArrived(new Error('something else'))).toBe(true);
    });
  });

  it('needs a key', () => {
    expect(() => createInquiryClient({ baseUrl: BASE, formKey: ' ' })).toThrow(/formKey/);
  });
});
