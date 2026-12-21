// What the outboxes of webhooks, mails and inquiry pushes share (docs/adr/0022, 0043, 0048): their
// rows are written in the transaction of a change, handed to a queue by the worker and kept for a
// while once finished.
import { schema, type Database, type Executor } from '@bluepax/db';
import { and, asc, eq, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm';

/** Rows handed over per round; more wait for the next one. */
const BATCH = 100;

const DAY = 24 * 60 * 60 * 1000;

/** Both tables have the columns used here under the same names and types. */
export type OutboxTable =
  | typeof schema.webhookDeliveries
  | typeof schema.notificationLog
  | typeof schema.inquiryWebhookDeliveries;
const columnsOf = (table: OutboxTable) => table as typeof schema.webhookDeliveries;

/**
 * Hands pending rows to their queue; returns how many. `send` uses the row ID as the job ID:
 * pg-boss inserts no second job with an ID it has, so two workers, or a hand-over cut short by
 * a restart, never send twice. Rows that `later` is true for wait until no other row is left.
 */
export async function relayOutbox(
  db: Database,
  table: OutboxTable,
  send: (id: string, later: boolean) => Promise<unknown>,
  later?: SQL<boolean>,
): Promise<number> {
  const t = columnsOf(table);
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: t.id, later: later ?? sql<boolean>`false` })
      .from(t)
      .where(and(eq(t.status, 'pending'), isNull(t.queuedAt)))
      .orderBy(...(later ? [asc(later)] : []), asc(t.createdAt))
      .limit(BATCH)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return 0;
    for (const row of rows) await send(row.id, row.later);
    await tx
      .update(t)
      .set({ queuedAt: sql`now()` })
      .where(
        inArray(
          t.id,
          rows.map((r) => r.id),
        ),
      );
    return rows.length;
  });
}

export interface OutboxCleanup {
  deleted: number;
  abandoned: number;
}

/**
 * The daily clean-up of an outbox: finished rows past their retention are deleted; a row still
 * pending long after it was handed over lost its job somehow and is failed as `abandoned`
 * rather than left hanging.
 */
export async function cleanupOutbox(
  db: Executor,
  table: OutboxTable,
  options: { retentionDays: number; abandonAfterHours: number },
  now = new Date(),
): Promise<OutboxCleanup> {
  const t = columnsOf(table);
  // Rows are locked in ID order before they are changed, like every other writer of these
  // tables does (deleting an address or an inquiry, switching an address off): two statements
  // that take the same rows in different orders can deadlock.
  const inOrder = (where: SQL | undefined) =>
    inArray(t.id, db.select({ id: t.id }).from(t).where(where).orderBy(asc(t.id)).for('update'));
  const abandoned = await db
    .update(t)
    .set({ status: 'failed', error: 'abandoned', failedAt: now })
    .where(
      inOrder(
        and(
          eq(t.status, 'pending'),
          lt(t.queuedAt, new Date(now.getTime() - (options.abandonAfterHours / 24) * DAY)),
        ),
      ),
    )
    .returning({ id: t.id });
  const deleted = await db
    .delete(t)
    .where(
      inOrder(
        and(
          ne(t.status, 'pending'),
          lt(t.createdAt, new Date(now.getTime() - options.retentionDays * DAY)),
        ),
      ),
    )
    .returning({ id: t.id });
  return { deleted: deleted.length, abandoned: abandoned.length };
}
