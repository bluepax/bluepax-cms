<script lang="ts">
  // The AI referral panel (chapter 14, "看板"; docs/adr/0059): the sessions GA4 counted whose
  // source is an AI assistant, from the local copy the daily sync fills.
  import { plainNumber, shortDay } from '#lib/charts.ts';
  import LineChart from '#lib/components/charts/line-chart.svelte';
  import { GA4_LIMITS } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import type {
    AiReferralReport,
    SessionMetrics,
  } from '#lib/server/modules/insights/ga4-report.ts';
  import Ga4Note from './ga4-note.svelte';

  let { report, settings }: { report: AiReferralReport; settings: string | null } = $props();

  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const number = (value: number) => plainNumber(value, locale);
  const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
  const hasData = $derived(report.daily.some((day) => day.sessions !== null));
  const totals = $derived([
    { key: 'sessions', label: m.insights_ai_sessions(), value: number(report.totals.sessions) },
    { key: 'share', label: m.insights_ai_share(), value: percent(report.totals.share) },
    {
      key: 'engaged',
      label: m.insights_ga4_engaged_sessions(),
      value: number(report.totals.engagedSessions),
    },
    {
      key: 'key-events',
      label: m.insights_ga4_key_events(),
      value: number(report.totals.keyEvents),
    },
  ]);
  type Row = { key: string; label: string; note?: string; mono?: boolean } & SessionMetrics;
  const lists = $derived<{ key: string; heading: string; column: string; rows: Row[] }[]>([
    {
      key: 'assistants',
      heading: m.insights_ai_assistants(),
      column: m.insights_ai_assistant(),
      rows: report.assistants.map((row) => ({ ...row, key: row.name, label: row.name })),
    },
    {
      key: 'sources',
      heading: m.insights_ai_sources_list(),
      column: m.insights_ai_source(),
      rows: report.sources.map((row) => ({
        ...row,
        key: row.source,
        label: row.source,
        note: row.assistant === row.source ? undefined : row.assistant,
        mono: true,
      })),
    },
  ]);
  const th = 'py-1.5 pr-3 text-xs font-medium whitespace-nowrap';
  const td = 'py-1.5 pr-3 text-right tabular-nums';
</script>

<div class="grid grid-cols-1 gap-6" data-ga4="ai-referrals">
  {#if !hasData}
    <Ga4Note standing={report.standing} empty {settings} />
  {:else}
    <dl class="grid grid-cols-2 gap-4 sm:grid-cols-4" data-testid="ai-totals">
      {#each totals as total (total.key)}
        <div class="rounded-md border px-3 py-2" data-total={total.key}>
          <dt class="text-muted-foreground text-xs">{total.label}</dt>
          <dd class="text-xl font-semibold tabular-nums">{total.value}</dd>
        </div>
      {/each}
    </dl>
    <Ga4Note standing={report.standing} empty={false} {settings} />

    <section class="grid min-w-0 grid-cols-1 content-start gap-2">
      <h3 class="text-sm font-medium">{m.insights_ai_sessions_chart()}</h3>
      <LineChart
        title={m.insights_ai_sessions_chart()}
        labels={report.daily.map((day) => day.day)}
        tick={shortDay}
        labelHeading={m.insights_ga4_day()}
        series={[{ name: m.insights_ai_sessions(), values: report.daily.map((d) => d.sessions) }]}
        empty={m.insights_ga4_no_data()}
      />
    </section>

    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      {#each lists as list (list.key)}
        <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-ai-list={list.key}>
          <h3 class="font-medium">{list.heading}</h3>
          {#if list.rows.length > 0}
            <div class="relative overflow-x-auto">
              <table class="w-full text-left text-sm">
                <thead>
                  <tr class="text-muted-foreground border-b">
                    <th scope="col" class="{th} w-full">{list.column}</th>
                    <th scope="col" class="{th} text-right">{m.insights_ga4_sessions()}</th>
                    <th scope="col" class="{th} text-right">
                      {m.insights_ga4_engaged_sessions()}
                    </th>
                    <th scope="col" class="py-1.5 text-right text-xs font-medium whitespace-nowrap">
                      {m.insights_ga4_key_events()}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {#each list.rows as row (row.key)}
                    <tr class="border-b last:border-0">
                      <td class="max-w-0 truncate py-1.5 pr-3" title={row.label}>
                        <span class={row.mono ? 'font-mono text-xs' : ''}>{row.label}</span>
                        {#if row.note}
                          <span class="text-muted-foreground text-xs">({row.note})</span>
                        {/if}
                      </td>
                      <td class={td}>{number(row.sessions)}</td>
                      <td class={td}>{number(row.engagedSessions)}</td>
                      <td class="py-1.5 text-right tabular-nums">{number(row.keyEvents)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p class="text-muted-foreground text-sm">{m.insights_ai_list_empty()}</p>
          {/if}
        </section>
      {/each}
    </div>
  {/if}
  <p class="text-muted-foreground text-xs">
    {m.insights_ai_note({ count: plainNumber(GA4_LIMITS.sourcesPerDay, locale) })}
    {#if settings}
      <a href="{settings}#ai-sources" class="link">
        {m.insights_ai_sources_edit()}
      </a>
    {/if}
  </p>
</div>
