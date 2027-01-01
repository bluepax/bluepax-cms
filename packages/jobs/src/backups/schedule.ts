// When the daily backup runs (chapter 25: every day at 03:00 UTC). The schedule is a pg-boss
// schedule row; any role may write it, only worker processes act on it.
import type { Jobs } from '../jobs.ts';

/** Key of the daily backup's schedule (and singleton key of its jobs). */
export const DAILY_BACKUP = 'daily';

/** Nobody is there when it runs, so its time is nobody's local time (docs/adr/0084). */
export const BACKUP_TIME_ZONE = 'UTC';

/** `03:00` → `0 3 * * *`. */
export function dailyCron(time: string): string {
  const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(time);
  if (!match) throw new Error(`"${time}" is not a time of day (HH:MM)`);
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}

/**
 * Creates or updates the daily backup's schedule; `time` is `HH:MM`, UTC. A backup that came due
 * while no worker was running is taken once when one runs again (`missed: 'once'`).
 */
export async function scheduleDailyBackup(jobs: Jobs, time: string): Promise<void> {
  const cron = dailyCron(time);
  const current = await jobs.getSchedule('backup', DAILY_BACKUP);
  if (current?.cron === cron && current.tz === BACKUP_TIME_ZONE) return;
  await jobs.schedule(
    'backup',
    cron,
    { kind: 'daily' },
    { key: DAILY_BACKUP, tz: BACKUP_TIME_ZONE, singletonKey: DAILY_BACKUP, missed: 'once' },
  );
}

/** When the daily backup runs next after `from`. */
export function nextDailyBackup(jobs: Jobs, time: string, from: Date): Date | null {
  return jobs.previewSchedule(dailyCron(time), BACKUP_TIME_ZONE, from)[0] ?? null;
}
