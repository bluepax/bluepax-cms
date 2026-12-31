<script lang="ts">
  import { shortDay } from '#lib/charts.ts';
  import ColumnChart from '#lib/components/charts/column-chart.svelte';
  import { panelsOf } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate } from '#lib/ui.ts';
  import ContentReport from './content-report.svelte';
  import Indexing from './indexing.svelte';
  import Opportunities from './opportunities.svelte';
  import Panel from './panel.svelte';
  import SearchPerformance from './search-performance.svelte';
  import Traffic from './traffic.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const kinds: Record<string, () => string> = {
    page: m.dashboard_kind_page,
    post: m.dashboard_kind_post,
    catalog_item: m.dashboard_kind_catalog_item,
  };
  // Every day of the range has its count already; the labels are the days themselves.
  const notFoundDays = $derived(data.notFound.daily.map((day) => day.day));
  const publishingDays = $derived(data.publishing.daily.map((day) => day.day));
  const redirectDays = $derived(data.redirectHits.daily.map((day) => day.day));
</script>

<svelte:head>
  <title>{m.insights_tab_seo()} · {m.nav_insights()} · {m.app_name()}</title>
</svelte:head>

<div class="grid grid-cols-1 gap-6 xl:grid-cols-2">
  {#each panelsOf('seo') as panel (panel.key)}
    {#if panel.key === 'search-performance'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <SearchPerformance
            report={data.search}
            days={data.days}
            defaultCountry={data.defaultCountry}
            settings={data.sourceSettings}
          />
        </Panel>
      </div>
    {:else if panel.key === 'opportunities'}
      <Panel {panel}>
        <Opportunities
          report={data.opportunities}
          settings={data.sourceSettings}
          topics={data.topics}
        />
      </Panel>
    {:else if panel.key === 'indexing'}
      <Panel {panel}>
        <Indexing report={data.indexing} settings={data.sourceSettings} />
      </Panel>
    {:else if panel.key === 'traffic'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <Traffic
            report={data.traffic}
            settings={data.sourceSettings}
            editable={data.postsEditable}
          />
        </Panel>
      </div>
    {:else if panel.key === 'technical-health'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-health="not-found">
              <div class="flex flex-wrap items-baseline justify-between gap-2">
                <h3 class="font-medium">{m.insights_health_not_found()}</h3>
                {#if data.notFoundLog}
                  <a href={data.notFoundLog} class="link text-sm">
                    {m.insights_health_not_found_log()}
                  </a>
                {/if}
              </div>
              <p class="text-muted-foreground text-sm" data-testid="not-found-summary">
                {m.insights_health_not_found_summary({
                  hits: String(data.notFound.hits),
                  paths: String(data.notFound.paths),
                })}
              </p>
              <ColumnChart
                title={m.insights_health_not_found_chart()}
                labels={notFoundDays}
                tick={shortDay}
                labelHeading={m.insights_day_utc()}
                series={[
                  {
                    name: m.insights_health_reports(),
                    values: data.notFound.hits > 0 ? data.notFound.daily.map((d) => d.count) : [],
                  },
                ]}
                empty={m.insights_health_not_found_empty()}
              />
              {#if data.notFound.top.length > 0}
                <table class="w-full text-left text-sm">
                  <thead>
                    <tr class="text-muted-foreground border-b">
                      <th scope="col" class="w-full py-1.5 pr-3 text-xs font-medium">
                        {m.insights_health_address()}
                      </th>
                      <th
                        scope="col"
                        class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                      >
                        {m.insights_health_reports()}
                      </th>
                      <th
                        scope="col"
                        class="hidden py-1.5 text-xs font-medium whitespace-nowrap sm:table-cell"
                      >
                        {m.insights_health_last_seen()}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each data.notFound.top as row (row.path)}
                      <tr class="border-b last:border-0">
                        <td class="max-w-0 py-1.5 pr-3">
                          <span class="block truncate font-mono text-xs" dir="ltr" title={row.path}>
                            {row.path}
                          </span>
                          {#if row.redirect}
                            <span class="text-muted-foreground text-xs">
                              {m.insights_health_redirected({
                                status: String(row.redirect.status),
                              })}
                            </span>
                          {/if}
                        </td>
                        <td class="py-1.5 pr-3 text-right tabular-nums">{row.hits}</td>
                        <td
                          class="text-muted-foreground hidden py-1.5 text-xs whitespace-nowrap sm:table-cell"
                        >
                          {formatDate(row.lastSeenAt)}
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              {/if}
            </section>

            <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-health="publishing">
              <h3 class="font-medium">{m.insights_health_publishing()}</h3>
              <p class="text-muted-foreground text-sm" data-testid="publishing-summary">
                {m.insights_health_publishing_summary({ count: String(data.publishing.total) })}
              </p>
              <ColumnChart
                title={m.insights_health_publishing_chart()}
                labels={publishingDays}
                tick={shortDay}
                labelHeading={m.insights_day()}
                series={[
                  {
                    name: m.insights_health_publications(),
                    values:
                      data.publishing.total > 0 ? data.publishing.daily.map((d) => d.count) : [],
                  },
                ]}
                empty={m.insights_health_publishing_empty()}
              />
              {#if data.publishing.latest.length > 0}
                <ul class="grid grid-cols-1 divide-y text-sm">
                  {#each data.publishing.latest as entry (`${entry.kind}/${entry.id}/${entry.locale}`)}
                    <li class="min-w-0 py-1.5">
                      {#if entry.href}
                        <a
                          href={entry.href}
                          class="line-clamp-2 underline-offset-4 hover:underline"
                          lang={entry.locale}
                          dir={entry.dir}
                          title={entry.title}
                        >
                          {entry.title || m.dashboard_untitled()}
                        </a>
                      {:else}
                        <span class="line-clamp-2" lang={entry.locale} dir={entry.dir}>
                          {entry.title || m.dashboard_untitled()}
                        </span>
                      {/if}
                      <span class="text-muted-foreground text-xs">
                        {kinds[entry.kind]?.() ?? entry.kind} · {entry.locale} · {formatDate(
                          entry.at,
                        )}
                      </span>
                    </li>
                  {/each}
                </ul>
              {/if}
            </section>
          </div>
          <section
            class="grid min-w-0 grid-cols-1 content-start gap-3 border-t pt-6"
            data-health="redirect-hits"
          >
            <div class="flex flex-wrap items-baseline justify-between gap-2">
              <h3 class="font-medium">{m.insights_health_redirect_hits()}</h3>
              {#if data.redirectTable}
                <a href={data.redirectTable} class="link text-sm">
                  {m.insights_health_redirect_table()}
                </a>
              {/if}
            </div>
            <p class="text-muted-foreground text-sm" data-testid="redirect-hits-summary">
              {m.insights_health_redirect_hits_summary({
                hits: String(data.redirectHits.hits),
                rules: String(data.redirectHits.rules),
                never: String(data.redirectHits.neverHit),
              })}
            </p>
            <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
              <div class="min-w-0">
                <ColumnChart
                  title={m.insights_health_redirect_hits_chart()}
                  labels={redirectDays}
                  tick={shortDay}
                  labelHeading={m.insights_day_utc()}
                  series={[
                    {
                      name: m.insights_health_hits(),
                      values:
                        data.redirectHits.hits > 0
                          ? data.redirectHits.daily.map((d) => d.count)
                          : [],
                    },
                  ]}
                  empty={m.insights_health_redirect_hits_empty()}
                />
              </div>
              {#if data.redirectHits.top.length > 0}
                <table class="w-full self-start text-left text-sm">
                  <thead>
                    <tr class="text-muted-foreground border-b">
                      <th scope="col" class="w-full py-1.5 pr-3 text-xs font-medium">
                        {m.insights_health_rule()}
                      </th>
                      <th
                        scope="col"
                        class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                      >
                        {m.insights_health_hits()}
                      </th>
                      <th
                        scope="col"
                        class="hidden py-1.5 text-xs font-medium whitespace-nowrap sm:table-cell"
                      >
                        {m.insights_health_last_seen()}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each data.redirectHits.top as row (row.path)}
                      <tr class="border-b last:border-0">
                        <td class="max-w-0 py-1.5 pr-3">
                          <span class="block truncate font-mono text-xs" dir="ltr" title={row.path}>
                            {row.path}
                          </span>
                          <span
                            class="text-muted-foreground block truncate font-mono text-xs"
                            dir="ltr"
                            title={row.redirect?.to ?? ''}
                          >
                            {#if row.redirect}
                              → {row.redirect.to}
                            {:else}
                              {m.insights_health_rule_gone()}
                            {/if}
                          </span>
                        </td>
                        <td class="py-1.5 pr-3 text-right tabular-nums">{row.hits}</td>
                        <td
                          class="text-muted-foreground hidden py-1.5 text-xs whitespace-nowrap sm:table-cell"
                        >
                          {formatDate(row.lastHitAt)}
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              {/if}
            </div>
          </section>
        </Panel>
      </div>
    {:else if panel.key === 'content-audit'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <ContentReport report={data.content} panel="audit" scan={form?.scan} />
        </Panel>
      </div>
    {:else}
      <Panel {panel} />
    {/if}
  {/each}
</div>
