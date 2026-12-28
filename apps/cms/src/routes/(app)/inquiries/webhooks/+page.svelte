<script lang="ts">
  import PlusIcon from '@lucide/svelte/icons/plus';
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import {
    inquiriesReason,
    pushErrorText,
    WEBHOOK_LIMIT,
    WEBHOOK_TEMPLATE_TEXT,
  } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDateIn } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import InquiriesNav from '../inquiries-nav.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const result = $derived(form as { saved?: string; result?: unknown } | null | undefined);
  const notice = $derived(form ?? (data.deleted ? { saved: 'deleted' } : null));
  const texts = $derived({
    deleted: m.inquiries_webhook_deleted(),
    resend: m.inquiries_push_resent(),
    resendAll:
      result?.saved === 'resendAll'
        ? m.inquiries_push_resent_all({ count: result.result as number })
        : '',
  });

  const states: Record<string, () => string> = {
    pending: m.api_delivery_pending,
    retrying: m.api_delivery_retrying,
    delivered: m.api_delivery_delivered,
    failed: m.api_delivery_failed,
  };
  const variant = (state: string) =>
    state === 'delivered' ? 'secondary' : state === 'failed' ? 'destructive' : 'outline';
  const when = (value: Date) => formatDateIn(value, data.timeZone);
  const pageHref = (n: number) =>
    `?${new URLSearchParams({ ...Object.fromEntries(page.url.searchParams), page: String(n) })}`;
</script>

