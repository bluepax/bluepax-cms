import { describe, expect, it } from 'vitest';
import { isTimeZone, parseZonedInput, zonedInputValue } from './time.ts';

describe('zoned wall-clock times', () => {
  it('reads an input in the site time zone and stores UTC', () => {
    expect(parseZonedInput('2026-12-02T10:00', 'Asia/Shanghai')?.toISOString()).toBe(
      '2026-12-02T02:00:00.000Z',
    );
    expect(parseZonedInput('2026-12-02T10:00', 'UTC')?.toISOString()).toBe(
      '2026-12-02T10:00:00.000Z',
    );
    expect(parseZonedInput('2026-07-01T09:30', 'America/New_York')?.toISOString()).toBe(
      '2026-07-01T13:30:00.000Z',
    );
    expect(parseZonedInput('2026-01-15T09:30', 'America/New_York')?.toISOString()).toBe(
      '2026-01-15T14:30:00.000Z',
    );
    // Half-hour and 45-minute offsets.
    expect(parseZonedInput('2026-12-02T10:00', 'Asia/Kathmandu')?.toISOString()).toBe(
      '2026-12-02T04:15:00.000Z',
    );
  });

  it('handles daylight saving changes like PostgreSQL', () => {
    // 2026-03-08 02:30 does not exist in New York: read with standard time (= 03:30 EDT).
    expect(parseZonedInput('2026-03-08T02:30', 'America/New_York')?.toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
    // 2026-11-01 01:30 happens twice: the first one (EDT).
    expect(parseZonedInput('2026-11-01T01:30', 'America/New_York')?.toISOString()).toBe(
      '2026-11-01T05:30:00.000Z',
    );
    expect(parseZonedInput('2026-03-29T02:30', 'Europe/Berlin')?.toISOString()).toBe(
      '2026-03-29T01:30:00.000Z',
    );
  });

  it('refuses what is not a time', () => {
    for (const value of [
      '',
      '2026-12-02',
      '2026-12-02 10:00',
      '2026-02-30T10:00',
      '2026-12-02T24:00',
      '2026-12-02T10:60',
    ]) {
      expect(parseZonedInput(value, 'UTC'), value).toBeNull();
    }
    expect(parseZonedInput('2026-12-02T10:00', 'Mars/Base')).toBeNull();
    expect(isTimeZone('Asia/Shanghai')).toBe(true);
    expect(isTimeZone('Mars/Base')).toBe(false);
  });

  it('shows an instant as the input value in the zone', () => {
    expect(zonedInputValue('2026-12-02T02:00:00.000Z', 'Asia/Shanghai')).toBe('2026-12-02T10:00');
    expect(zonedInputValue(new Date('2026-11-01T05:30:00Z'), 'America/New_York')).toBe(
      '2026-11-01T01:30',
    );
    expect(zonedInputValue(null, 'UTC')).toBe('');
    // Round trip.
    const at = parseZonedInput('2026-06-15T23:45', 'Australia/Sydney')!;
    expect(zonedInputValue(at, 'Australia/Sydney')).toBe('2026-06-15T23:45');
  });
});
