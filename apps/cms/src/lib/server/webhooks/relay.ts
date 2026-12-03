// Hands written webhook deliveries to the `webhook` queue (docs/adr/0022). Modules only write the
// row, in the transaction of their change; the worker picks up pending rows that were not handed
// over yet and sends one job per row, its ID the delivery ID. pg-boss inserts no second job with
// an ID it has, so two workers, or a hand-over cut short by a restart, never deliver twice.
import { schema, type Database } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

/** How often the worker looks for new deliveries (pg-boss polls its queues as often). */
export const RELAY_INTERVAL_MS = 2_000;

/** Rows handed over per round; more wait for the next one. */
const BATCH = 100;

/** Hands pending deliveries to the queue; returns how many. */
export async function relayDeliveries(db: Database, jobs: Pick<Jobs, 'send'>): Promise<number> {
  const d = schema.webhookDeliveries;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: d.id })
      .from(d)
      .where(and(eq(d.status, 'pending'), isNull(d.queuedAt)))
      .orderBy(asc(d.createdAt))
      .limit(BATCH)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return 0;
    for (const row of rows) {
      await jobs.send('webhook', { deliveryId: row.id }, { id: row.id });
    }
    await tx
      .update(d)
      .set({ queuedAt: sql`now()` })
      .where(
        inArray(
          d.id,
          rows.map((r) => r.id),
        ),
      );
    return rows.length;
  });
}
