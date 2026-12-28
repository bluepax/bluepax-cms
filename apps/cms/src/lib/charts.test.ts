// Geometry of the admin's charts (docs/adr/0055): axes, labels, paths and gaps.
import { describe, expect, it } from 'vitest';
import {
  axisNumber,
  columnPath,
  dayRange,
  hasValues,
  isolated,
  labelPositions,
  linePath,
  niceTicks,
  plainNumber,
  seriesMax,
  shortDay,
} from './charts.ts';

describe('niceTicks', () => {
  it('gives an axis to a chart without values', () => {
    expect(niceTicks(0)).toEqual([0, 1]);
    expect(niceTicks(Number.NaN)).toEqual([0, 1]);
    expect(niceTicks(-3)).toEqual([0, 1]);
  });

  it('steps by 1, 2 or 5 times a power of ten and ends at or above the maximum', () => {
    expect(niceTicks(1)).toEqual([0, 1]);
    expect(niceTicks(3)).toEqual([0, 1, 2, 3]);
    expect(niceTicks(7)).toEqual([0, 2, 4, 6, 8]);
    expect(niceTicks(10)).toEqual([0, 5, 10]);
    expect(niceTicks(37)).toEqual([0, 10, 20, 30, 40]);
    expect(niceTicks(1234)).toEqual([0, 500, 1000, 1500]);
    for (const max of [1, 2, 9, 11, 99, 101, 4567, 1_000_000]) {
      const ticks = niceTicks(max);
      expect(ticks[0]).toBe(0);
      expect(ticks.at(-1)!).toBeGreaterThanOrEqual(max);
      expect(ticks.length).toBeLessThanOrEqual(7);
      expect(ticks.every((t) => Number.isInteger(t))).toBe(true);
    }
  });

  it('allows fractions only when asked', () => {
    expect(niceTicks(0.5, 4, true)).toEqual([0, 1]);
    expect(niceTicks(0.5, 4, false)).toEqual([0, 0.2, 0.4, 0.6]);
    expect(niceTicks(0.3, 4, false)).toEqual([0, 0.1, 0.2, 0.3]);
  });
});

describe('series', () => {
  const series = [
    { name: 'a', values: [1, null, 7] },
    { name: 'b', values: [null, null, 3] },
  ];

  it('finds the largest value and whether there is one at all', () => {
    expect(seriesMax(series)).toBe(7);
    expect(seriesMax([])).toBe(0);
    expect(hasValues(series, 3)).toBe(true);
    expect(hasValues([{ name: 'a', values: [null, null] }], 2)).toBe(false);
    expect(hasValues(series, 0)).toBe(false);
    // A value past the labels is not drawn, so it does not count.
    expect(hasValues([{ name: 'a', values: [null, 4] }], 1)).toBe(false);
    // Zero is a value: "nothing happened" is drawn as an empty axis, not as "no data".
    expect(hasValues([{ name: 'a', values: [0, 0] }], 2)).toBe(true);
  });

  it('marks values that stand alone between gaps', () => {
    expect(isolated([1, null, 2, 3, null, 4])).toEqual([0, 5]);
    expect(isolated([null, 5, null])).toEqual([1]);
    expect(isolated([1, 2, 3])).toEqual([]);
  });
});

describe('labelPositions', () => {
  it('shows every label when they fit', () => {
    expect(labelPositions(7, 700, 50)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('thins them out evenly when they do not, never overlapping', () => {
    for (const [count, width] of [
      [28, 500],
      [90, 500],
      [90, 240],
      [7, 120],
    ] as const) {
      const shown = labelPositions(count, width, 50);
      expect(shown[0]).toBe(0);
      expect(shown.length).toBeLessThanOrEqual(Math.floor(width / 50));
      const gaps = shown.slice(1).map((p, i) => p - shown[i]!);
      const band = width / count;
      // Neighbouring labels keep at least half a label of distance even at the tail.
      expect(Math.min(...gaps, count) * band).toBeGreaterThanOrEqual(25);
    }
    expect(labelPositions(0, 500, 50)).toEqual([]);
    expect(labelPositions(1, 10, 50)).toEqual([0]);
  });
});

describe('numbers', () => {
  it('writes axis numbers in full or compact, in the admin’s language', () => {
    expect(axisNumber(1500, 'en', false)).toBe('1,500');
    expect(axisNumber(15000, 'en', true)).toBe('15K');
    expect(axisNumber(15000, 'zh-CN', true)).toBe('1.5万');
    expect(plainNumber(1234.567, 'en')).toBe('1,234.57');
  });
});

describe('paths', () => {
  it('draws a column with a rounded top standing on the baseline', () => {
    expect(columnPath(10, 20, 16, 80)).toBe('M10,100V24Q10,20 14,20H22Q26,20 26,24V100Z');
    // A column shorter than the radius stays inside its own height.
    expect(columnPath(0, 98, 16, 2)).toBe('M0,100V100Q0,98 2,98H14Q16,98 16,100V100Z');
    expect(columnPath(0, 0, 16, 0)).toBe('');
  });

  it('breaks a line at gaps', () => {
    expect(
      linePath([{ x: 0, y: 10 }, { x: 10, y: 5.26 }, null, { x: 30, y: 0 }, { x: 40, y: 1 }]),
    ).toBe('M0,10L10,5.3M30,0L40,1');
    expect(linePath([null, null])).toBe('');
  });
});

describe('days', () => {
  it('lists days across months and leap days', () => {
    expect(dayRange('2028-02-27', '2028-03-01')).toEqual([
      '2028-02-27',
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
    expect(dayRange('2026-12-23', '2026-12-23')).toEqual(['2026-12-23']);
    expect(dayRange('2026-12-24', '2026-12-23')).toEqual([]);
    expect(shortDay('2026-12-23')).toBe('12-23');
  });
});
