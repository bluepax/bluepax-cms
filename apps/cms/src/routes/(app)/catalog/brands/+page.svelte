<script lang="ts">
  import PlusIcon from '@lucide/svelte/icons/plus';
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import CatalogNav from '../catalog-nav.svelte';
  import { definitionError, nameIn } from '../types/definitions.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.catalog_brands_title()} · {m.app_name()}</title>
</svelte:head>

<CatalogNav
  current="/catalog/brands"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>

{#if data.deleted && !form}
  <Alert.Root class="mb-6 max-w-4xl" role="status">
    <Alert.Description>{m.catalog_brands_deleted()}</Alert.Description>
  </Alert.Root>
{/if}
<Notice {form} errorText={(code) => definitionError(code, form)} />

<div class="mb-6 flex max-w-4xl flex-wrap items-start justify-between gap-4">
  <div class="grid gap-1.5">
    <h1 class="text-xl font-semibold">{m.catalog_brands_title()}</h1>
    <p class="text-muted-foreground text-sm">{m.catalog_brands_hint()}</p>
  </div>
  <a href="/catalog/brands/new" class={buttonVariants({ size: 'sm' })}>
    <PlusIcon class="size-4" />
    {m.catalog_brands_new()}
  </a>
</div>

<div class="grid max-w-4xl gap-6">
  <form method="POST" action="?/switch" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header><Card.Title>{m.catalog_brands_switch_title()}</Card.Title></Card.Header>
      <Card.Content class="grid gap-3">
        <div class="grid gap-1">
          <label class="flex items-center gap-2 text-sm">
            <input type="checkbox" name="brandsEnabled" checked={data.brandsEnabled} />
            {m.catalog_brands_switch()}
          </label>
          <p class="text-muted-foreground text-xs">{m.catalog_brands_switch_hint()}</p>
        </div>
        {#if !data.brandsEnabled}
          <p class="text-sm" role="status">{m.catalog_brands_switch_off()}</p>
        {/if}
        <div><Button type="submit" size="sm">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  {#if data.brands.length === 0}
    <p class="text-muted-foreground text-sm">{m.catalog_brands_none()}</p>
  {:else}
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head class="w-14 whitespace-nowrap">{m.catalog_brands_logo()}</Table.Head>
          <Table.Head>{m.catalog_dict_name()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_key()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_content()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.settings_sort_order()}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.brands as brand (brand.id)}
          <Table.Row>
            <Table.Cell>
              {#if brand.logoUrl}
                <img src={brand.logoUrl} alt="" class="size-8 rounded object-contain" />
              {/if}
            </Table.Cell>
            <Table.Cell>
              <a href="/catalog/brands/{brand.id}" class="font-medium hover:underline">
                {nameIn(brand.name, data.primaryLanguage)}
              </a>
            </Table.Cell>
            <Table.Cell class="font-mono text-xs">{brand.key}</Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              {m.catalog_brands_items({ count: brand.items })}
            </Table.Cell>
            <Table.Cell>{brand.sortOrder}</Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
</div>
