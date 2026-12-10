<script lang="ts">
  import { Badge } from '#lib/components/ui/badge/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate } from '#lib/ui.ts';
  import { sitemapTypeLabel } from './seo-text.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.nav_seo()} · {m.app_name()}</title>
</svelte:head>

<div class="grid max-w-5xl grid-cols-1 gap-6 lg:grid-cols-2">
  <Card.Root class="lg:col-span-2">
    <Card.Header>
      <Card.Title>{m.seo_sitemap()}</Card.Title>
      <Card.Description>
        {m.seo_sitemap_hint()}
        <a href={data.sitemap.url} target="_blank" rel="noopener" class="font-mono underline">
          {data.sitemap.url}
        </a>
      </Card.Description>
    </Card.Header>
    <Card.Content>
      {#if data.sitemap.types.length === 0}
        <p class="text-muted-foreground text-sm">{m.seo_sitemap_empty()}</p>
      {:else}
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.Head>{m.seo_sitemap_type()}</Table.Head>
              <Table.Head class="text-end">{m.seo_sitemap_urls()}</Table.Head>
              <Table.Head class="text-end">{m.seo_sitemap_segments()}</Table.Head>
              <Table.Head>{m.seo_sitemap_modified()}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each data.sitemap.types as row (row.type)}
              <Table.Row>
                <Table.Cell>{sitemapTypeLabel(row.type)}</Table.Cell>
                <Table.Cell class="text-end tabular-nums">{row.count}</Table.Cell>
                <Table.Cell class="text-end tabular-nums">{row.segments}</Table.Cell>
                <Table.Cell class="text-muted-foreground text-sm">
                  {formatDate(row.lastModified)}
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
        <p class="text-muted-foreground mt-3 text-xs">
          {m.seo_sitemap_total({ count: data.sitemap.total })}
        </p>
      {/if}
      {#if !data.robots.index}
        <p class="text-destructive mt-3 text-sm" role="alert">{m.seo_robots_noindex_warning()}</p>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.seo_redirects()}</Card.Title>
      <Card.Description>{m.seo_redirects_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-3">
      <dl class="grid grid-cols-3 gap-3 text-center">
        <div>
          <dt class="text-muted-foreground text-xs">301</dt>
          <dd class="text-2xl font-semibold tabular-nums">{data.redirects.moved}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground text-xs">410</dt>
          <dd class="text-2xl font-semibold tabular-nums">{data.redirects.gone}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground text-xs">{m.seo_redirects_external()}</dt>
          <dd class="text-2xl font-semibold tabular-nums">{data.redirects.external}</dd>
        </div>
      </dl>
      <a href="/seo/redirects" class="text-sm underline">{m.seo_redirects_open()}</a>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.seo_not_found()}</Card.Title>
      <Card.Description>{m.seo_not_found_week({ count: data.notFound.total })}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-3">
      {#if data.notFound.top.length === 0}
        <p class="text-muted-foreground text-sm">{m.seo_not_found_none()}</p>
      {:else}
        <ul class="grid gap-1 text-sm">
          {#each data.notFound.top as row (row.path)}
            <li class="flex items-center justify-between gap-2">
              <span class="truncate font-mono text-xs" title={row.path}>{row.path}</span>
              <span class="flex items-center gap-2">
                {#if row.redirect}<Badge variant="secondary">
                    {m.seo_not_found_handled()}
                  </Badge>{/if}
                <span class="tabular-nums">{row.hits}</span>
              </span>
            </li>
          {/each}
        </ul>
      {/if}
      <a href="/seo/not-found" class="text-sm underline">{m.seo_not_found_open()}</a>
    </Card.Content>
  </Card.Root>

  <Card.Root class="lg:col-span-2">
    <Card.Header>
      <Card.Title>{m.seo_defaults()}</Card.Title>
      <Card.Description>{m.seo_defaults_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="flex flex-wrap items-center gap-2 text-sm">
      {#each data.defaults.languages as code (code)}
        <Badge variant={data.defaults.described.includes(code) ? 'secondary' : 'outline'}>
          {code}
          {data.defaults.described.includes(code) ? '✓' : '—'}
        </Badge>
      {/each}
      <Badge variant={data.defaults.image ? 'secondary' : 'outline'}>
        {data.defaults.image ? m.seo_defaults_image_set() : m.seo_defaults_image_missing()}
      </Badge>
      <a href="/seo/defaults" class="ms-auto underline">{m.seo_defaults_open()}</a>
    </Card.Content>
  </Card.Root>
</div>
