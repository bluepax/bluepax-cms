// Geometry of the admin's own charts (docs/spec/README.md chapter 14, "看板"; docs/adr/0055):
// line and column charts drawn as plain SVG, without a chart library. Everything here is pure,
// so the scales and labels are tested without a browser; `components/charts/` draws with it.

/** One line or one set of columns; `null` is a gap (no data for that position). */
export interface ChartSeries {
  name: string;
  values: readonly (number | null)[];
}

/** Most series a chart draws: the palette has four validated slots for them. */
export const CHART_SERIES_MAX = 4;

/**
 * Round steps for an axis from 0 up to at least `max`: about `count` steps of 1, 2 or 5 times a
 * power of ten. Whole numbers only when `integers` (counts never show 0.5). A chart without
 * values still gets an axis (0 to 1 step).
 */
export function niceTicks(max: number, count = 4, integers = true): number[] {
  const top = Number.isFinite(max) && max > 0 ? max : 0;
  if (top === 0) return [0, 1];
  const rough = top / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / power;
  let step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
  if (integers) step = Math.max(1, Math.round(step));
  const ticks: number[] = [];
  for (let n = 0; ; n++) {
    // Multiplying keeps 0.1 + 0.2 style drift out of the labels.
    const value = Number((n * step).toPrecision(12));
    ticks.push(value);
    if (value >= top) break;
  }
  return ticks;
}

/** The largest value of all series; 0 without any. */
export function seriesMax(series: readonly ChartSeries[]): number {
  let max = 0;
  for (const s of series) for (const v of s.values) if (v !== null && v > max) max = v;
  return max;
}

/** Whether there is anything to draw: at least one position with a value. */
export function hasValues(series: readonly ChartSeries[], positions: number): boolean {
  return positions > 0 && series.some((s) => s.values.slice(0, positions).some((v) => v !== null));
}

/**
 * Which positions get a label under the axis: every `n`th, so that labels of `labelWidth`
 * pixels do not touch on a plot `plotWidth` wide. The first always shows; so does the last
 * when it has room after the one before.
 */
export function labelPositions(count: number, plotWidth: number, labelWidth: number): number[] {
  if (count <= 0) return [];
  const fit = Math.max(1, Math.floor(plotWidth / Math.max(1, labelWidth)));
  const step = Math.max(1, Math.ceil(count / fit));
  const shown: number[] = [];
  for (let i = 0; i < count; i += step) shown.push(i);
  const last = count - 1;
  const previous = shown.at(-1)!;
  if (previous !== last && last - previous >= Math.ceil(step / 2) && shown.length < fit) {
    shown.push(last);
  }
  return shown;
}

/** An axis number: in full below 10,000, compact from there (12K, 3.4M). */
export function axisNumber(value: number, locale: string, compact: boolean): string {
  return new Intl.NumberFormat(
    locale,
    compact ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumFractionDigits: 2 },
  ).format(value);
}

/** A value as people read it in a tooltip or a table. */
export function plainNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
}

/** Path of a column with a rounded top and a square foot on the baseline. */
export function columnPath(x: number, y: number, width: number, height: number, radius = 4) {
  if (height <= 0 || width <= 0) return '';
  const r = Math.min(radius, width / 2, height);
  const bottom = y + height;
  return (
    `M${x},${bottom}V${y + r}` +
    `Q${x},${y} ${x + r},${y}H${x + width - r}` +
    `Q${x + width},${y} ${x + width},${y + r}V${bottom}Z`
  );
}

/** Paths of a line with gaps: one `M…L…` run per stretch of consecutive values. */
export function linePath(points: readonly ({ x: number; y: number } | null)[]): string {
  let path = '';
  let open = false;
  for (const point of points) {
    if (point === null) {
      open = false;
      continue;
    }
    path += `${open ? 'L' : 'M'}${round(point.x)},${round(point.y)}`;
    open = true;
  }
  return path;
}

/** Positions whose value stands alone between gaps: a line cannot show them, a dot does. */
export function isolated(values: readonly (number | null)[]): number[] {
  return values.flatMap((v, i) =>
    v !== null && (values[i - 1] ?? null) === null && (values[i + 1] ?? null) === null ? [i] : [],
  );
}

export function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** The days from `first` to `last` (`YYYY-MM-DD`, both included), in order. */
export function dayRange(first: string, last: string): string[] {
  const days: string[] = [];
  const end = Date.parse(`${last}T00:00:00Z`);
  for (let at = Date.parse(`${first}T00:00:00Z`); at <= end; at += 86_400_000) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

/** `MM-DD` of a `YYYY-MM-DD` day: what fits under an axis. */
export function shortDay(day: string): string {
  return day.slice(5);
}
