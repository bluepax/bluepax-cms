<script lang="ts">
  // The AI crawlers panel (chapter 14, "AI 爬虫统计"; docs/adr/0057): what the frontend
  // reported in the chosen range, verified and unverified apart.
  import { shortDay } from '#lib/charts.ts';
  import LineChart from '#lib/components/charts/line-chart.svelte';
  import { m } from '#lib/paraglide/messages.js';
  import type { CrawlerReport } from '#lib/server/modules/insights/crawler-stats.ts';
  import { formatDate } from '#lib/ui.ts';

  let {
    report,
    visits,
    list,
  }: {
    report: CrawlerReport;
    /** The page of single visits, for those who may open it. */
    visits: string | null;
    /** The list of crawlers, for those who may open it. */
    list: string | null;
  } = $props();

  const total = $derived(report.verified + report.unverified);
  const statuses = $derived(
    (['2xx', '3xx', '4xx', '5xx', 'other'] as const)
      .map((key) => ({ key, hits: report.statuses[key] }))
      .filter((row) => row.key !== 'other' || row.hits > 0),
  );
  const share = (hits: number) => (total > 0 ? `${Math.round((hits / total) * 100)}%` : '0%');
  const th = 'py-1.5 pr-3 font-normal whitespace-nowrap';
</script>

<div class="grid grid-cols-1 gap-6" data-crawler-report>
  <div class="flex flex-wrap items-baseline justify-between gap-2">
    <p class="text-muted-foreground text-sm" data-testid="crawler-summary">
      {m.insights_crawlers_summary({
        verified: String(report.verified),
        unverified: String(report.unverified),
      })}
    </p>
    <div class="flex flex-wrap gap-4 text-sm">
      {#if visits}
        <a href={visits} class="underline underline-offset-4">{m.insights_crawlers_visits()}</a>
      {/if}
      {#if list}
        <a href={list} class="underline underline-offset-4">{m.insights_crawlers_list()}</a>
      {/if}
    </div>
  </div>
  <p class="text-muted-foreground text-xs">{m.insights_crawlers_about_verified()}</p>

  <LineChart
    title={m.insights_crawlers_chart()}
    labels={report.days}
    tick={shortDay}
    labelHeading={m.insights_day_utc()}
    series={total > 0
      ? [
          { name: m.insights_crawlers_verified(), values: report.dailyVerified },
          { name: m.insights_crawlers_unverified(), values: report.dailyUnverified },
        ]
      : []}
    empty={m.insights_crawlers_empty()}
  />

  {#if total > 0}
    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-crawlers="by-crawler">
        <h3 class="font-medium">{m.insights_crawlers_by_crawler()}</h3>
        <div class="overflow-x-auto">
          <table class="w-full text-left text-sm">
            <thead>
              <tr class="text-muted-foreground border-b">
                <th scope="col" class="{th} w-full">{m.insights_crawlers_crawler()}</th>
                <th scope="col" class="{th} text-right">{m.insights_crawlers_verified()}</th>
                <th scope="col" class="{th} text-right">{m.insights_crawlers_unverified()}</th>
                <th scope="col" class="{th} text-right">{m.insights_crawlers_pages()}</th>
                <th scope="col" class="{th} hidden sm:table-cell">
                  {m.insights_health_last_seen()}
                </th>
              </tr>
            </thead>
            <tbody>
              {#each report.crawlers as row (row.crawler)}
                <tr class="border-b last:border-0" data-crawler={row.crawler}>
                  <td class="py-1.5 pr-3 font-mono text-xs">{row.crawler}</td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{row.verified}</td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{row.unverified}</td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{row.pages}</td>
                  <td
                    class="text-muted-foreground hidden py-1.5 text-xs whitespace-nowrap sm:table-cell"
                  >
                    {formatDate(row.lastSeenAt)}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if report.overflow > 0}
          <p class="text-muted-foreground text-xs">
            {m.insights_crawlers_overflow({ hits: String(report.overflow) })}
          </p>
        {/if}
      </section>

      <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-crawlers="statuses">
        <h3 class="font-medium">{m.insights_crawlers_statuses()}</h3>
        <table class="w-full text-left text-sm">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="{th} w-full">{m.insights_crawlers_status()}</th>
              <th scope="col" class="{th} text-right">{m.insights_crawlers_hits()}</th>
              <th scope="col" class="py-1.5 text-right font-normal whitespace-nowrap">
                {m.insights_crawlers_share()}
              </th>
            </tr>
          </thead>
          <tbody>
            {#each statuses as row (row.key)}
              <tr class="border-b last:border-0" data-status={row.key}>
                <td class="py-1.5 pr-3">
                  {row.key === 'other' ? m.insights_crawlers_status_other() : row.key}
                </td>
                <td class="py-1.5 pr-3 text-right tabular-nums">{row.hits}</td>
                <td class="text-muted-foreground py-1.5 text-right tabular-nums">
                  {share(row.hits)}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </section>
    </div>

    <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-crawlers="top-pages">
      <h3 class="font-medium">{m.insights_crawlers_top_pages()}</h3>
      {#if report.topPages.length > 0}
        <table class="w-full text-left text-sm">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="w-full py-1.5 pr-3 font-normal">
                {m.insights_health_address()}
              </th>
              <th scope="col" class="{th} text-right">{m.insights_crawlers_hits()}</th>
              <th scope="col" class="{th} hidden text-right sm:table-cell">
                {m.insights_crawlers_crawler_count()}
              </th>
              <th scope="col" class="{th} hidden sm:table-cell">
                {m.insights_health_last_seen()}
              </th>
            </tr>
          </thead>
          <tbody>
            {#each report.topPages as row (row.path)}
              <tr class="border-b last:border-0">
                <td class="max-w-0 py-1.5 pr-3">
                  <span class="block truncate font-mono text-xs" dir="ltr" title={row.path}>
                    {row.path}
                  </span>
                </td>
                <td class="py-1.5 pr-3 text-right tabular-nums">{row.hits}</td>
                <td class="hidden py-1.5 pr-3 text-right tabular-nums sm:table-cell">
                  {row.crawlers}
                </td>
                <td
                  class="text-muted-foreground hidden py-1.5 text-xs whitespace-nowrap sm:table-cell"
                >
                  {formatDate(row.lastSeenAt)}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {:else}
        <p class="text-muted-foreground text-sm">{m.insights_crawlers_top_pages_empty()}</p>
      {/if}
    </section>
  {/if}

  <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-crawlers="uncrawled">
    <h3 class="font-medium">{m.insights_crawlers_uncrawled()}</h3>
    <p class="text-muted-foreground text-sm" data-testid="uncrawled-summary">
      {m.insights_crawlers_uncrawled_summary({
        total: String(report.uncrawled.total),
        sitemap: String(report.uncrawled.sitemap),
      })}
    </p>
    {#if report.uncrawled.listed.length > 0}
      <ul class="grid grid-cols-1 gap-x-8 text-sm lg:grid-cols-2">
        {#each report.uncrawled.listed as entry (entry.path)}
          <li class="min-w-0 border-b py-1.5">
            <span class="block truncate font-mono text-xs" dir="ltr" title={entry.url}>
              {entry.path}
            </span>
          </li>
        {/each}
      </ul>
      {#if report.uncrawled.total > report.uncrawled.listed.length}
        <p class="text-muted-foreground text-xs">
          {m.insights_crawlers_uncrawled_more({
            count: String(report.uncrawled.total - report.uncrawled.listed.length),
          })}
        </p>
      {/if}
    {/if}
  </section>
</div>
