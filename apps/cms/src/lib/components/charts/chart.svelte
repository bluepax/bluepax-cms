<script lang="ts">
  // The admin's own chart (chapter 14, "看板"; docs/adr/0055): columns or lines over a row of
  // positions (usually days), drawn as SVG at the width it is given. No chart library. Every
  // value can be read three ways: pointing at it, walking with the arrow keys, and the table
  // under the chart. Colours identify series only together with the legend and the tooltip.
  import {
    axisNumber,
    CHART_SERIES_MAX,
    columnPath,
    hasValues,
    isolated,
    labelPositions,
    linePath,
    niceTicks,
    plainNumber,
    round,
    seriesMax,
    type ChartSeries,
  } from '#lib/charts.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';

  interface Props {
    type: 'column' | 'line';
    /** What the chart shows, for screen readers and the table's caption. */
    title: string;
    /** One label per position, in full (the tooltip and the table show it). */
    labels: readonly string[];
    /** Short form of a label for the axis; the full label by default. */
    tick?: (label: string) => string;
    /** Heading of the label column in the table, e.g. "Day". */
    labelHeading: string;
    series: readonly ChartSeries[];
    /** Shown instead of the chart when no position has a value. */
    empty: string;
    /** Values are whole numbers (counts): the axis never shows fractions. */
    integers?: boolean;
    format?: (value: number) => string;
    height?: number;
  }

  let {
    type,
    title,
    labels,
    tick = (label) => label,
    labelHeading,
    series,
    empty,
    integers = true,
    format,
    height = 200,
  }: Props = $props();

  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const shown = $derived(series.slice(0, CHART_SERIES_MAX));
  const value = (n: number) => (format ? format(n) : plainNumber(n, locale));
  const drawable = $derived(hasValues(shown, labels.length));

  // Rendered at its real width so text keeps its size on a narrow screen; 640 until measured.
  let measured = $state(0);
  const width = $derived(measured > 0 ? measured : 640);

  const ticks = $derived(niceTicks(seriesMax(shown), 4, integers));
  const top = $derived(ticks.at(-1) ?? 1);
  const compact = $derived(top >= 10_000);
  const tickLabels = $derived(ticks.map((t) => axisNumber(t, locale, compact)));
  const margin = $derived({
    top: 10,
    right: 12,
    bottom: 26,
    left: Math.max(...tickLabels.map((label) => label.length)) * 7 + 14,
  });
  const plot = $derived({
    width: Math.max(40, width - margin.left - margin.right),
    height: Math.max(40, height - margin.top - margin.bottom),
  });
  const band = $derived(plot.width / Math.max(1, labels.length));
  const center = (i: number) => margin.left + band * (i + 0.5);
  const y = (n: number) => margin.top + plot.height - (n / top) * plot.height;
  const axisLabels = $derived(
    labelPositions(
      labels.length,
      plot.width,
      Math.max(...labels.map((l) => tick(l).length), 1) * 7 + 16,
    ),
  );

  // Columns: at most 24px each, side by side within the band, 2px of surface between them.
  const columns = $derived.by(() => {
    const count = Math.max(1, shown.length);
    const gap = 2;
    const each = Math.max(1, Math.min(24, (band * 0.8 - gap * (count - 1)) / count));
    const total = each * count + gap * (count - 1);
    return { each, offset: (n: number) => -total / 2 + n * (each + gap) };
  });

  let active = $state<number | null>(null);
  const activeLabel = $derived(active === null ? null : (labels[active] ?? null));

  function pointAt(event: PointerEvent) {
    const box = (event.currentTarget as SVGElement).getBoundingClientRect();
    const i = Math.floor((event.clientX - box.left - margin.left) / band);
    active = i >= 0 && i < labels.length ? i : null;
  }

  function walk(event: KeyboardEvent) {
    const last = labels.length - 1;
    if (last < 0) return;
    const from = active ?? (event.key === 'ArrowLeft' ? last + 1 : -1);
    let to: number | null;
    if (event.key === 'ArrowRight') to = Math.min(last, from + 1);
    else if (event.key === 'ArrowLeft') to = Math.max(0, from - 1);
    else if (event.key === 'Home') to = 0;
    else if (event.key === 'End') to = last;
    else if (event.key === 'Escape') to = null;
    else return;
    event.preventDefault();
    active = to;
  }

  // The tooltip stays inside the chart: left of the position in the right half.
  const tooltipSide = $derived(active !== null && center(active) > width / 2 ? 'left' : 'right');
</script>

