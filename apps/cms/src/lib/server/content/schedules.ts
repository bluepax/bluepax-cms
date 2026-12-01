// Scheduled publications (docs/spec/README.md chapter 3, "定时发布"; docs/adr/0021). A row in
// `publish_schedules` per item and language says when it is published and which pg-boss job on
// the `publish` queue does it. The job only carries the row's ID: when it runs, the module's own
// publish function (publishPage / publishPost, the one publish path of docs/adr/0020) claims the
// row inside its transaction. A row that is gone or names another job means the job is stale
// (rescheduled, cancelled, published by hand…), and it does nothing.
import { randomUUID } from 'node:crypto';
import { schema, type Executor, type ScheduleStatus } from '@bluepax/db';
import { and, eq, inArray } from 'drizzle-orm';
import type { CopyType } from './working-copies.ts';

/** A publication can be scheduled one minute ahead at the earliest (docs/adr/0021). */
export const SCHEDULE_MIN_LEAD_MS = 60_000;

/** A schedule still waiting this long after its time is shown as overdue (no worker running?). */
export const SCHEDULE_OVERDUE_MS = 2 * 60_000;

/** What scheduling needs of the job queue; `Jobs` of @bluepax/jobs provides it. */
export interface PublishQueue {
  send(
    name: 'publish',
    data: { scheduleId: string },
    options: { id: string; startAfter: Date },
  ): Promise<string | null>;
  cancel(name: 'publish', ids: string | string[]): Promise<void>;
}

/** Identifies a run of a scheduled publication: the schedule and the job that runs it. */
export interface ScheduleClaim {
  id: string;
  jobId: string;
}

/** The job is not the schedule's current one, or the schedule is gone: nothing to do. */
export class StaleSchedule extends Error {
  override name = 'StaleSchedule';
  constructor() {
    super('the scheduled publication was changed or cancelled');
  }
}

/** A language's scheduled publication, as the editor and the lists show it. */
export interface ScheduleInfo {
  id: string;
  publishAt: Date;
  status: ScheduleStatus;
  /** Display name of the account it runs as; null when deleted. */
  scheduledBy: string | null;
  /** Posts: the other published languages the shared changes were confirmed for. */
  confirmShared: string[];
  /** Why the publication was refused, when `status` is `failed`. */
  error: string | null;
  errorDetails: Record<string, unknown> | null;
  failedAt: Date | null;
  /** Still waiting well after its time: is a worker running? */
  overdue: boolean;
}

const s = schema.publishSchedules;

type ScheduleRow = typeof s.$inferSelect;

/** Whether `at` is late enough to be scheduled at `now`. */
export function schedulable(at: Date, now = new Date()): boolean {
  return at.getTime() >= now.getTime() + SCHEDULE_MIN_LEAD_MS;
}

