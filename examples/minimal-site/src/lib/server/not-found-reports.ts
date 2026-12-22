// 404s go to the CMS's 404 log through the Event API (chapter 20, checklist step 6; docs/adr/0023).
// They are sent in batches, at most one request every `interval` with up to 100 events, well
// under the 120 requests a minute a token may make. Reports are best effort: when the CMS cannot
// take them they are dropped with a warning, and a token without the `events:write` scope stops
// reporting after one warning.
import { isCmsError, MAX_EVENTS_PER_REQUEST, type DeliveryEvent } from '@bluepax/cms-client';

export interface NotFoundReporterOptions {
  /** Milliseconds between two requests; 10 s by default. */
  interval?: number;
  /** Reports waiting at most; further ones are dropped until the queue drains. */
  maxQueued?: number;
  log?: Pick<Console, 'warn'>;
}

export interface NotFoundReporter {
  /** Queues one 404: the path with its query, the visitor's referrer and user agent. */
  report(event: { path: string; referrer?: string | null; userAgent?: string | null }): void;
  /** Sends what is queued now (tests, shutdown). */
  flush(): Promise<void>;
  readonly queued: number;
}

export function notFoundReporter(
  send: (events: DeliveryEvent[]) => Promise<unknown>,
  options: NotFoundReporterOptions = {},
): NotFoundReporter {
  const interval = options.interval ?? 10_000;
  const maxQueued = options.maxQueued ?? 1000;
  const log = options.log ?? console;
  const queue: DeliveryEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> | undefined;
  let disabled = false;
  let dropped = 0;

  function schedule(): void {
    if (timer || disabled || queue.length === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sendNext().then(schedule);
    }, interval);
    // A waiting batch does not keep the process alive.
    timer.unref?.();
  }

  /** Sends the next batch, one request at a time. */
  async function sendNext(): Promise<void> {
    while (sending) await sending;
    if (queue.length === 0 || disabled) return;
    sending = sendBatch();
    try {
      await sending;
    } finally {
      sending = undefined;
    }
  }

  async function sendBatch(): Promise<void> {
    const batch = queue.splice(0, MAX_EVENTS_PER_REQUEST);
    if (dropped > 0) {
      log.warn(`[404] ${dropped} reports dropped: more than ${maxQueued} were waiting`);
      dropped = 0;
    }
    try {
      await send(batch);
    } catch (cause) {
      if (isCmsError(cause) && (cause.kind === 'forbidden' || cause.kind === 'unauthorized')) {
        disabled = true;
        queue.length = 0;
        log.warn(
          `[404] reports stopped: the token cannot write events (${cause.code}); give it the events:write scope`,
        );
        return;
      }
      const reason = isCmsError(cause) ? cause.code : String(cause);
      log.warn(`[404] ${batch.length} reports dropped: ${reason}`);
    }
  }

  return {
    report({ path, referrer, userAgent }) {
      if (disabled) return;
      if (queue.length >= maxQueued) {
        dropped++;
        return;
      }
      queue.push({
        type: 'not_found',
        path: path.slice(0, 2000),
        referrer: referrer ? referrer.slice(0, 2000) : null,
        userAgent: userAgent ? userAgent.slice(0, 1000) : null,
      });
      schedule();
    },
    async flush() {
      clearTimeout(timer);
      timer = undefined;
      while (queue.length > 0 && !disabled) await sendNext();
    },
    get queued() {
      return queue.length;
    },
  };
}
