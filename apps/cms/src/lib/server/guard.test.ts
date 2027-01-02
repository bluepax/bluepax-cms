import { describe, expect, it } from 'vitest';
import { scheduledInstant } from './guard.ts';

describe('the time of a scheduled publication', () => {
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.set(name, value);
    return scheduledInstant(data)?.toISOString();
  };
  const night = { scheduleAt: '2026-11-01T01:30', scheduleZone: 'America/New_York' };

  it('is the one the form was filled with while nobody changed it (#25)', () => {
    expect(form({ ...night, scheduleShown: '2026-11-01T06:30:00.000Z' })).toBe(
      '2026-11-01T06:30:00.000Z',
    );
    expect(form({ ...night, scheduleShown: '2026-11-01T05:30:00.000Z' })).toBe(
      '2026-11-01T05:30:00.000Z',
    );
  });

  it('is read on the clocks of the zone otherwise', () => {
    expect(form(night)).toBe('2026-11-01T05:30:00.000Z');
    // A field that names another time moves nothing.
    expect(form({ ...night, scheduleShown: '2026-11-02T06:30:00.000Z' })).toBe(
      '2026-11-01T05:30:00.000Z',
    );
    expect(form({ ...night, scheduleAt: '' })).toBeUndefined();
  });
});
