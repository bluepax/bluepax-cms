<script lang="ts">
  import { page } from '$app/state';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { businessTypeName, INQUIRY_STATUS_TEXT, inquiryStatusClass } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDateIn, selectClass } from '#lib/ui.ts';
  import InquiriesNav from './inquiries-nav.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const lastPage = $derived(Math.max(Math.ceil(data.list.total / data.list.pageSize), 1));
  const pageHref = (n: number) =>
    `/inquiries?${new URLSearchParams({ ...Object.fromEntries(page.url.searchParams), page: String(n) })}`;
  const filtered = $derived(Object.values(data.filter).some(Boolean));
  /** The export takes the filters as they were applied, not what is typed but not yet sent. */
  const exportHref = $derived(
    `/inquiries/export?${new URLSearchParams({
      status: data.filter.status,
      type: data.filter.businessType,
      assignee: data.filter.assignee,
      from: data.filter.from,
      to: data.filter.to,
      q: data.filter.query,
    })}`,
  );
</script>

<svelte:head>
  <title>{m.nav_inquiries()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4 flex flex-wrap items-center justify-between gap-4">
  <h1 class="text-2xl font-semibold">{m.nav_inquiries()}</h1>
  {#if data.canExport && data.list.total > 0}
    <a
      href={exportHref}
      class={buttonVariants({ variant: 'outline', size: 'sm' })}
      download
      data-sveltekit-reload
    >
      <DownloadIcon class="size-4" />
      {m.inquiries_export()}
    </a>
  {/if}
</div>

<InquiriesNav
  current="/inquiries"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>

{#if page.url.searchParams.has('deleted')}
  <Alert.Root class="mb-4 max-w-3xl" role="status">
    <Alert.Description>{m.inquiries_deleted()}</Alert.Description>
  </Alert.Root>
{/if}

{#if data.failedPushes > 0}
  <Alert.Root class="mb-4 max-w-3xl" data-failed-pushes>
    <Alert.Description class="text-amber-700 dark:text-amber-400">
      {m.inquiries_push_failed_notice({ count: data.failedPushes })}
      <a href="/inquiries/webhooks?pushes=failed" class="underline">
        {m.inquiries_push_failed_link()}
      </a>
    </Alert.Description>
  </Alert.Root>
{/if}
{#if data.nobodyTold}
  <Alert.Root class="mb-4 max-w-3xl" data-nobody>
    <Alert.Description class="text-amber-700 dark:text-amber-400">
      {m.inquiries_routing_nobody()}
      {#if data.inquiriesNav.manage}
        <a href="/inquiries/routing" class="underline">{m.inquiries_routing_nobody_link()}</a>
      {:else}
        {m.inquiries_routing_nobody_ask()}
      {/if}
    </Alert.Description>
  </Alert.Root>
{/if}

<form method="GET" class="mb-4 flex flex-wrap items-end gap-3" role="search">
  <label class="grid gap-1 text-sm">
    <span class="font-medium">{m.inquiries_status()}</span>
    <select name="status" class="{selectClass} w-36" value={data.filter.status}>
      <option value="">{m.inquiries_status_not_spam()}</option>
      {#each Object.entries(INQUIRY_STATUS_TEXT) as [status, label] (status)}
        <option value={status}>{label()}</option>
      {/each}
      <option value="all">{m.inquiries_status_all()}</option>
    </select>
  </label>
  {#if data.businessTypes.length > 0}
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.inquiries_business_type()}</span>
      <select name="type" class="{selectClass} w-40" value={data.filter.businessType}>
        <option value="">{m.inquiries_any()}</option>
        {#each data.businessTypes as type (type.key)}
          <option value={type.key}>{type.name[data.primaryLanguage] ?? type.key}</option>
        {/each}
      </select>
    </label>
  {/if}
  <label class="grid gap-1 text-sm">
    <span class="font-medium">{m.inquiries_assignee()}</span>
    <select name="assignee" class="{selectClass} w-40" value={data.filter.assignee}>
      <option value="">{m.inquiries_any()}</option>
      <option value="none">{m.inquiries_assignee_none()}</option>
      {#each data.assignees as user (user.id)}
        <option value={user.id}>{user.name}</option>
      {/each}
    </select>
  </label>
  <label class="grid gap-1 text-sm">
    <span class="font-medium">{m.inquiries_from()}</span>
    <Input type="date" name="from" value={data.filter.from} class="w-40" />
  </label>
  <label class="grid gap-1 text-sm">
    <span class="font-medium">{m.inquiries_to()}</span>
    <Input type="date" name="to" value={data.filter.to} class="w-40" />
  </label>
  <label class="grid gap-1 text-sm">
    <span class="font-medium">{m.inquiries_search()}</span>
    <Input type="search" name="q" maxlength={200} value={data.filter.query} class="w-56" />
  </label>
  <Button type="submit" variant="outline">{m.pages_filter()}</Button>
  {#if filtered}
    <a href="/inquiries" class={buttonVariants({ variant: 'ghost' })}>{m.inquiries_clear()}</a>
  {/if}
</form>

{#if data.list.items.length === 0}
  <p class="text-muted-foreground text-sm">
    {filtered ? m.inquiries_none_filtered() : m.inquiries_none()}
  </p>
{:else}
  <p class="text-muted-foreground mb-2 text-sm">{m.inquiries_count({ count: data.list.total })}</p>
  <div class="rounded-md border">
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head class="whitespace-nowrap">{m.inquiries_received()}</Table.Head>
          <Table.Head>{m.inquiries_visitor()}</Table.Head>
          <Table.Head>{m.inquiries_message()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.inquiries_business_type()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.inquiries_status()}</Table.Head>
          <Table.Head class="whitespace-nowrap">{m.inquiries_assignee()}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.list.items as item (item.id)}
          <Table.Row>
            <Table.Cell class="text-muted-foreground text-xs whitespace-nowrap">
              {formatDateIn(item.createdAt, data.timeZone)}
            </Table.Cell>
            <Table.Cell class="max-w-56">
              <a
                href="/inquiries/{item.id}"
                class="block truncate font-medium hover:underline"
                dir="auto"
              >
                {item.name}
              </a>
              <span class="text-muted-foreground block truncate text-xs" dir="auto">
                {[item.company, item.email || item.phone].filter(Boolean).join(' · ')}
              </span>
            </Table.Cell>
            <Table.Cell class="max-w-80">
              <span class="block truncate text-sm" dir="auto">{item.excerpt}</span>
              <span class="text-muted-foreground font-mono text-xs">{item.locale}</span>
            </Table.Cell>
            <Table.Cell class="text-sm">
              {item.businessType
                ? businessTypeName(data.businessTypes, item.businessType, data.primaryLanguage)
                : '—'}
            </Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              <span class="rounded px-2 py-0.5 text-xs {inquiryStatusClass(item.status)}">
                {INQUIRY_STATUS_TEXT[item.status]()}
              </span>
              {#if item.unverified}
                <Badge variant="outline">{m.inquiries_unverified()}</Badge>
              {/if}
            </Table.Cell>
            <Table.Cell class="text-sm">{item.assignee ?? '—'}</Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  </div>
  {#if lastPage > 1}
    <nav class="mt-4 flex items-center gap-2 text-sm" aria-label={m.pages_pagination()}>
      {#if data.list.page > 1}
        <a href={pageHref(data.list.page - 1)} class="underline">{m.pages_previous()}</a>
      {/if}
      <span>{data.list.page} / {lastPage}</span>
      {#if data.list.page < lastPage}
        <a href={pageHref(data.list.page + 1)} class="underline">{m.pages_next()}</a>
      {/if}
    </nav>
  {/if}
{/if}
