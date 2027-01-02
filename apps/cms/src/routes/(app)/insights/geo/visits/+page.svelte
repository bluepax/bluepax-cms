<script lang="ts">
  import { page } from '$app/state';
  import BackLink from '#lib/components/back-link.svelte';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate, selectClass } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const reason = (code: string) => messages[`insights_visit_reason_${code}`]?.() ?? code;
  const lastPage = $derived(Math.max(1, Math.ceil(data.list.total / data.list.pageSize)));
  // Built by hand: the address keeps the filters and changes the page.
  const pageHref = (n: number) => {
    const parts = [
      data.filter.crawler ? `crawler=${encodeURIComponent(data.filter.crawler)}` : '',
      data.filter.verified ? `verified=${data.filter.verified}` : '',
      n > 1 ? `page=${n}` : '',
    ].filter(Boolean);
    return parts.length > 0 ? `${page.url.pathname}?${parts.join('&')}` : page.url.pathname;
  };
  const th = 'py-2 pr-3 text-xs font-medium whitespace-nowrap';
</script>

<svelte:head>
  <title>{m.insights_visits()} · {m.nav_insights()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/insights/geo" label={m.insights_panel_ai_crawlers_title()} class="mb-4" />

<Card.Root class="min-w-0">
  <Card.Header>
    <Card.Title>{m.insights_visits()}</Card.Title>
    <Card.Description>
      {m.insights_visits_hint({ days: String(data.keepDays), perDay: String(data.perDay) })}
    </Card.Description>
  </Card.Header>
  <Card.Content class="grid grid-cols-1 gap-4">
    <form method="GET" class="flex flex-wrap items-end gap-3 text-sm">
      <label class="grid gap-1">
        <span class="text-muted-foreground text-xs">{m.insights_crawlers_crawler()}</span>
        <select name="crawler" class="{selectClass} min-w-40" value={data.filter.crawler}>
          <option value="">{m.insights_visits_all()}</option>
          {#each data.list.crawlers as crawler (crawler)}
            <option value={crawler}>{crawler}</option>
          {/each}
        </select>
      </label>
      <label class="grid gap-1">
        <span class="text-muted-foreground text-xs">{m.insights_visits_result()}</span>
        <select name="verified" class="{selectClass} min-w-32" value={data.filter.verified}>
          <option value="">{m.insights_visits_all()}</option>
          <option value="yes">{m.insights_crawlers_verified()}</option>
          <option value="no">{m.insights_crawlers_unverified()}</option>
        </select>
      </label>
      <Button type="submit" variant="outline">{m.insights_visits_filter()}</Button>
    </form>

    {#if data.list.items.length === 0}
      <p class="text-muted-foreground text-sm" data-testid="visits-empty">
        {m.insights_visits_empty()}
      </p>
    {:else}
      <div class="relative overflow-x-auto">
        <table class="w-full min-w-[52rem] text-left text-sm" data-testid="visits">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class={th}>{m.insights_visits_time()}</th>
              <th scope="col" class={th}>{m.insights_crawlers_crawler()}</th>
              <th scope="col" class="{th} w-full">{m.insights_health_address()}</th>
              <th scope="col" class="{th} text-right">{m.insights_crawlers_status()}</th>
              <th scope="col" class={th}>{m.insights_visits_ip()}</th>
              <th scope="col" class="py-2 text-xs font-medium whitespace-nowrap">
                {m.insights_visits_result()}
              </th>
            </tr>
          </thead>
          <tbody>
            {#each data.list.items as visit (visit.id)}
              <tr class="border-b align-top last:border-0">
                <td class="text-muted-foreground py-2 pr-3 text-xs whitespace-nowrap">
                  {formatDate(visit.at)}
                </td>
                <td class="py-2 pr-3 font-mono text-xs whitespace-nowrap">{visit.crawler}</td>
                <td class="max-w-0 py-2 pr-3">
                  <span class="block truncate font-mono text-xs" dir="ltr" title={visit.path}>
                    {visit.path}
                  </span>
                  <span
                    class="text-muted-foreground block truncate text-xs"
                    dir="ltr"
                    title={visit.userAgent}
                  >
                    {visit.userAgent}
                  </span>
                </td>
                <td class="py-2 pr-3 text-right tabular-nums">{visit.status}</td>
                <td class="py-2 pr-3 font-mono text-xs whitespace-nowrap" dir="ltr">
                  {visit.ip ?? '—'}
                </td>
                <td class="min-w-48 py-2 text-xs" data-reason={visit.reason}>
                  <Badge variant={visit.verified ? 'success' : 'neutral'}>
                    {visit.verified
                      ? m.insights_crawlers_verified()
                      : m.insights_crawlers_unverified()}
                  </Badge>
                  <span class="text-muted-foreground mt-1 block whitespace-normal">
                    {reason(visit.reason)}
                  </span>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-3 text-sm">
        <span class="text-muted-foreground">
          {m.insights_visits_count({
            count: `${data.list.total}${data.list.more ? '+' : ''}`,
          })}
        </span>
        {#if lastPage > 1}
          <div class="flex items-center gap-2">
            {#if data.list.page > 1}
              <Button href={pageHref(data.list.page - 1)} variant="outline" size="sm">
                {m.pages_previous()}
              </Button>
            {/if}
            <span class="text-muted-foreground">{data.list.page} / {lastPage}</span>
            {#if data.list.page < lastPage}
              <Button href={pageHref(data.list.page + 1)} variant="outline" size="sm">
                {m.pages_next()}
              </Button>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </Card.Content>
</Card.Root>
