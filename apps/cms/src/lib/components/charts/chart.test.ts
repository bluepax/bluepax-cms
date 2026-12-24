// The chart component rendered on the server (docs/adr/0055): what a reader without a pointer
// gets — the table of every value, the label, the legend — and the empty state.
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import ColumnChart from './column-chart.svelte';
import LineChart from './line-chart.svelte';

const days = ['2026-12-21', '2026-12-22', '2026-12-23'];
const base = { title: 'Reports per day', labels: days, labelHeading: 'Day', empty: 'Nothing yet.' };

describe('charts', () => {
  it('draws one column per value above zero and lists every value in a table', () => {
    const { body } = render(ColumnChart, {
      props: { ...base, series: [{ name: 'Reports', values: [3, 0, 1200] }] },
    });
    expect(body).toContain('role="img"');
    expect(body).toContain('aria-label="Reports per day"');
    expect(body).toContain(m.chart_group_label({ title: 'Reports per day' }));
    expect(body.match(/style="fill: var\(--series-1\)"/g)).toHaveLength(2);
    expect(body).toContain(m.chart_table());
    for (const day of days) expect(body).toContain(`>${day}</th>`);
    expect(body).toContain('>1,200</td>');
    expect(body).toContain('>0</td>');
    // One series needs no legend.
    expect(body).not.toContain('<ul');
    expect(body).not.toContain('Nothing yet.');
  });

  it('names every series in a legend when there are several, five at most', () => {
    const series = ['A', 'B', 'C', 'D', 'E', 'F'].map((name, n) => ({
      name,
      values: [n, n + 1, n + 2],
    }));
    const { body } = render(LineChart, { props: { ...base, series } });
    expect(body).toContain('<ul');
    expect(body.match(/stroke: var\(--series-\d\)"/g)).toHaveLength(5);
    expect(body).toContain('>E</th>');
    expect(body).not.toContain('>F</th>');
  });

  it('says a gap is no data, and marks a value standing alone with a dot', () => {
    const { body } = render(LineChart, {
      props: { ...base, series: [{ name: 'Clicks', values: [5, null, 2] }] },
    });
    expect(body.match(/<circle/g)).toHaveLength(2);
    expect(body).toContain(`>${m.chart_no_value()}</td>`);
  });

  it('shows the empty text instead of an axis without anything on it', () => {
    for (const values of [[], [null, null, null]]) {
      const { body } = render(ColumnChart, {
        props: { ...base, series: [{ name: 'Reports', values }] },
      });
      expect(body).toContain('Nothing yet.');
      expect(body).not.toContain('<svg');
      expect(body).not.toContain('<table');
    }
  });

  it('uses the short form of a label on the axis only', () => {
    const { body } = render(ColumnChart, {
      props: {
        ...base,
        tick: (day: string) => day.slice(5),
        series: [{ name: 'Reports', values: [1, 2, 3] }],
      },
    });
    expect(body).toMatch(/<text[^>]*>\s*12-21\s*<\/text>/);
    expect(body).toContain('>2026-12-21</th>');
  });
});
