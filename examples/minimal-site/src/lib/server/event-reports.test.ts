import { CmsError, type DeliveryEvent } from '@bluepax/cms-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notFoundReporter } from './not-found-reports.ts';

const quiet = () => ({ warn: vi.fn() });

describe('notFoundReporter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends the 404s of an interval in one request, 100 at most', async () => {
    const sent: DeliveryEvent[][] = [];
    const reporter = notFoundReporter(async (events) => sent.push(events), { interval: 1000 });
    reporter.report({ path: '/missing?x=1', referrer: 'https://a.example.test/', userAgent: 'UA' });
    reporter.report({ path: '/other' });
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([
      [
        {
          type: 'not_found',
          path: '/missing?x=1',
          referrer: 'https://a.example.test/',
          userAgent: 'UA',
        },
        { type: 'not_found', path: '/other', referrer: null, userAgent: null },
      ],
    ]);

    for (let i = 0; i < 150; i++) reporter.report({ path: `/p${i}` });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent.map((batch) => batch.length)).toEqual([2, 100]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent.map((batch) => batch.length)).toEqual([2, 100, 50]);
    expect(reporter.queued).toBe(0);
  });

  it('cuts long values to what the Event API takes', async () => {
    const sent: DeliveryEvent[][] = [];
    const reporter = notFoundReporter(async (events) => sent.push(events));
    reporter.report({ path: `/${'a'.repeat(3000)}`, userAgent: 'u'.repeat(1500) });
    await reporter.flush();
    expect(sent[0]![0]!.path).toHaveLength(2000);
    expect(sent[0]![0]!.userAgent).toHaveLength(1000);
  });

  it('drops reports past the queue limit and says so', async () => {
    const log = quiet();
    const sent: DeliveryEvent[][] = [];
    const reporter = notFoundReporter(async (events) => sent.push(events), { maxQueued: 2, log });
    for (const path of ['/a', '/b', '/c', '/d']) reporter.report({ path });
    await reporter.flush();
    expect(sent).toEqual([[expect.objectContaining({ path: '/a' }), expect.anything()]]);
    expect(log.warn).toHaveBeenCalledWith('[404] 2 reports dropped: more than 2 were waiting');
  });

  it('drops a batch the CMS cannot take and goes on', async () => {
    const log = quiet();
    let calls = 0;
    const reporter = notFoundReporter(
      async () => {
        if (calls++ === 0) throw new Error('connect ECONNREFUSED');
      },
      { log },
    );
    reporter.report({ path: '/a' });
    await reporter.flush();
    expect(log.warn).toHaveBeenCalledWith('[404] 1 reports dropped: Error: connect ECONNREFUSED');
    reporter.report({ path: '/b' });
    await reporter.flush();
    expect(calls).toBe(2);
  });

  it('stops after one warning when the token may not write events', async () => {
    const log = quiet();
    const send = vi.fn(async () => {
      throw new CmsError({
        kind: 'forbidden',
        status: 403,
        code: 'insufficient_scope',
        message: 'The token lacks the events:write scope',
        url: 'http://cms.example.test/api/delivery/v1/events',
      });
    });
    const reporter = notFoundReporter(send, { log });
    reporter.report({ path: '/a' });
    reporter.report({ path: '/b' });
    await reporter.flush();
    reporter.report({ path: '/c' });
    await reporter.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toContain('events:write');
    expect(reporter.queued).toBe(0);
  });
});