/** The schedule row of an item's language, locked for the rest of the transaction with `lock`. */
export async function findSchedule(
  db: Executor,
  type: CopyType,
  id: string,
  locale: string,
  lock = false,
): Promise<ScheduleRow | undefined> {
  const query = db
    .select()
    .from(s)
    .where(and(eq(s.entityType, type), eq(s.entityId, id), eq(s.locale, locale)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/** The schedule row with this ID, e.g. for the job that runs it. */
export async function findScheduleById(
  db: Executor,
  scheduleId: string,
): Promise<ScheduleRow | undefined> {
  const [row] = await db.select().from(s).where(eq(s.id, scheduleId));
  return row;
}

/** A language's scheduled publication for the editor; null without one. */
export async function scheduleInfo(
  db: Executor,
  type: CopyType,
  id: string,
  locale: string,
  now = new Date(),
): Promise<ScheduleInfo | null> {
  const [row] = await db
    .select({ schedule: s, name: schema.users.displayName })
    .from(s)
    .leftJoin(schema.users, eq(schema.users.id, s.scheduledBy))
    .where(and(eq(s.entityType, type), eq(s.entityId, id), eq(s.locale, locale)));
  if (!row) return null;
  const { schedule } = row;
  return {
    id: schedule.id,
    publishAt: schedule.publishAt,
    status: schedule.status,
    scheduledBy: row.name,
    confirmShared: schedule.confirmShared,
    error: schedule.error,
    errorDetails: schedule.errorDetails ?? null,
    failedAt: schedule.failedAt,
    overdue: isOverdue(schedule, now),
  };
}

function isOverdue(row: Pick<ScheduleRow, 'status' | 'publishAt'>, now: Date): boolean {
  return (
    row.status === 'scheduled' && now.getTime() - row.publishAt.getTime() > SCHEDULE_OVERDUE_MS
  );
}

/** A language's schedule in a list: its time and state. */
export interface ScheduleMark {
  publishAt: Date;
  status: ScheduleStatus;
  overdue: boolean;
}

/** Schedules of the items, by item and language, e.g. for a list. */
export async function scheduleMarks(
  db: Executor,
  type: CopyType,
  ids: readonly string[],
  now = new Date(),
): Promise<Map<string, Map<string, ScheduleMark>>> {
  const map = new Map<string, Map<string, ScheduleMark>>();
  if (ids.length === 0) return map;
  const rows = await db
    .select({ id: s.entityId, locale: s.locale, publishAt: s.publishAt, status: s.status })
    .from(s)
    .where(and(eq(s.entityType, type), inArray(s.entityId, [...ids])));
  for (const row of rows) {
    const languages = map.get(row.id) ?? new Map<string, ScheduleMark>();
    languages.set(row.locale, {
      publishAt: row.publishAt,
      status: row.status,
      overdue: isOverdue(row, now),
    });
    map.set(row.id, languages);
  }
  return map;
}

/**
 * Schedules (or reschedules) a language's publication: sends a new job for `at` and points the
 * row at it, before the transaction commits — a failed send rolls the scheduling back, and a job
 * whose transaction failed finds no row pointing at it. The caller has locked the language and
 * checked that there is something to publish. Returns the row's previous state; its job is
 * stale now and may be cancelled once the transaction committed.
 */
export async function writeSchedule(
  tx: Executor,
  queue: PublishQueue,
  part: { type: CopyType; id: string; locale: string },
  at: Date,
  actor: { id: string },
  options: { confirmShared?: readonly string[] } = {},
): Promise<{ scheduleId: string; previous: ScheduleRow | undefined }> {
  const previous = await findSchedule(tx, part.type, part.id, part.locale, true);
  const scheduleId = previous?.id ?? randomUUID();
  const jobId = randomUUID();
  await queue.send('publish', { scheduleId }, { id: jobId, startAfter: at });
  const values = {
    publishAt: at,
    status: 'scheduled' as const,
    jobId,
    confirmShared: [...(options.confirmShared ?? [])],
    scheduledBy: actor.id,
    error: null,
    errorDetails: null,
    failedAt: null,
  };
  if (previous) {
    await tx
      .update(s)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(s.id, previous.id));
  } else {
    await tx.insert(s).values({
      id: scheduleId,
      entityType: part.type,
      entityId: part.id,
      locale: part.locale,
      ...values,
    });
  }
  return { scheduleId, previous };
}

/** Removes a language's schedule (cancelled, or made pointless); returns what was removed. */
export async function removeSchedule(
  tx: Executor,
  type: CopyType,
  id: string,
  locale: string,
): Promise<ScheduleRow | undefined> {
  const [row] = await tx
    .delete(s)
    .where(and(eq(s.entityType, type), eq(s.entityId, id), eq(s.locale, locale)))
    .returning();
  return row;
}

/** Removes the schedules of an item: one language, or all (with the item). */
export async function removeSchedules(
  tx: Executor,
  type: CopyType,
  id: string,
  locale?: string,
): Promise<void> {
  await tx
    .delete(s)
    .where(
      and(
        eq(s.entityType, type),
        eq(s.entityId, id),
        locale === undefined ? undefined : eq(s.locale, locale),
      ),
    );
}

/**
 * Takes the schedule a running job publishes: it must still name this language and this job
 * and be waiting. The row is removed with the publication, in the same transaction; otherwise
 * the job is stale and nothing is published.
 */
export async function claimSchedule(
  tx: Executor,
  part: { type: CopyType; id: string; locale: string },
  claim: ScheduleClaim,
): Promise<ScheduleRow> {
  const [row] = await tx.select().from(s).where(eq(s.id, claim.id)).for('update');
  if (
    !row ||
    row.jobId !== claim.jobId ||
    row.status !== 'scheduled' ||
    row.entityType !== part.type ||
    row.entityId !== part.id ||
    row.locale !== part.locale
  ) {
    throw new StaleSchedule();
  }
  await tx.delete(s).where(eq(s.id, row.id));
  return row;
}

/**
 * Marks a schedule as failed with the reason, if the job is still its current one; returns the
 * row as it was, or undefined when the job is stale.
 */
export async function failSchedule(
  tx: Executor,
  claim: ScheduleClaim,
  error: { code: string; details?: Record<string, unknown> | undefined },
): Promise<ScheduleRow | undefined> {
  const [row] = await tx.select().from(s).where(eq(s.id, claim.id)).for('update');
  if (!row || row.jobId !== claim.jobId || row.status !== 'scheduled') return undefined;
  await tx
    .update(s)
    .set({
      status: 'failed',
      error: error.code,
      errorDetails: error.details ?? {},
      failedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(s.id, row.id));
  return row;
}

/**
 * Cancels jobs made stale by a reschedule or a cancellation, after the change committed. Only
 * tidiness: a stale job that runs anyway finds that the schedule no longer names it.
 */
export async function cancelStaleJobs(
  queue: PublishQueue,
  jobIds: readonly (string | undefined)[],
  log?: (message: string, fields: Record<string, unknown>) => void,
): Promise<void> {
  const ids = jobIds.filter((id): id is string => Boolean(id));
  if (ids.length === 0) return;
  try {
    await queue.cancel('publish', ids);
  } catch (error) {
    log?.('could not cancel stale publish jobs', {
      jobs: ids,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
