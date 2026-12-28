<script lang="ts">
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { businessTypeName, FIELD_TYPE_TEXT } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import InquiriesNav from '../inquiries-nav.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.inquiries_nav_fields()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4 flex flex-wrap items-center justify-between gap-4">
  <h1 class="text-2xl font-semibold">{m.inquiries_nav_fields()}</h1>
  <a href="/inquiries/fields/new" class={buttonVariants({ size: 'sm' })}>
    <PlusIcon class="size-4" />
    {m.inquiries_field_new()}
  </a>
</div>
<InquiriesNav
  current="/inquiries/fields"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>

{#if data.deleted}
  <Alert.Root class="mb-6 max-w-5xl" role="status">
    <Alert.Description>{m.inquiries_field_deleted()}</Alert.Description>
  </Alert.Root>
{/if}

<p class="text-muted-foreground mb-4 max-w-3xl text-sm">
  {m.inquiries_fields_hint()}
  <a href="/inquiries/settings" class="underline">{m.inquiries_fields_built_in_link()}</a>
</p>

<div class="max-w-5xl">
  {#if data.fields.length === 0}
    <p class="text-muted-foreground text-sm">{m.inquiries_fields_none()}</p>
  {:else}
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>{m.inquiries_name()}</Table.Head>
          <Table.Head>{m.inquiries_key()}</Table.Head>
          <Table.Head>{m.inquiries_field_type()}</Table.Head>
          <Table.Head>{m.inquiries_field_types()}</Table.Head>
          <Table.Head></Table.Head>
          <Table.Head></Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.fields as field, index (field.key)}
          <Table.Row>
            <Table.Cell>
              <a href="/inquiries/fields/{field.key}" class="font-medium hover:underline">
                {field.label[data.primaryLanguage] ?? field.key}
              </a>
            </Table.Cell>
            <Table.Cell class="font-mono text-xs">{field.key}</Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              {FIELD_TYPE_TEXT[field.type]?.() ?? field.type}
            </Table.Cell>
            <Table.Cell class="text-sm">
              {field.businessTypes
                .map((key) => businessTypeName(data.businessTypes, key, data.primaryLanguage))
                .join(m.list_separator()) || m.inquiries_field_types_all()}
            </Table.Cell>
            <Table.Cell>
              <div class="flex gap-1">
                {#if field.required}
                  <Badge variant="secondary">{m.inquiries_field_required()}</Badge>
                {/if}
                {#if !field.enabled}
                  <Badge variant="outline">{m.inquiries_field_off()}</Badge>
                {/if}
              </div>
            </Table.Cell>
            <Table.Cell>
              <form
                method="POST"
                action="?/move"
                {@attach enhance()}
                class="flex justify-end gap-1"
              >
                <input type="hidden" name="key" value={field.key} />
                <Button
                  type="submit"
                  name="direction"
                  value="up"
                  variant="outline"
                  size="icon"
                  disabled={index === 0}
                  aria-label={m.inquiries_move_up()}
                >
                  <ArrowUpIcon class="size-4" />
                </Button>
                <Button
                  type="submit"
                  name="direction"
                  value="down"
                  variant="outline"
                  size="icon"
                  disabled={index === data.fields.length - 1}
                  aria-label={m.inquiries_move_down()}
                >
                  <ArrowDownIcon class="size-4" />
                </Button>
              </form>
            </Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
</div>