<svelte:head>
  <title>{m.inquiries_nav_webhooks()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4 flex flex-wrap items-center justify-between gap-4">
  <h1 class="text-2xl font-semibold">{m.inquiries_nav_webhooks()}</h1>
  {#if !data.full}
    <a href="/inquiries/webhooks/new" class={buttonVariants({ size: 'sm' })}>
      <PlusIcon class="size-4" />
      {m.inquiries_webhooks_new()}
    </a>
  {/if}
</div>
<InquiriesNav
  current="/inquiries/webhooks"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>

<Notice form={notice} {texts} reasonText={inquiriesReason} />

<p class="text-muted-foreground mb-4 max-w-3xl text-sm">
  {m.inquiries_webhooks_hint({ max: WEBHOOK_LIMIT })}
</p>

<div class="mb-8 max-w-5xl">
  {#if data.webhooks.length === 0}
    <p class="text-muted-foreground text-sm">{m.inquiries_webhooks_none()}</p>
  {:else}
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>{m.inquiries_webhook_name()}</Table.Head>
          <Table.Head>{m.inquiries_webhook_template()}</Table.Head>
          <Table.Head>{m.inquiries_webhook_url()}</Table.Head>
          <Table.Head>{m.inquiries_webhook_last()}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.webhooks as webhook (webhook.id)}
          <Table.Row>
            <Table.Cell class="whitespace-normal">
              <a href="/inquiries/webhooks/{webhook.id}" class="font-medium hover:underline">
                {webhook.name}
              </a>
              {#if !webhook.enabled}
                <Badge variant="outline" class="ml-2">{m.inquiries_webhook_off()}</Badge>
              {/if}
            </Table.Cell>
            <Table.Cell class="whitespace-nowrap">
              {WEBHOOK_TEMPLATE_TEXT[webhook.template]()}
            </Table.Cell>
            <Table.Cell><code class="font-mono text-xs">{webhook.urlHint}</code></Table.Cell>
            <Table.Cell class="whitespace-normal">
              {#if webhook.last}
                <Badge variant={variant(webhook.last.status)}>
                  {states[webhook.last.status]?.()}
                </Badge>
                <span class="text-muted-foreground text-xs">{when(webhook.last.at)}</span>
                {#if webhook.last.error}
                  <span class="text-muted-foreground block text-xs">
                    {pushErrorText(webhook.last.error)}
                  </span>
                {/if}
              {:else}
                <span class="text-muted-foreground text-sm">{m.inquiries_webhook_never()}</span>
              {/if}
            </Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
</div>

<Card.Root class="max-w-5xl">
  <Card.Header>
    <Card.Title>{m.inquiries_pushes()}</Card.Title>
    <Card.Description>{m.inquiries_pushes_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <nav class="flex gap-4 text-sm" aria-label={m.inquiries_pushes()}>
        <a
          href="?"
          class={data.failedOnly ? 'text-muted-foreground' : 'font-medium underline'}
          aria-current={data.failedOnly ? undefined : 'page'}
        >
          {m.inquiries_pushes_all()}
        </a>
        <a
          href="?pushes=failed"
          class={data.failedOnly ? 'font-medium underline' : 'text-muted-foreground'}
          aria-current={data.failedOnly ? 'page' : undefined}
        >
          {m.inquiries_pushes_failed_only()}
        </a>
      </nav>
      <form
        method="POST"
        action="?/resendAll"
        {@attach enhance()}
        title={m.inquiries_push_resend_all_hint()}
      >
        <Button type="submit" variant="outline" size="sm">{m.inquiries_push_resend_all()}</Button>
      </form>
    </div>
    {#if data.pushes.rows.length === 0}
      <p class="text-muted-foreground text-sm">{m.inquiries_pushes_none()}</p>
    {:else}
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>{m.inquiries_push_target()}</Table.Head>
            <Table.Head>{m.inquiries_push_inquiry()}</Table.Head>
            <Table.Head>{m.api_delivery_status()}</Table.Head>
            <Table.Head class="text-right">{m.api_delivery_attempts()}</Table.Head>
            <Table.Head>{m.inquiries_push_reason()}</Table.Head>
            <Table.Head>{m.api_delivery_time()}</Table.Head>
            <Table.Head></Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each data.pushes.rows as push (push.id)}
            <Table.Row data-push={push.id}>
              <Table.Cell class="whitespace-normal">
                {push.webhookName}
                <span class="text-muted-foreground block text-xs">
                  {WEBHOOK_TEMPLATE_TEXT[push.template]()}
                </span>
              </Table.Cell>
              <Table.Cell class="whitespace-nowrap">
                {#if push.kind === 'test'}
                  <span class="text-muted-foreground">{m.inquiries_push_is_test()}</span>
                {:else if push.inquiryId}
                  <a href="/inquiries/{push.inquiryId}" class="font-mono text-xs underline">
                    {push.inquiryId.slice(0, 8)}
                  </a>
                {:else}
                  <span class="text-muted-foreground">{m.inquiries_push_inquiry_gone()}</span>
                {/if}
              </Table.Cell>
              <Table.Cell>
                <Badge variant={variant(push.state)}>{states[push.state]?.()}</Badge>
              </Table.Cell>
              <Table.Cell class="text-right tabular-nums">{push.attemptCount}</Table.Cell>
              <Table.Cell class="max-w-64 text-xs whitespace-normal">
                {#if push.error}
                  {pushErrorText(push.error)}{#if push.responseStatus}
                    (HTTP {push.responseStatus}){/if}
                  {#if push.errorDetail}
                    <code class="text-muted-foreground block break-all">{push.errorDetail}</code>
                  {/if}
                {/if}
              </Table.Cell>
              <Table.Cell class="text-muted-foreground text-xs whitespace-nowrap">
                {when(push.createdAt)}
              </Table.Cell>
              <Table.Cell>
                {#if push.resendable}
                  <form
                    method="POST"
                    action="?/resend"
                    {@attach enhance()}
                    class="flex justify-end"
                  >
                    <input type="hidden" name="id" value={push.id} />
                    <Button type="submit" variant="outline" size="sm">
                      {m.api_delivery_resend()}
                    </Button>
                  </form>
                {/if}
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
      {#if data.pushes.pages > 1}
        <nav class="flex items-center gap-2 text-sm" aria-label={m.pages_pagination()}>
          {#if data.pushes.page > 1}
            <a href={pageHref(data.pushes.page - 1)} class="underline">{m.pages_previous()}</a>
          {/if}
          <span>{data.pushes.page} / {data.pushes.pages}</span>
          {#if data.pushes.page < data.pushes.pages}
            <a href={pageHref(data.pushes.page + 1)} class="underline">{m.pages_next()}</a>
          {/if}
        </nav>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>
