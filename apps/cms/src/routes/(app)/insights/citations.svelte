<script lang="ts">
  // The citation panel (chapter 14, "AI 引用监测"; docs/adr/0060): how often the engines'
  // answers to the question library mention the brand and cite this site, run by run, with
  // the competitors and the domains the answers name. A trend, not a ranking: what an API
  // answers is not exactly what a person sees in the assistant.
  import { page } from '$app/state';
  import { plainNumber } from '#lib/charts.ts';
  import LineChart from '#lib/components/charts/line-chart.svelte';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { formatUsd, GEO_ENGINE_INFO, isUnmentioned, type GeoEngineKey } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import type { CitationReport, LatestResult } from '#lib/server/modules/insights/geo-report.ts';
  import { zonedInputValue } from '#lib/time.ts';
  import { formatDate } from '#lib/ui.ts';
  import TopicLink from './topic-link.svelte';

  let {
    report,
    settings,
    topics = null,
  }: {
    report: CitationReport;
    settings: string | null;
    /** Writing records by question, for those who may turn one into a topic; null otherwise. */
    topics?: Record<string, string> | null;
  } = $props();

  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const number = (value: number) => plainNumber(value, locale);
  const percent = (value: number | null) => (value === null ? '–' : `${Math.round(value * 100)}%`);
  const points = (value: number | null | undefined) =>
    value === null || value === undefined ? null : Math.round(value * 100);
  const name = (engine: GeoEngineKey) => GEO_ENGINE_INFO[engine].name;
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const runError = (code: string | null) =>
    code ? (messages[`insights_geo_run_error_${code}`]?.() ?? code) : '';
  const engineError = (code: string) => messages[`insights_geo_engine_error_${code}`]?.() ?? code;
  const frequency = $derived(
    messages[`insights_geo_frequency_${report.frequency}`]?.() ?? report.frequency,
  );

  const hasData = $derived(report.trend.length > 0);
  // One position per run, named by the minute it started, so two runs of a day differ.
  const labels = $derived(
    report.trend.map((run) => zonedInputValue(run.startedAt, page.data.timeZone).replace('T', ' ')),
  );
  const tick = (label: string) => label.slice(5, 10);
  const charts = $derived(
    (['mentionRate', 'citeRate'] as const).map((kind) => ({
      kind,
      title: kind === 'mentionRate' ? m.insights_geo_mention_chart() : m.insights_geo_cite_chart(),
      series: report.seen.map((engine) => ({
        name: name(engine),
        values: report.trend.map((run) => points(run.engines[engine]?.[kind])),
      })),
    })),
  );
  const lists = $derived([
    {
      key: 'competitors',
      heading: m.insights_geo_top_competitors(),
      column: m.insights_geo_competitor(),
      empty: m.insights_geo_competitors_none(),
      rows: report.competitors,
      mono: false,
    },
    {
      key: 'domains',
      heading: m.insights_geo_top_domains(),
      column: m.insights_geo_domain(),
      empty: m.insights_geo_domains_none(),
      rows: report.domains,
      mono: true,
    },
  ]);
  const verdict = (result: LatestResult | undefined) =>
    !result
      ? { state: 'none', text: '–' }
      : result.error
        ? { state: 'failed', text: m.insights_geo_result_failed() }
        : result.cited
          ? { state: 'cited', text: m.insights_geo_result_cited() }
          : result.mentioned
            ? { state: 'mentioned', text: m.insights_geo_result_mentioned() }
            : { state: 'absent', text: m.insights_geo_result_absent() };
  const shownEngines = $derived(report.seen.length > 0 ? report.seen : report.engines);
  const th = 'py-1.5 pr-3 text-xs font-medium whitespace-nowrap';
  const td = 'py-1.5 pr-3 text-right tabular-nums';
</script>

