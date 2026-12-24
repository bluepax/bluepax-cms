// The monthly cost of citation monitoring (docs/spec/README.md chapter 14; docs/adr/0060): an
// estimate in millionths of a US dollar, kept per UTC month in `geo_spend`. Before a question
// is asked its ceiling is reserved; when the answer is in, the reservation goes and what the
// answer is estimated to have cost is added. A reservation is one conditional update, so
// questions asked side by side cannot pass the limit together. It is an estimate: the
// engines' invoices are what counts.
import { schema, type Executor } from '@bluepax/db';
import { eq, sql } from 'drizzle-orm';

const t = schema.geoSpend;

/** The UTC month of a moment, `YYYY-MM`. */
export const monthOf = (at: Date): string => at.toISOString().slice(0, 7);

export interface MonthSpend {
  month: string;
  spentMicros: number;
  reservedMicros: number;
}

export async function monthSpend(db: Executor, month: string): Promise<MonthSpend> {
  const [row] = await db.select().from(t).where(eq(t.month, month));
  return {
    month,
    spentMicros: row?.spentMicros ?? 0,
    reservedMicros: row?.reservedMicros ?? 0,
  };
}

/**
 * Sets `micros` aside for a question about to be asked. False when that would take the month
 * past `limitMicros`: the question must not be asked then.
 */
export async function reserve(
  db: Executor,
  month: string,
  micros: number,
  limitMicros: number,
): Promise<boolean> {
  await db.insert(t).values({ month }).onConflictDoNothing();
  const rows = await db
    .update(t)
    .set({ reservedMicros: sql`${t.reservedMicros} + ${micros}`, updatedAt: sql`now()` })
    .where(
      sql`${t.month} = ${month} and ${t.spentMicros} + ${t.reservedMicros} + ${micros} <= ${limitMicros}`,
    )
    .returning({ month: t.month });
  return rows.length > 0;
}

/** Gives a reservation back and adds what the question actually cost (0 when it cost nothing). */
export async function settle(
  db: Executor,
  month: string,
  reservedMicros: number,
  costMicros: number,
): Promise<void> {
  await db
    .update(t)
    .set({
      reservedMicros: sql`greatest(${t.reservedMicros} - ${reservedMicros}, 0)`,
      spentMicros: sql`${t.spentMicros} + ${Math.max(0, Math.round(costMicros))}`,
      updatedAt: sql`now()`,
    })
    .where(eq(t.month, month));
}

/**
 * Drops every reservation: called when a run starts. Only one run works at a time, so what is
 * still reserved then was left by a run that broke off.
 */
export async function dropReservations(db: Executor): Promise<void> {
  await db
    .update(t)
    .set({ reservedMicros: 0, updatedAt: sql`now()` })
    .where(sql`${t.reservedMicros} > 0`);
}

/** Whether a question with this ceiling still fits under the limit this month. */
export async function fits(
  db: Executor,
  month: string,
  micros: number,
  limitMicros: number,
): Promise<boolean> {
  const spend = await monthSpend(db, month);
  return spend.spentMicros + spend.reservedMicros + micros <= limitMicros;
}
