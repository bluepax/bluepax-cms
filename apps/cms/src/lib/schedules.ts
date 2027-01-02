// Client-side helpers for scheduled publications (docs/adr/0021): times in the account's
// time zone, badges and the reason a publication did not run.
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';

/** A language's scheduled publication as editors and lists receive it. */
export interface ScheduleView {
  publishAt: Date | string;
  status: 'scheduled' | 'failed';
  overdue: boolean;
}

/** The schedule as the editor receives it (ScheduleInfo on the server). */
export interface ScheduleDetails extends ScheduleView {
  scheduledBy: string | null;
  error: string | null;
  errorDetails: Record<string, unknown> | null;
}

/** A scheduled time in a time zone (the account's), to the minute. */
export function scheduleTime(value: Date | string, timeZone: string): string {
  return new Date(value).toLocaleString(getLocale() === 'zh' ? 'zh-CN' : 'en', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

export function scheduleBadge(schedule: ScheduleView, timeZone: string): string {
  return schedule.status === 'failed'
    ? m.schedule_failed_badge()
    : m.schedule_badge({ time: scheduleTime(schedule.publishAt, timeZone) });
}

/** How a schedule looks: waiting, or in trouble (failed, or overdue). */
export function scheduleClass(schedule: ScheduleView): string {
  return schedule.status === 'failed' || schedule.overdue
    ? 'status tone-danger'
    : 'status tone-info';
}

/**
 * Why a scheduled publication did not run: an error of the module (shown as when publishing by
 * hand) or one of the schedule's own.
 */
export function scheduleErrorText(
  schedule: Pick<ScheduleDetails, 'error' | 'errorDetails'>,
  moduleText: (code: string, details: Record<string, unknown>) => string,
): string {
  const details = schedule.errorDetails ?? {};
  if (schedule.error === 'not_allowed') return m.schedule_error_not_allowed();
  if (schedule.error === 'module_off') return m.schedule_error_module_off();
  if (schedule.error === 'error') {
    return m.schedule_error_error({ message: String(details.message ?? '') });
  }
  return moduleText(schedule.error ?? 'error', details);
}

/** The next full hour after `now` (ISO 8601), a sensible first suggestion for the input. */
export function nextFullHour(now: string): Date {
  const date = new Date(Date.parse(now) + 60 * 60 * 1000);
  date.setUTCMinutes(0, 0, 0);
  return date;
}
