// The daily clean-up of webhook deliveries (docs/spec/README.md chapter 13: kept 30 days;
// docs/adr/0022), run by the `cleanup` queue. A delivery still pending a day after it was handed
// to the queue lost its job somehow: it is failed as `abandoned` rather than left hanging.
import { schema, type Executor } from '@bluepax/db';
import { and, eq, lt, ne } from 'drizzle-orm';

/** Days a finished delivery is kept. */
export const DELIVERY_RETENTION_DAYS = 30;
/** Hours after the hand-over a delivery may stay pending (its retries take about 2–4 hours). */
export const ABANDON_AFTER_HOURS = 24;

const DAY = 24 * 60 * 60 * 1000;

export interface DeliveryCleanup {
  deleted: number;
  abandoned: number;
}

export async function cleanupWebhookDeliveries(
  db: Executor,
  now = new Date(),
): Promise<DeliveryCleanup> {
  const d = schema.webhookDeliveries;
  const abandoned = await db
    .update(d)
    .set({ status: 'failed', error: 'abandoned', failedAt: now })
    .where(
      and(
        eq(d.status, 'pending'),
        lt(d.queuedAt, new Date(now.getTime() - (ABANDON_AFTER_HOURS / 24) * DAY)),
      ),
    )
    .returning({ id: d.id });
  const deleted = await db
    .delete(d)
    .where(
      and(
        ne(d.status, 'pending'),
        lt(d.createdAt, new Date(now.getTime() - DELIVERY_RETENTION_DAYS * DAY)),
      ),
    )
    .returning({ id: d.id });
  return { deleted: deleted.length, abandoned: abandoned.length };
}