<div class="grid grid-cols-1 gap-6" data-geo="citations">
  {#if report.latest?.status === 'stopped'}
    <p
      class="border-destructive/40 text-destructive rounded-md border px-3 py-2 text-sm"
      role="status"
      data-testid="geo-stopped"
    >
      {m.insights_geo_stopped_note()}
    </p>
  {/if}

  {#if !hasData}
    <div
      class="text-muted-foreground grid gap-2 rounded-md border border-dashed px-3 py-6 text-center text-sm"
      data-geo-empty={report.problem ?? 'waiting'}
    >
      <p>
        {#if report.problem === 'no_engine'}
          {m.insights_geo_empty_no_engine()}
        {:else if report.problem === 'no_prompts'}
          {m.insights_geo_empty_no_prompts()}
        {:else if report.problem === 'no_limit'}
          {m.insights_geo_empty_no_limit()}
        {:else if report.latest}
          {m.insights_geo_empty_range()}
        {:else}
          {m.insights_geo_empty_waiting({ frequency })}
        {/if}
      </p>
      {#if settings && report.problem && report.problem !== 'no_prompts'}
        <p>
          <a href="{settings}#geo-engines" class="link">
            {m.insights_gsc_open_settings()}
          </a>
        </p>
      {/if}
    </div>
  {:else}
    <div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
      {#each charts as chart (chart.kind)}
        <section class="grid min-w-0 grid-cols-1 content-start gap-2" data-geo-chart={chart.kind}>
          <h3 class="text-sm font-medium">{chart.title}</h3>
          <LineChart
            title={chart.title}
            {labels}
            {tick}
            labelHeading={m.insights_geo_run()}
            series={chart.series}
            format={(value) => `${value}%`}
            empty={m.insights_geo_empty_range()}
          />
        </section>
      {/each}
    </div>

    <section class="grid min-w-0 grid-cols-1 gap-3">
      <h3 class="font-medium">{m.insights_geo_by_engine()}</h3>
      <div class="relative overflow-x-auto">
        <table class="w-full text-left text-sm" data-testid="geo-engines">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="{th} w-full">{m.insights_geo_engine()}</th>
              <th scope="col" class="{th} text-right">{m.insights_geo_asked()}</th>
              <th scope="col" class="{th} text-right">{m.insights_geo_failed()}</th>
              <th scope="col" class="{th} text-right">{m.insights_geo_mention_rate()}</th>
              <th scope="col" class="py-1.5 text-right text-xs font-medium whitespace-nowrap">
                {m.insights_geo_cite_rate()}
              </th>
            </tr>
          </thead>
          <tbody>
            {#each report.totals as row (row.engine)}
              <tr class="border-b last:border-0" data-engine={row.engine}>
                <td class="py-1.5 pr-3 whitespace-nowrap">{name(row.engine)}</td>
                <td class={td}>{number(row.asked)}</td>
                <td class={td}>{number(row.failed)}</td>
                <td class={td} data-rate="mention">{percent(row.mentionRate)}</td>
                <td class="py-1.5 text-right tabular-nums" data-rate="cite">
                  {percent(row.citeRate)}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>

    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      {#each lists as list (list.key)}
        <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-geo-list={list.key}>
          <h3 class="font-medium">{list.heading}</h3>
          {#if list.rows.length > 0}
            <table class="w-full text-left text-sm">
              <thead>
                <tr class="text-muted-foreground border-b">
                  <th scope="col" class="{th} w-full">{list.column}</th>
                  <th scope="col" class="py-1.5 text-right text-xs font-medium whitespace-nowrap">
                    {m.insights_geo_answers()}
                  </th>
                </tr>
              </thead>
              <tbody>
                {#each list.rows as row (row.name)}
                  <tr class="border-b last:border-0">
                    <td class="max-w-0 truncate py-1.5 pr-3" title={row.name}>
                      <span class={list.mono ? 'font-mono text-xs' : ''}>{row.name}</span>
                    </td>
                    <td class="py-1.5 text-right tabular-nums">{number(row.answers)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {:else}
            <p class="text-muted-foreground text-sm">{list.empty}</p>
          {/if}
        </section>
      {/each}
    </div>
  {/if}

  <section class="grid min-w-0 grid-cols-1 gap-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="font-medium">{m.insights_geo_prompts()}</h3>
      <a href="/insights/geo/prompts" class="link text-sm">
        {m.insights_geo_prompts_manage()}
      </a>
    </div>
    {#if report.prompts.length === 0}
      <p class="text-muted-foreground text-sm" data-testid="geo-no-prompts">
        {m.insights_geo_prompts_empty()}
      </p>
    {:else}
      <div class="relative overflow-x-auto">
        <table class="w-full text-left text-sm" data-testid="geo-prompts">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="{th} w-full min-w-48">{m.insights_geo_prompt()}</th>
              {#each shownEngines as engine (engine)}
                <th scope="col" class={th}>{name(engine)}</th>
              {/each}
              {#if topics}
                <th scope="col" class="py-1.5 text-xs font-medium whitespace-nowrap">
                  {m.insights_topic_column()}
                </th>
              {/if}
            </tr>
          </thead>
          <tbody>
            {#each report.prompts as prompt (prompt.id)}
              <tr class="border-b align-top last:border-0">
                <td class="py-1.5 pr-3">
                  <a href="/insights/geo/prompts/{prompt.id}" class="link">
                    {prompt.text}
                  </a>
                  {#if !prompt.enabled}
                    <Badge variant="neutral" class="ml-1">{m.insights_geo_prompt_paused()}</Badge>
                  {/if}
                </td>
                {#each shownEngines as engine (engine)}
                  {const result = $derived(
                    prompt.latest.find((latest) => latest.engine === engine),
                  )}
                  {const shown = $derived(verdict(result))}
                  <td
                    class="py-1.5 pr-3 whitespace-nowrap"
                    data-result={shown.state}
                    title={result?.error
                      ? engineError(result.error)
                      : result
                        ? formatDate(result.askedAt)
                        : undefined}
                  >
                    {#if shown.state === 'cited' || shown.state === 'mentioned'}
                      <Badge variant={shown.state === 'cited' ? 'success' : 'neutral'}>
                        {shown.text}
                      </Badge>
                    {:else}
                      <span class="text-muted-foreground">{shown.text}</span>
                    {/if}
                  </td>
                {/each}
                {#if topics}
                  <td class="py-1.5 whitespace-nowrap">
                    {#if isUnmentioned(prompt.latest)}
                      <TopicLink from="question" text={prompt.text} {topics} />
                    {/if}
                  </td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>

  <p class="text-muted-foreground text-xs" data-testid="geo-standing">
    {#if report.running?.status === 'queued'}
      {m.insights_geo_queued()}
    {:else if report.running}
      {m.insights_geo_running({
        done: String(report.running.answered + report.running.failed + report.running.skipped),
        planned: String(report.running.planned),
      })}
    {:else if report.latest}
      {m.insights_geo_latest_at({
        at: formatDate(report.latest.finishedAt ?? report.latest.startedAt),
      })}
      {#if report.latest.error}{runError(report.latest.error)}{/if}
    {/if}
    {m.insights_geo_frequency_note({ frequency })}
    {#if report.cost}
      <span data-testid="geo-cost">
        {#if report.cost.limitMicros === null}
          {m.insights_geo_cost_no_limit({ spent: formatUsd(report.cost.spentMicros) })}
        {:else}
          {m.insights_geo_cost_of({
            spent: formatUsd(report.cost.spentMicros),
            limit: formatUsd(report.cost.limitMicros),
          })}
        {/if}
      </span>
    {/if}
    {m.insights_geo_trend_note()}
  </p>
</div>
