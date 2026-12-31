// Retention of the daily backups (chapter 23, "备份与可观测"; chapter 25 defaults): keep the
// latest 7 daily backups and, besides them, the Sunday backups of the 4 weeks before, at most
// 11 in all. Days and weekdays are UTC, like the time of the schedule. Only daily backups are removed; manual and pre-migration backups stay until an admin
// deletes them (docs/adr/0019).
import type { BackupKind } from './files.ts';

export interface RetentionPolicy {
  /** Latest daily backups to keep, one per day. */
  keepDaily: number;
  /** Sunday backups to keep besides the daily ones, one per week. */
  keepWeekly: number;
}

export interface RetainedFile {
  name: string;
  kind: BackupKind;
  takenAt: Date;
}

/** `2026-11-29`, in UTC. */
const utcDay = (at: Date): string => at.toISOString().slice(0, 10);

/** The Sunday that ends the week (Monday to Sunday, UTC) of a time. */
function weekEnd(at: Date): string {
  const daysLeft = (7 - at.getUTCDay()) % 7;
  return utcDay(new Date(at.getTime() + daysLeft * 24 * 60 * 60 * 1000));
}

/**
 * Names of the daily backups the rules no longer keep. Of several daily backups on one day
 * only the newest counts; the latest `keepDaily` days are kept, then those of the latest
 * `keepWeekly` Sundays before them. A past week without a backup of its Sunday keeps its last
 * one instead: the backup failed that day, or it is from before 1.4, when a Sunday was one in
 * the site's time zone (docs/adr/0084).
 */
export function dailyBackupsToRemove(
  files: readonly RetainedFile[],
  policy: RetentionPolicy,
): string[] {
  const daily = files
    .filter((f) => f.kind === 'daily')
    .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
  const keep = new Set<string>();
  const seenDays = new Set<string>();
  const allDays = new Set(daily.map((f) => utcDay(f.takenAt)));
  const newest = daily[0] && utcDay(daily[0].takenAt);
  const seenWeeks = new Set<string>();
  let days = 0;
  for (const file of daily) {
    const date = utcDay(file.takenAt);
    if (seenDays.has(date)) continue;
    seenDays.add(date);
    if (days < policy.keepDaily) {
      days += 1;
      keep.add(file.name);
      continue;
    }
    // Newest first, so the first one seen of a week is its last.
    const sunday = weekEnd(file.takenAt);
    const stands = date === sunday || (!allDays.has(sunday) && sunday <= newest!);
    if (stands && !seenWeeks.has(sunday) && seenWeeks.size < policy.keepWeekly) {
      seenWeeks.add(sunday);
      keep.add(file.name);
    }
  }
  return daily.filter((f) => !keep.has(f.name)).map((f) => f.name);
}
