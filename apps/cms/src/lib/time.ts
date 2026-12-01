// Wall-clock times in a given time zone (the site's, chapter 2 "前台显示时区"), for inputs such
// as the time of a scheduled publication (docs/adr/0021). Used on the server and in the browser;
// only Intl, no time zone data of our own.

/** `YYYY-MM-DDTHH:MM`, the value of an `<input type="datetime-local">` without seconds. */
const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

const DAY_MS = 24 * 60 * 60 * 1000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The wall clock of `ms` in the zone, as milliseconds of the same reading in UTC. */
function wallClock(ms: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

/** Offset of the zone from UTC at an instant, in milliseconds (east positive). */
function offsetAt(ms: number, timeZone: string): number {
  return wallClock(ms, timeZone) - Math.floor(ms / 1000) * 1000;
}

/** Whether the string names a time zone this runtime knows, e.g. `Asia/Shanghai`. */
export function isTimeZone(value: string): boolean {
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The value for a `datetime-local` input showing `value` in the zone, e.g.
 * `2026-12-02T10:00`; empty for no value.
 */
export function zonedInputValue(value: Date | string | null | undefined, timeZone: string): string {
  if (!value) return '';
  const wall = new Date(wallClock(new Date(value).getTime(), timeZone));
  return wall.toISOString().slice(0, 16);
}

/**
 * The instant at which the zone's clocks show `value` (`YYYY-MM-DDTHH:MM`), or null when the
 * value is no such time. A time skipped by a daylight saving change is read with the offset from
 * before the change (02:30 on the spring-forward night in New York is 03:30 daylight time); a
 * time that occurs twice is the first one. PostgreSQL's `timestamp AT TIME ZONE` does the same.
 */
export function parseZonedInput(value: string, timeZone: string): Date | null {
  const match = LOCAL_INPUT.exec(value.trim());
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(wall);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  ) {
    return null;
  }
  if (!isTimeZone(timeZone)) return null;
  // The offsets a day before and a day after cover any change around this time.
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const candidates = [wall - before, wall - after].filter((ms) => wallClock(ms, timeZone) === wall);
  if (candidates.length > 0) return new Date(Math.min(...candidates));
  // Skipped by a change: keep the offset from before it.
  return new Date(wall - before);
}
