<script lang="ts">
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { businessTypeName, countryName, INQUIRY_STATUS_TEXT } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import InquiriesNav from '../inquiries-nav.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  type Tally = { key: string; n: number };

  const share = (n: number) =>
    data.stats.total > 0 ? `${Math.round((n / data.stats.total) * 100)}%` : '—';
  /** A source page without its host, which is the site's own nearly always. */
  const path = (url: string) => {
    try {
      const { pathname } = new URL(url);
      return decodeURI(pathname);
    } catch {
      return url;
    }
  };
  const tables = $derived<{ title: string; rows: Tally[]; name: (key: string) => string }[]>([
    {
      title: m.inquiries_stats_source(),
      rows: data.stats.bySource,
      name: (key) => key || m.inquiries_stats_direct(),
    },
    {
      title: m.inquiries_stats_page(),
      rows: data.stats.byPage,
      name: (key) => (key ? path(key) : m.inquiries_stats_unknown()),
    },
    {
      title: m.inquiries_business_type(),
      rows: data.stats.byBusinessType,
      name: (key) =>
        key
          ? businessTypeName(data.businessTypes, key, data.primaryLanguage)
          : m.inquiries_stats_unknown(),
    },
    {
      title: m.inquiries_country(),
      rows: data.stats.byCountry,
      name: (key) => (key ? countryName(key) : m.inquiries_stats_unknown()),
    },
    { title: m.inquiries_language(), rows: data.stats.byLocale, name: (key) => key },
    {
      title: m.inquiries_item(),
      rows: data.stats.byItem,
      name: (key) => key || m.inquiries_stats_no_item(),
    },
  ]);
</script>

<svelte:head>
  <title>{m.inquiries_nav_stats()} · {m.nav_inquiries()} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 text-2xl font-semibold">{m.inquiries_nav_stats()}</h1>
<InquiriesNav
  current="/inquiries/stats"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>

<nav class="mb-6 flex flex-wrap gap-4 text-sm" aria-label={m.inquiries_stats_range()}>
  {#each [...data.ranges, null] as days (days)}
    <a
      href="?days={days ?? 'all'}"
      class={data.days === days ? 'font-medium underline' : 'text-muted-foreground'}
      aria-current={data.days === days ? 'page' : undefined}
    >
      {days === null ? m.inquiries_stats_all_time() : m.inquiries_stats_days({ count: days })}
    </a>
  {/each}
</nav>

<dl class="mb-6 grid max-w-5xl grid-cols-2 gap-4 sm:grid-cols-5">
  <div class="rounded-md border p-4">
    <dt class="text-muted-foreground text-sm">{m.inquiries_stats_total()}</dt>
    <dd class="text-2xl font-semibold tabular-nums">{data.stats.total}</dd>
  </div>
  {#each Object.entries(INQUIRY_STATUS_TEXT) as [status, label] (status)}
    <div class="rounded-md border p-4">
      <dt class="text-muted-foreground text-sm">{label()}</dt>
      <dd class="text-2xl font-semibold tabular-nums">
        {data.stats.byStatus[status as keyof typeof data.stats.byStatus]}
      </dd>
    </div>
  {/each}
</dl>
<p class="text-muted-foreground mb-6 text-sm">{m.inquiries_stats_hint()}</p>

{#if data.stats.total > 0}
  <div class="grid max-w-5xl items-start gap-6 md:grid-cols-2">
    {#each tables as table (table.title)}
      <Card.Root>
        <Card.Header><Card.Title>{table.title}</Card.Title></Card.Header>
        <Card.Content>
          <Table.Root aria-label={table.title}>
            <Table.Body>
              {#each table.rows as row (row.key)}
                <Table.Row>
                  <Table.Cell class="max-w-64 truncate" dir="auto" title={row.key}>
                    {table.name(row.key)}
                  </Table.Cell>
                  <Table.Cell class="w-16 text-right tabular-nums">{row.n}</Table.Cell>
                  <Table.Cell class="text-muted-foreground w-16 text-right tabular-nums">
                    {share(row.n)}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </Card.Content>
      </Card.Root>
    {/each}
  </div>
{/if}
