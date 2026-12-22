// The daily clean-up of webhook deliveries (docs/spec/README.md chapter 25: kept 30 days;
// docs/adr/0022), run by the `cleanup` queue. A delivery still pending a day after it was handed
// to the queue lost its job somehow: it is failed as `abandoned` rather than left hanging.
import { schema, type Executor } from '@bluepax/db';
import { cleanupOutbox, type OutboxCleanup } from '../outbox.ts';

/** Days a finished delivery is kept. */
export const DELIVERY_RETENTION_DAYS = 30;
/** Hours after the hand-over a delivery may stay pending (its retries take about 2–4 hours). */
export const ABANDON_AFTER_HOURS = 24;

export const cleanupWebhookDeliveries = (db: Executor, now = new Date()): Promise<OutboxCleanup> =>
  cleanupOutbox(
    db,
    schema.webhookDeliveries,
    { retentionDays: DELIVERY_RETENTION_DAYS, abandonAfterHours: ABANDON_AFTER_HOURS },
    now,
  );
