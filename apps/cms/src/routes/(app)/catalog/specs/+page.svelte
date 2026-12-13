<script lang="ts">
  import PlusIcon from '@lucide/svelte/icons/plus';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import CatalogNav from '../catalog-nav.svelte';
  import { nameIn } from '../types/definitions.ts';
  import { specTypeName } from './spec-text.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const scopeText = (scope: { types: string[]; categories: string[] }) =>
    [
      scope.types.length > 0 ? m.catalog_specs_scope_types({ count: scope.types.length }) : '',
      scope.categories.length > 0
        ? m.catalog_specs_scope_categories({ count: scope.categories.length })
        : '',
    ]
      .filter(Boolean)
      .join(' · ') || m.catalog_specs_scope_empty();
</script>

<svelte:head>
  <title>{m.catalog_specs_title()} · {m.app_name()}</title>
</svelte:head>

<CatalogNav
  current="/catalog/specs"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>

{#if data.deleted}
  <Alert.Root class="mb-6 max-w-5xl" role="status">
    <Alert.Description>{m.catalog_specs_deleted()}</Alert.Description>
  </Alert.Root>
{/if}

<div class="mb-6 flex max-w-5xl flex-wrap items-start justify-between gap-4">
  <div class="grid gap-1.5">
    <h1 class="text-xl font-semibold">{m.catalog_specs_title()}</h1>
    <p class="text-muted-foreground text-sm">{m.catalog_specs_hint()}</p>
  </div>
  <a href="/catalog/specs/new" class={buttonVariants({ size: 'sm' })}>
    <PlusIcon class="size-4" />
    {m.catalog_specs_new()}
  </a>
</div>

<div class="max-w-5xl">
  {#if data.specs.length === 0}
    <p class="text-muted-foreground text-sm">{m.catalog_specs_none()}</p>
  {:else}
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>{m.catalog_dict_name()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_key()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_specs_type()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_specs_scope()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.catalog_dict_status()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.settings_sort_order()}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.specs as spec (spec.id)}
          <Table.Row>
            <Table.Cell>
              <a href="/catalog/specs/{spec.id}" class="font-medium hover:underline">
                {nameIn(spec.name, data.primaryLanguage)}
              </a>
              {#if spec.unit}
                <span class="text-muted-foreground text-xs">({spec.unit})</span>
              {/if}
            </Table.Cell>
            <Table.Cell class="font-mono text-xs">{spec.key}</Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              {specTypeName(spec.type)}
              {#if spec.type === 'enum'}
                <span class="text-muted-foreground text-xs">
                  · {m.catalog_specs_options_count({ count: spec.options })}
                </span>
              {/if}
            </Table.Cell>
            <Table.Cell class="whitespace-nowrap">{scopeText(spec.scope)}</Table.Cell>
            <Table.Cell>
              <div class="flex flex-wrap gap-1">
                {#if spec.multiple}
                  <Badge variant="outline">{m.catalog_specs_multiple()}</Badge>
                {/if}
                {#if spec.filterable}
                  <Badge variant="secondary">{m.catalog_specs_filterable()}</Badge>
                {/if}
                {#if spec.onCard}
                  <Badge variant="secondary">{m.catalog_specs_on_card()}</Badge>
                {/if}
              </div>
            </Table.Cell>
            <Table.Cell>{spec.sortOrder}</Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
</div>
