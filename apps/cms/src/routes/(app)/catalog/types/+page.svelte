<script lang="ts">
  import PlusIcon from '@lucide/svelte/icons/plus';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import CatalogNav from '../catalog-nav.svelte';
  import { nameIn } from './definitions.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.catalog_types_title()} · {m.app_name()}</title>
</svelte:head>

<CatalogNav
  current="/catalog/types"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>

{#if data.deleted}
  <Alert.Root class="mb-6 max-w-4xl" role="status">
    <Alert.Description>{m.catalog_types_deleted()}</Alert.Description>
  </Alert.Root>
{/if}

<div class="mb-6 flex max-w-4xl flex-wrap items-start justify-between gap-4">
  <div class="grid gap-1.5">
    <h1 class="text-xl font-semibold">{m.catalog_types_title()}</h1>
    <p class="text-muted-foreground text-sm">{m.catalog_types_hint()}</p>
  </div>
  <a href="/catalog/types/new" class={buttonVariants({ size: 'sm' })}>
    <PlusIcon class="size-4" />
    {m.catalog_types_new()}
  </a>
</div>

<div class="max-w-4xl">
  {#if data.types.length === 0}
    <p class="text-muted-foreground text-sm">{m.catalog_types_none()}</p>
  {:else}
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>{m.catalog_dict_name()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_key()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_status()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_content()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.settings_sort_order()}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.types as type (type.id)}
          <Table.Row>
            <Table.Cell>
              <a href="/catalog/types/{type.id}" class="font-medium hover:underline">
                {nameIn(type.name, data.primaryLanguage)}
              </a>
            </Table.Cell>
            <Table.Cell class="font-mono text-xs">{type.key}</Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              <Badge variant={type.enabled ? 'secondary' : 'outline'}>
                {type.enabled ? m.catalog_dict_enabled() : m.catalog_dict_disabled()}
              </Badge>
            </Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              {m.catalog_types_categories({ count: type.categories })} ·
              {m.catalog_types_items({ count: type.items })}
            </Table.Cell>
            <Table.Cell>{type.sortOrder}</Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
</div>
