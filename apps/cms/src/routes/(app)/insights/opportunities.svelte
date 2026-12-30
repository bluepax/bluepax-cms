<script lang="ts">
  // The opportunities panel (chapter 14, "机会词"; docs/adr/0058): queries that rank 5 to 20,
  // are shown often and clicked rarely.
  import { plainNumber } from '#lib/charts.ts';
  import { OPPORTUNITY_RULES } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import type { Opportunities } from '#lib/server/modules/insights/gsc-report.ts';
  import GscNote from './gsc-note.svelte';
  import TopicLink from './topic-link.svelte';

  let {
    report,
    settings,
    topics = null,
  }: {
    report: Opportunities;
    settings: string | null;
    /** Writing records by keyword, for those who may turn one into a topic; null otherwise. */
    topics?: Record<string, string> | null;
  } = $props();

  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const number = (value: number) => plainNumber(value, locale);
  const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
  const path = (page: string) => {
    try {
      const url = new URL(page);
      return `${url.pathname}${url.search}`;
    } catch {
      return page;
    }
  };
  const th = 'py-1.5 pr-3 text-xs font-medium whitespace-nowrap';
  const td = 'py-1.5 pr-3 text-right tabular-nums';
</script>

<div class="grid grid-cols-1 gap-4" data-gsc="opportunities">
  <p class="text-muted-foreground text-xs">
    {m.insights_gsc_opportunity_rules({
      min: String(OPPORTUNITY_RULES.minPosition),
      max: String(OPPORTUNITY_RULES.maxPosition),
      impressions: String(report.minImpressions),
      ctr: String(OPPORTUNITY_RULES.maxCtr * 100),
    })}
  </p>
  {#if !report.available}
    <p class="text-muted-foreground text-sm" data-testid="opportunities-scope-note">
      {m.insights_gsc_scope_note()}
    </p>
  {:else if report.listed.length === 0 && !report.standing.lastSuccessAt}
    <GscNote standing={report.standing} empty {settings} />
  {:else if report.listed.length === 0}
    <p class="text-muted-foreground text-sm" data-testid="opportunities-none">
      {m.insights_gsc_opportunities_none()}
    </p>
  {:else}
    <p class="text-sm" data-testid="opportunities-summary">
      {m.insights_gsc_opportunities_summary({
        total: String(report.total),
        listed: String(report.listed.length),
      })}
    </p>
    <div class="relative overflow-x-auto">
      <table class="w-full text-left text-sm">
        <thead>
          <tr class="text-muted-foreground border-b">
            <th scope="col" class="{th} w-1/2">{m.insights_gsc_query()}</th>
            <th scope="col" class="{th} text-right">{m.insights_gsc_impressions()}</th>
            <th scope="col" class="{th} text-right">{m.insights_gsc_clicks()}</th>
            <th scope="col" class="{th} text-right">{m.insights_gsc_ctr()}</th>
            <th scope="col" class="{th} text-right">{m.insights_gsc_position()}</th>
            <th
              scope="col"
              class="hidden w-1/2 py-1.5 text-xs font-medium whitespace-nowrap sm:table-cell"
            >
              {m.insights_gsc_top_page()}
            </th>
            {#if topics}
              <th scope="col" class="py-1.5 pl-3 text-xs font-medium whitespace-nowrap">
                {m.insights_topic_column()}
              </th>
            {/if}
          </tr>
        </thead>
        <tbody>
          {#each report.listed as row (row.query)}
            <tr class="border-b last:border-0" data-opportunity={row.query}>
              <td class="py-1.5 pr-3" dir="auto">{row.query}</td>
              <td class={td}>{number(row.impressions)}</td>
              <td class={td}>{number(row.clicks)}</td>
              <td class={td}>{percent(row.ctr)}</td>
              <td class={td}>{row.position === null ? '–' : row.position.toFixed(1)}</td>
              <td
                class="text-muted-foreground hidden max-w-0 truncate py-1.5 font-mono text-xs sm:table-cell"
                title={row.page ?? ''}
              >
                {row.page ? path(row.page) : '–'}
              </td>
              {#if topics}
                <td class="py-1.5 pl-3 whitespace-nowrap">
                  <TopicLink from="opportunity" text={row.query} {topics} />
                </td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
