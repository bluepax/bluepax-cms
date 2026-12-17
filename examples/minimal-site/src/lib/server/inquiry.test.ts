// What a visitor is told when an inquiry could not be handed over (docs/adr/0046).
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CmsError, createInquiryClient, inquiryMayHaveArrived } from '@bluepax/cms-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env/private', () => ({ BLUEPAX_CMS_URL: '', BLUEPAX_FORM_KEY: '' }));
const { submitProblem } = await import('./inquiry.ts');

const failure = (kind: CmsError['kind'], status: number, cause?: unknown) =>
  new CmsError(
    { kind, status, code: 'x', message: 'x', url: 'https://cms.example.test' },
    { cause },
  );

describe('submitProblem', () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  afterEach(() => logged.mockClear());

  it('says "not sent" only when that is certain', () => {
    const refused = Object.assign(new Error(), { code: 'ECONNREFUSED' });
    for (const cause of [
      failure('network', 0, new TypeError('fetch failed', { cause: refused })),
      failure('unauthorized', 401),
      failure('not_found', 404),
    ]) {
      expect(submitProblem(cause)).toEqual({ status: 503, problem: 'unavailable' });
    }
    expect(logged.mock.calls.flat().join()).toContain('inquiry not sent');
  });

  it('asks to send it once more when nobody knows', () => {
    const reset = Object.assign(new Error(), { code: 'ECONNRESET' });
    for (const cause of [
      failure('timeout', 0),
      failure('network', 0, new TypeError('fetch failed', { cause: reset })),
      failure('server', 500),
      failure('server', 502),
      failure('invalid_response', 201),
    ]) {
      expect(submitProblem(cause)).toEqual({ status: 504, problem: 'unsure' });
    }
    expect(logged.mock.calls.flat().join()).not.toContain('not sent');
  });

  it('keeps the limit apart, and passes on what is no answer of the CMS', () => {
    expect(submitProblem(failure('rate_limited', 429))).toEqual({
      status: 429,
      problem: 'rate_limited',
    });
    expect(() => submitProblem(new RangeError('a bug'))).toThrow('a bug');
  });
});

describe('a real connection', () => {
  /** What becomes of an inquiry sent to a server that does this with it. */
  async function sendTo(answer: Parameters<typeof createServer>[1], listening = true) {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const stop = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      });
    if (!listening) await stop();
    const client = createInquiryClient({
      baseUrl: `http://127.0.0.1:${port}`,
      formKey: 'bpxf_test',
      timeout: 300,
    });
    try {
      return await client
        .submit({ formVersion: 'v', locale: 'en', values: {} }, { ip: '203.0.113.5' })
        .then(
          () => expect.unreachable('it was received'),
          (error: unknown) => error as CmsError,
        );
    } finally {
      if (listening) await stop();
    }
  }

  it('that was never made, broke or stayed silent', async () => {
    const closed = await sendTo(() => undefined, false);
    expect([closed.kind, inquiryMayHaveArrived(closed)]).toEqual(['network', false]);
    const broken = await sendTo((request) => request.socket.destroy());
    expect([broken.kind, inquiryMayHaveArrived(broken)]).toEqual(['network', true]);
    const silent = await sendTo(() => undefined);
    expect([silent.kind, inquiryMayHaveArrived(silent)]).toEqual(['timeout', true]);
  });
});
