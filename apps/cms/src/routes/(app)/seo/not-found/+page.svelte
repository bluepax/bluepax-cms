<script lang="ts">
  import { page } from '$app/state';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { writtenPath } from '#lib/redirect-paths.ts';
  import { formatDate, selectClass } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const lastPage = $derived(Math.max(1, Math.ceil(data.list.total / data.list.pageSize)));
  const pageHref = (n: number) =>
    `/seo/not-found?${new URLSearchParams({ ...Object.fromEntries(page.url.searchParams), page: String(n) })}`;
  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };
</script>

<svelte:head>
  <title>{m.seo_not_found()} · {m.app_name()}</title>
</svelte:head>

<div class="grid max-w-5xl grid-cols-1 gap-4">
  <p class="text-muted-foreground text-sm">{m.seo_not_found_intro({ days: data.keptDays })}</p>
  <form method="GET" class="flex flex-wrap items-end gap-2" role="search">
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.seo_not_found_range()}</span>
      <select name="days" class="{selectClass} w-36" value={String(data.days)}>
        {#each data.ranges as days (days)}
          <option value={String(days)}>
            {days === 1 ? m.seo_today() : m.seo_days({ count: days })}
          </option>
        {/each}
      </select>
    </label>
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.seo_search()}</span>
      <Input type="search" name="q" value={data.q} class="w-56" />
    </label>
    <Button type="submit" variant="outline">{m.pages_filter()}</Button>
  </form>

  {#if data.list.overflow > 0}
    <p class="text-sm" role="status">{m.seo_not_found_overflow({ count: data.list.overflow })}</p>
  {/if}

  {#if data.list.items.length === 0}
    <p class="text-muted-foreground text-sm">{m.seo_not_found_none()}</p>
  {:else}
    <div class="rounded-md border">
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>{m.seo_not_found_path()}</Table.Head>
            <Table.Head class="text-end">{m.seo_not_found_hits()}</Table.Head>
            <Table.Head>{m.seo_not_found_last()}</Table.Head>
            <Table.Head>{m.seo_not_found_referrer()}</Table.Head>
            <Table.Head><span class="sr-only">{m.seo_redirects()}</span></Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each data.list.items as row (row.path)}
            <Table.Row>
              <Table.Cell class="max-w-72">
                <span class="block truncate font-mono text-xs" title={row.path}>{row.path}</span>
                {#if row.days > 1}
                  <span class="text-muted-foreground text-xs">
                    {m.seo_not_found_on_days({ count: row.days })}
                  </span>
                {/if}
              </Table.Cell>
              <Table.Cell class="text-end tabular-nums">{row.hits}</Table.Cell>
              <Table.Cell class="text-muted-foreground text-xs">
                {formatDate(row.lastSeenAt)}
              </Table.Cell>
              <Table.Cell class="max-w-48 text-xs">
                {#if row.lastReferrer}
                  <span class="block truncate" title={row.lastReferrer}>
                    {hostOf(row.lastReferrer)}
                  </span>
                {:else}
                  <span class="text-muted-foreground">—</span>
                {/if}
                {#if row.lastUserAgent}
                  <span class="text-muted-foreground block truncate" title={row.lastUserAgent}>
                    {row.lastUserAgent}
                  </span>
                {/if}
              </Table.Cell>
              <Table.Cell class="text-end">
                {#if row.redirect}
                  <a href="/seo/redirects/{row.redirect.id}">
                    <Badge variant="secondary">
                      {row.redirect.status === 410 ? '410' : `301 → ${row.redirect.to}`}
                    </Badge>
                  </a>
                {:else}
                  <Button
                    href="/seo/redirects/new?from={encodeURIComponent(writtenPath(row.path))}"
                    variant="outline"
                    size="sm"
                  >
                    {m.seo_not_found_add()}
                  </Button>
                {/if}
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    </div>
    <nav class="flex items-center gap-2 text-sm" aria-label={m.pages_pagination()}>
      <span class="text-muted-foreground">{m.seo_not_found_total({ count: data.list.total })}</span>
      {#if lastPage > 1}
        {#if data.list.page > 1}
          <a href={pageHref(data.list.page - 1)} class="link">{m.pages_previous()}</a>
        {/if}
        <span>{data.list.page} / {lastPage}</span>
        {#if data.list.page < lastPage}
          <a href={pageHref(data.list.page + 1)} class="link">{m.pages_next()}</a>
        {/if}
      {/if}
    </nav>
  {/if}
</div>
