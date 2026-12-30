// The monthly cost of citation monitoring (docs/spec/README.md chapter 14; docs/adr/0060): an
// estimate in millionths of a US dollar, kept per UTC month in `geo_spend`. Before a question
// is asked its ceiling is reserved; when the answer is in, the reservation goes and what the
// answer is estimated to have cost is added. A reservation nobody gave back (the run broke
// off) is counted as spent before the next run starts. It is an estimate: the engines'
// invoices are what counts. The bookkeeping itself is the shared ledger (spend-ledger.ts),
// which AI writing and translation use as well (docs/adr/0074).
import { schema, type Executor } from '@bluepax/db';
import { sql } from 'drizzle-orm';
import { spendLedger } from '../../spend-ledger.ts';

export { monthOf, type MonthSpend } from '../../spend-ledger.ts';

const ledger = spendLedger(schema.geoSpend);

export const monthSpend = ledger.monthSpend;

/**
 * Sets `micros` aside for a question about to be asked. False when that would take the month
 * past `limitMicros`: the question must not be asked then. With `runId` the reservation is
 * only given while that run is the one at work, in the same statement: a run that was closed
 * as interrupted and comes back to life cannot set anything aside, so it cannot spend.
 */
export function reserve(
  db: Executor,
  month: string,
  micros: number,
  limitMicros: number,
  runId?: string,
): Promise<boolean> {
  const atWork = runId
    ? sql` and exists (select 1 from ${schema.geoRuns} where ${schema.geoRuns.id} = ${runId} and ${schema.geoRuns.status} = 'running')`
    : undefined;
  return ledger.reserve(db, month, micros, limitMicros, atWork);
}

/**
 * Gives a reservation back and adds what the question actually cost (0 when it cost nothing).
 * Should the reservation be gone already — `closeReservations` counted it as spent after the
 * run seemed to have broken off — the cost takes the place of that amount instead of being
 * added to it.
 */
export const settle = ledger.settle;

/**
 * Closes every reservation by counting it as spent: called before a run may start. Only one
 * run works at a time, so what is still reserved then was left by a run that broke off in
 * the middle of a question — the engine may have answered and billed it, so the whole amount
 * counts (docs/adr/0062). Reservations never pass the limit, so neither does this.
 */
export const closeReservations = ledger.closeReservations;

/** Whether a question with this ceiling still fits under the limit this month. */
export const fits = ledger.fits;