<figure class="viz min-w-0">
  {#if drawable}
    {#if shown.length > 1}
      <ul class="text-muted-foreground mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {#each shown as s, n (s.name)}
          <li class="flex items-center gap-1.5">
            <span
              class={type === 'line' ? 'h-0.5 w-4' : 'size-2.5 rounded-xs'}
              style="background: var(--series-{n + 1})"
              aria-hidden="true"
            ></span>
            {s.name}
          </li>
        {/each}
      </ul>
    {/if}
    <!-- The arrow keys walk the positions; the same values are in the table below. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="focus-visible:ring-ring/50 relative rounded-sm outline-none focus-visible:ring-[3px]"
      bind:clientWidth={measured}
      role="group"
      aria-label={m.chart_group_label({ title })}
      tabindex="0"
      onkeydown={walk}
      onblur={() => (active = null)}
    >
      <svg
        {width}
        {height}
        viewBox="0 0 {width} {height}"
        class="block max-w-full touch-pan-y"
        role="img"
        aria-label={title}
        onpointermove={pointAt}
        onpointerdown={pointAt}
        onpointerleave={() => (active = null)}
      >
        {#each ticks as t, n (t)}
          <line
            x1={margin.left}
            x2={margin.left + plot.width}
            y1={round(y(t))}
            y2={round(y(t))}
            class={n === 0 ? 'stroke-border' : 'stroke-border/60'}
            stroke-width="1"
          />
          <text
            x={margin.left - 6}
            y={round(y(t)) + 4}
            text-anchor="end"
            class="fill-muted-foreground text-[11px] tabular-nums"
          >
            {tickLabels[n]}
          </text>
        {/each}
        {#each axisLabels as i (i)}
          <text
            x={round(center(i))}
            y={height - 8}
            text-anchor="middle"
            class="fill-muted-foreground text-[11px] tabular-nums"
          >
            {tick(labels[i] ?? '')}
          </text>
        {/each}

        {#if active !== null}
          {#if type === 'line'}
            <line
              x1={round(center(active))}
              x2={round(center(active))}
              y1={margin.top}
              y2={margin.top + plot.height}
              class="stroke-muted-foreground/60"
              stroke-width="1"
            />
          {:else}
            <rect
              x={round(margin.left + band * active)}
              y={margin.top}
              width={round(band)}
              height={plot.height}
              class="fill-muted-foreground/10"
            />
          {/if}
        {/if}

        {#each shown as s, n (s.name)}
          {#if type === 'column'}
            {#each labels, i}
              {const v = $derived(s.values[i] ?? null)}
              {#if v !== null && v > 0}
                <path
                  d={columnPath(
                    round(center(i) + columns.offset(n)),
                    round(y(v)),
                    round(columns.each),
                    round(y(0) - y(v)),
                  )}
                  style="fill: var(--series-{n + 1})"
                />
              {/if}
            {/each}
          {:else}
            <path
              d={linePath(
                labels.map((_, i) => {
                  const v = s.values[i] ?? null;
                  return v === null ? null : { x: center(i), y: y(v) };
                }),
              )}
              fill="none"
              stroke-width="2"
              stroke-linejoin="round"
              stroke-linecap="round"
              style="stroke: var(--series-{n + 1})"
            />
            {#each [...new Set( [...isolated(s.values.slice(0, labels.length)), ...(active === null ? [] : [active])] )] as i (i)}
              {const v = $derived(s.values[i] ?? null)}
              {#if v !== null}
                <circle
                  cx={round(center(i))}
                  cy={round(y(v))}
                  r="4"
                  stroke-width="2"
                  style="fill: var(--series-{n + 1}); stroke: var(--card)"
                />
              {/if}
            {/each}
          {/if}
        {/each}
      </svg>

      {#if active !== null && activeLabel !== null}
        <div
          class="bg-popover text-popover-foreground pointer-events-none absolute top-1 z-10 max-w-[70%] rounded-md border px-2.5 py-1.5 text-xs shadow-md"
          style={tooltipSide === 'right'
            ? `left: ${round(center(active) + 10)}px`
            : `right: ${round(width - center(active) + 10)}px`}
        >
          <div class="text-muted-foreground mb-0.5">{activeLabel}</div>
          {#each shown as s, n (s.name)}
            {const v = $derived(s.values[active] ?? null)}
            <div class="flex items-center gap-1.5">
              {#if shown.length > 1}
                <span class="h-0.5 w-3" style="background: var(--series-{n + 1})" aria-hidden="true"
                ></span>
              {/if}
              <span class="font-semibold tabular-nums">
                {v === null ? m.chart_no_value() : value(v)}
              </span>
              <span class="text-muted-foreground">{s.name}</span>
            </div>
          {/each}
        </div>
      {/if}
      <span class="sr-only" aria-live="polite">
        {#if active !== null && activeLabel !== null}
          {activeLabel}:
          {#each shown as s (s.name)}
            {const v = $derived(s.values[active] ?? null)}
            {s.name}
            {v === null ? m.chart_no_value() : value(v)};
          {/each}
        {/if}
      </span>
    </div>
    <details class="mt-2 text-xs">
      <summary class="text-muted-foreground cursor-pointer select-none">{m.chart_table()}</summary>
      <div class="mt-2 max-h-64 overflow-auto">
        <table class="w-full text-left tabular-nums">
          <caption class="sr-only">{title}</caption>
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="py-1 pr-4 font-normal whitespace-nowrap">{labelHeading}</th>
              {#each shown as s (s.name)}
                <th scope="col" class="py-1 pr-4 text-right font-normal whitespace-nowrap">
                  {s.name}
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each labels as label, i (i)}
              <tr class="border-b last:border-0">
                <th scope="row" class="py-1 pr-4 font-normal whitespace-nowrap">{label}</th>
                {#each shown as s (s.name)}
                  {const v = $derived(s.values[i] ?? null)}
                  <td class="py-1 pr-4 text-right">{v === null ? m.chart_no_value() : value(v)}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
  {:else}
    <p class="text-muted-foreground rounded-md border border-dashed px-3 py-6 text-center text-sm">
      {empty}
    </p>
  {/if}
</figure>

<style>
  /* Series colours: five slots of a palette checked for colour-blind separation on both
     surfaces (docs/adr/0055; the fifth came with the fifth monitoring engine, docs/adr/0063);
     the dark steps are chosen, not flipped. */
  .viz {
    --series-1: #257de0;
    --series-2: #f47230;
    --series-3: #00b894;
    --series-4: #f2a600;
    --series-5: #ee7fac;
  }
  :global(.dark) .viz {
    --series-1: #338ced;
    --series-2: #e76624;
    --series-3: #00a888;
    --series-4: #d28e05;
    --series-5: #e24d8b;
  }
</style>
