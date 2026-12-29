<script lang="ts">
  // The index status panel (chapter 14, "看板"; docs/adr/0058): the sitemaps submitted in
  // Search Console and what URL Inspection said about the addresses of the sitemap, a share
  // of them every day.
  import { GSC_LIMITS, type IndexReason } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type { IndexingReport } from '#lib/server/modules/insights/gsc-report.ts';
  import { formatDate } from '#lib/ui.ts';
  import GscNote from './gsc-note.svelte';

  let { report, settings }: { report: IndexingReport; settings: string | null } = $props();

  const reasons: Record<IndexReason, () => string> = {
    robots: m.insights_gsc_reason_robots,
    noindex: m.insights_gsc_reason_noindex,
    'not-found': m.insights_gsc_reason_not_found,
    'soft-404': m.insights_gsc_reason_soft_404,
    'server-error': m.insights_gsc_reason_server_error,
    'redirect-error': m.insights_gsc_reason_redirect_error,
    'access-denied': m.insights_gsc_reason_access_denied,
    canonical: m.insights_gsc_reason_canonical,
    other: m.insights_gsc_reason_other,
  };
  const problems: Record<string, () => string> = {
    outside_property: m.insights_gsc_inspection_outside,
    quota: m.insights_gsc_inspection_quota,
    failed: m.insights_gsc_inspection_failed,
  };
  const empty = $derived(report.sitemaps.length === 0 && report.addresses === 0);
  const th = 'py-1.5 pr-3 text-xs font-medium whitespace-nowrap';
</script>

<div class="grid grid-cols-1 gap-6" data-gsc="indexing">
  {#if empty && !report.standing.lastSuccessAt}
    <GscNote standing={report.standing} empty {settings} />
  {:else}
    <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-indexing="status">
      <h3 class="font-medium">{m.insights_gsc_index_status()}</h3>
      <dl class="grid grid-cols-3 gap-4" data-testid="index-counts">
        {#each [{ key: 'indexed', label: m.insights_gsc_indexed(), value: report.indexed }, { key: 'not-indexed', label: m.insights_gsc_not_indexed(), value: report.notIndexed }, { key: 'unchecked', label: m.insights_gsc_unchecked(), value: report.unchecked }] as count (count.key)}
          <div class="rounded-md border px-3 py-2" data-count={count.key}>
            <dt class="text-muted-foreground text-xs">{count.label}</dt>
            <dd class="text-xl font-semibold tabular-nums">{count.value}</dd>
          </div>
        {/each}
      </dl>
      <p class="text-muted-foreground text-xs">
        {m.insights_gsc_index_about({ perDay: String(GSC_LIMITS.inspectionsPerDay) })}
      </p>
      {#if report.inspection && problems[report.inspection]}
        <p class="text-sm" role="status" data-testid="inspection-problem">
          {problems[report.inspection]!()}
        </p>
      {/if}
      {#if report.reasons.length > 0}
        <table class="w-full text-left text-sm">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="{th} w-full">{m.insights_gsc_reason()}</th>
              <th scope="col" class="py-1.5 text-right text-xs font-medium whitespace-nowrap">
                {m.insights_gsc_addresses()}
              </th>
            </tr>
          </thead>
          <tbody>
            {#each report.reasons as row (row.reason)}
              <tr class="border-b last:border-0" data-reason={row.reason}>
                <td class="py-1.5 pr-3">{reasons[row.reason]()}</td>
                <td class="py-1.5 text-right tabular-nums">{row.count}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
      {#if report.listed.length > 0}
        <div class="relative overflow-x-auto">
          <table class="w-full text-left text-sm">
            <thead>
              <tr class="text-muted-foreground border-b">
                <th scope="col" class="{th} w-full">{m.insights_health_address()}</th>
                <th scope="col" class={th}>{m.insights_gsc_reason()}</th>
                <th
                  scope="col"
                  class="hidden py-1.5 text-xs font-medium whitespace-nowrap sm:table-cell"
                >
                  {m.insights_gsc_last_crawl()}
                </th>
              </tr>
            </thead>
            <tbody>
              {#each report.listed as row (row.url)}
                <tr class="border-b last:border-0" data-not-indexed={row.path}>
                  <td class="max-w-0 truncate py-1.5 pr-3 font-mono text-xs" title={row.url}>
                    {row.path}
                  </td>
                  <td class="py-1.5 pr-3 whitespace-nowrap" title={row.coverageState ?? ''}>
                    {reasons[row.reason]()}
                  </td>
                  <td
                    class="text-muted-foreground hidden py-1.5 text-xs whitespace-nowrap sm:table-cell"
                  >
                    {row.lastCrawlAt ? formatDate(row.lastCrawlAt) : m.insights_gsc_never_crawled()}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if report.notIndexed > report.listed.length}
          <p class="text-muted-foreground text-xs">
            {m.insights_gsc_not_indexed_more({
              listed: String(report.listed.length),
              total: String(report.notIndexed),
            })}
          </p>
        {/if}
      {/if}
    </section>

    <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-indexing="sitemaps">
      <h3 class="font-medium">{m.insights_gsc_sitemaps()}</h3>
      {#if report.sitemaps.length === 0}
        <p class="text-sm" data-testid="sitemaps-none">{m.insights_gsc_sitemaps_none()}</p>
      {:else}
        <div class="relative overflow-x-auto">
          <table class="w-full text-left text-sm">
            <thead>
              <tr class="text-muted-foreground border-b">
                <th scope="col" class="{th} w-full">{m.insights_health_address()}</th>
                <th scope="col" class="{th} text-right">{m.insights_gsc_sitemap_submitted()}</th>
                <th scope="col" class="{th} text-right">{m.insights_gsc_sitemap_errors()}</th>
                <th scope="col" class="{th} text-right">{m.insights_gsc_sitemap_warnings()}</th>
                <th
                  scope="col"
                  class="hidden py-1.5 text-xs font-medium whitespace-nowrap sm:table-cell"
                >
                  {m.insights_gsc_sitemap_read()}
                </th>
              </tr>
            </thead>
            <tbody>
              {#each report.sitemaps as row (row.path)}
                <tr class="border-b last:border-0" data-sitemap={row.path}>
                  <td class="max-w-0 truncate py-1.5 pr-3 font-mono text-xs" title={row.path}>
                    {row.path}
                    {#if row.isPending}
                      <span class="text-muted-foreground font-sans">
                        ({m.insights_gsc_sitemap_pending()})
                      </span>
                    {/if}
                  </td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{row.submitted}</td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{row.errors}</td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{row.warnings}</td>
                  <td
                    class="text-muted-foreground hidden py-1.5 text-xs whitespace-nowrap sm:table-cell"
                  >
                    {row.lastDownloadedAt ? formatDate(row.lastDownloadedAt) : '–'}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
    <GscNote standing={report.standing} empty={false} {settings} />
  {/if}
</div>
