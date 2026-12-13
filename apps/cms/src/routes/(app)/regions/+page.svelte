<script lang="ts">
  import PlusIcon from '@lucide/svelte/icons/plus';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { localizedName } from '#lib/regions.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const text = (values: Record<string, string>) => localizedName(values, data.primaryLanguage);
  const relation = (key: string) => {
    const type = data.relationTypes.find((t) => t.key === key);
    return type ? localizedName(type.label, data.primaryLanguage) : key || '—';
  };
</script>

<svelte:head>
  <title>{m.regions_title()} · {m.app_name()}</title>
</svelte:head>

{#if data.deleted}
  <Alert.Root class="mb-6 max-w-4xl" role="status">
    <Alert.Description>
      {data.deleted === 'region' ? m.regions_region_deleted() : m.regions_office_deleted()}
    </Alert.Description>
  </Alert.Root>
{/if}

<div class="mb-6 flex max-w-4xl flex-wrap items-start justify-between gap-4">
  <div class="grid gap-1.5">
    <h1 class="text-xl font-semibold">{m.regions_title()}</h1>
    <p class="text-muted-foreground text-sm">{m.regions_hint()}</p>
  </div>
  <div class="flex gap-2">
    <a href="/regions/relation-types" class={buttonVariants({ size: 'sm', variant: 'outline' })}>
      {m.regions_relation_types()}
    </a>
    <a href="/regions/new" class={buttonVariants({ size: 'sm' })}>
      <PlusIcon class="size-4" />
      {m.regions_region_new()}
    </a>
  </div>
</div>

<div class="grid max-w-4xl gap-6">
  {#each data.regions as region (region.id)}
    <Card.Root>
      <Card.Header class="flex flex-row items-start justify-between gap-4">
        <Card.Title>
          <a href="/regions/{region.id}" class="hover:underline">{text(region.name)}</a>
        </Card.Title>
        <a
          href="/regions/offices/new?region={region.id}"
          class={buttonVariants({ size: 'sm', variant: 'outline' })}
        >
          <PlusIcon class="size-4" />
          {m.regions_office_new()}
        </a>
      </Card.Header>
      <Card.Content>
        {#if region.offices.length === 0}
          <p class="text-muted-foreground text-sm">{m.regions_offices_none()}</p>
        {:else}
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head>{m.regions_office_name()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.regions_office_city()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.regions_office_relation()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.regions_office_languages()}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each region.offices as office (office.id)}
                <Table.Row>
                  <Table.Cell>
                    <a href="/regions/offices/{office.id}" class="font-medium hover:underline">
                      {text(office.name)}
                    </a>
                  </Table.Cell>
                  <Table.Cell>
                    {[office.country, text(office.city)]
                      .filter((v) => v && v !== '—')
                      .join(' · ') || '—'}
                  </Table.Cell>
                  <Table.Cell>{relation(office.relationType)}</Table.Cell>
                  <Table.Cell class="font-mono text-xs">
                    {Object.keys(office.name).join(' ')}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        {/if}
      </Card.Content>
    </Card.Root>
  {:else}
    <p class="text-muted-foreground text-sm">{m.regions_none()}</p>
  {/each}
</div>
