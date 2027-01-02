import { describe, expect, it } from 'vitest';
import {
  isTimeZone,
  parseZonedInput,
  readZonedInput,
  utcTimeIn,
  viewerTimeZone,
  zonedInputValue,
} from './time.ts';

describe('zoned wall-clock times', () => {
  it('reads an input in a time zone and stores UTC', () => {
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
    // Intl takes offsets; PostgreSQL would read the sign the other way round.
    expect(isTimeZone('+08:00')).toBe(false);
  });

  it('takes the zone the account chose, then the one its browser reports, then UTC', () => {
    expect(viewerTimeZone('Asia/Tokyo', 'Europe/Berlin')).toBe('Asia/Tokyo');
    expect(viewerTimeZone(null, 'Europe/Berlin')).toBe('Europe/Berlin');
    expect(viewerTimeZone(null, undefined)).toBe('UTC');
    // The cookie is whatever the client sends.
    expect(viewerTimeZone(null, 'Etc/Unknown')).toBe('UTC');
    expect(viewerTimeZone(null, "UTC'; drop table users")).toBe('UTC');
    expect(viewerTimeZone('Mars/Base', 'Europe/Berlin')).toBe('Europe/Berlin');
  });

  it('says what a UTC time of day is on the clocks of a zone', () => {
    const winter = new Date('2026-12-02T12:00:00Z');
    expect(utcTimeIn('03:00', 'Asia/Shanghai', winter)).toBe('11:00');
    expect(utcTimeIn('19:30', 'Asia/Shanghai', winter)).toBe('03:30');
    expect(utcTimeIn('03:00', 'America/New_York', winter)).toBe('22:00');
    expect(utcTimeIn('03:00', 'America/New_York', new Date('2026-07-01T12:00:00Z'))).toBe('23:00');
    // The input is empty while it is typed in.
    expect(utcTimeIn('', 'UTC', winter)).toBe('');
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

  it('keeps the instant of an input that still says what it was filled with (#25)', () => {
    const zone = 'America/New_York';
    const at = (value: string, shown: string | null, timeZone = zone) =>
      readZonedInput(value, timeZone, shown)?.toISOString();
    // 01:30 twice in one night: each of the two stays what it was.
    for (const shown of ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']) {
      expect(at(zonedInputValue(shown, zone), shown)).toBe(shown);
    }
    // Another time, or none it was filled with: the first of the two, as before.
    expect(at('2026-11-01T01:45', '2026-11-01T06:30:00.000Z')).toBe('2026-11-01T05:45:00.000Z');
    expect(at('2026-11-01T01:30', null)).toBe('2026-11-01T05:30:00.000Z');
    expect(at('2026-11-01T01:30', 'nonsense')).toBe('2026-11-01T05:30:00.000Z');
    expect(at('2026-11-01T01:30', '2026-12-01T06:30:00.000Z')).toBe('2026-11-01T05:30:00.000Z');
    // Half an hour only, in Lord Howe; and a zone without daylight saving.
    expect(at('2026-04-05T01:45', '2026-04-04T15:15:00.000Z', 'Australia/Lord_Howe')).toBe(
      '2026-04-04T15:15:00.000Z',
    );
    expect(at('2026-12-02T10:00', '2026-12-02T02:00:00.000Z', 'Asia/Shanghai')).toBe(
      '2026-12-02T02:00:00.000Z',
    );
    expect(readZonedInput('', zone, '2026-11-01T06:30:00.000Z')).toBeNull();
    expect(readZonedInput('2026-11-01T01:30', 'Mars/Base', '2026-11-01T06:30:00Z')).toBeNull();
  });
});
