// A monthly cost ledger: an estimate in millionths of a US dollar, kept per UTC month in a
// table shaped like `geo_spend`. Citation monitoring keeps one (modules/insights/geo-spend.ts;
// docs/adr/0060), AI writing and translation another (modules/ai/calls.ts; docs/adr/0074).
// Before a call its ceiling is reserved; when the answer is in, the reservation goes and what
// the answer is estimated to have cost is added. A reservation is one conditional update, so
// calls made side by side cannot pass the limit together.
import { schema, type Executor } from '@bluepax/db';
import { eq, sql, type SQL } from 'drizzle-orm';

export type SpendTable = typeof schema.geoSpend | typeof schema.aiSpend;

/** The UTC month of a moment, `YYYY-MM`. */
export const monthOf = (at: Date): string => at.toISOString().slice(0, 7);

export interface MonthSpend {
  month: string;
  spentMicros: number;
  reservedMicros: number;
}

export interface SpendLedger {
  monthSpend(db: Executor, month: string): Promise<MonthSpend>;
  /**
   * Sets `micros` aside for a call about to be made. False when that would take the month
   * past `limitMicros`: the call must not be made then. `limitMicros` null: there is no
   * limit, the amount is only noted. `onlyIf` is one more condition (starting with ` and `)
   * that has to hold in the same statement.
   */
  reserve(
    db: Executor,
    month: string,
    micros: number,
    limitMicros: number | null,
    onlyIf?: SQL,
  ): Promise<boolean>;
  /**
   * Gives a reservation back and adds what the call actually cost (0 when it cost nothing).
   * Should the reservation be gone already — `closeReservations` counted it as spent — the
   * cost takes the place of that amount instead of being added to it.
   */
  settle(db: Executor, month: string, reservedMicros: number, costMicros: number): Promise<void>;
  /** Closes every reservation by counting it as spent. */
  closeReservations(db: Executor): Promise<void>;
  /** Whether a call with this ceiling still fits under the limit this month. */
  fits(db: Executor, month: string, micros: number, limitMicros: number): Promise<boolean>;
}

export function spendLedger(t: SpendTable): SpendLedger {
  const monthSpend = async (db: Executor, month: string): Promise<MonthSpend> => {
    const [row] = await db.select().from(t).where(eq(t.month, month));
    return {
      month,
      spentMicros: row?.spentMicros ?? 0,
      reservedMicros: row?.reservedMicros ?? 0,
    };
  };
  return {
    monthSpend,
    async reserve(db, month, micros, limitMicros, onlyIf) {
      await db.insert(t).values({ month }).onConflictDoNothing();
      const under =
        limitMicros === null
          ? sql``
          : sql` and ${t.spentMicros} + ${t.reservedMicros} + ${micros} <= ${limitMicros}`;
      const rows = await db
        .update(t)
        .set({ reservedMicros: sql`${t.reservedMicros} + ${micros}`, updatedAt: sql`now()` })
        .where(sql`${t.month} = ${month}${under}${onlyIf ?? sql``}`)
        .returning({ month: t.month });
      return rows.length > 0;
    },
    async settle(db, month, reservedMicros, costMicros) {
      const cost = Math.max(0, Math.round(costMicros));
      await db
        .update(t)
        .set({
          reservedMicros: sql`greatest(${t.reservedMicros} - ${reservedMicros}, 0)`,
          spentMicros: sql`greatest(${t.spentMicros} + ${cost} - greatest(${reservedMicros} - ${t.reservedMicros}, 0), 0)`,
          updatedAt: sql`now()`,
        })
        .where(eq(t.month, month));
    },
    async closeReservations(db) {
      await db
        .update(t)
        .set({
          spentMicros: sql`${t.spentMicros} + ${t.reservedMicros}`,
          reservedMicros: 0,
          updatedAt: sql`now()`,
        })
        .where(sql`${t.reservedMicros} > 0`);
    },
    async fits(db, month, micros, limitMicros) {
      const spend = await monthSpend(db, month);
      return spend.spentMicros + spend.reservedMicros + micros <= limitMicros;
    },
  };
}
