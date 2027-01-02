<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { formatDate } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const delivery = $derived(data.delivery);

  const states: Record<string, () => string> = {
    pending: m.api_delivery_pending,
    retrying: m.api_delivery_retrying,
    delivered: m.api_delivery_delivered,
    failed: m.api_delivery_failed,
  };
  const errors: Record<string, () => string> = {
    not_configured: m.api_delivery_error_not_configured,
    invalid_url: m.api_delivery_error_invalid_url,
    address_not_allowed: m.api_delivery_error_address_not_allowed,
    dns_failed: m.api_delivery_error_dns_failed,
    connection_failed: m.api_delivery_error_connection_failed,
    tls_failed: m.api_delivery_error_tls_failed,
    timeout: m.api_delivery_error_timeout,
    redirect: m.api_delivery_error_redirect,
    gone: m.api_delivery_error_gone,
    http_status: m.api_delivery_error_http_status,
    abandoned: m.api_delivery_error_abandoned,
  };
  const errorLabel = (code: string | null) => (code ? (errors[code]?.() ?? code) : '—');
  const variant = (state: string) =>
    state === 'delivered' ? 'success' : state === 'failed' ? 'destructive' : 'warning';
  const notice = $derived.by(() => {
    const reason = (form as { reason?: string } | null)?.reason;
    if (reason === 'not_configured') return m.api_webhook_not_configured();
    if (reason === 'in_progress') return m.api_webhook_in_progress();
    return null;
  });

  resultToast(
    () => form,
    () => (notice ? { error: true, text: notice } : null),
  );
</script>

<svelte:head>
  <title>{m.api_delivery_title()} · {m.nav_api()} · {m.app_name()}</title>
</svelte:head>

<!-- Back to a list that has this delivery: the default one has only the failed. -->
<BackLink
  href={delivery.state === 'failed' ? '/integration' : '/integration?deliveries=all'}
  label={m.api_delivery_back()}
  class="mb-4"
/>
<h1 class="mb-6 flex items-center gap-3 page-title">
  {m.api_delivery_title()}
  <Badge variant={variant(delivery.state)}>{states[delivery.state]?.() ?? delivery.state}</Badge>
</h1>

<div class="grid max-w-3xl gap-6">
  <Card.Root>
    <Card.Content class="grid gap-4">
      <dl class="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
        <dt class="text-muted-foreground">{m.api_delivery_event()}</dt>
        <dd><code class="font-mono text-xs">{delivery.event}</code></dd>
        <dt class="text-muted-foreground">{m.api_delivery_id()}</dt>
        <dd><code class="font-mono text-xs break-all">{delivery.id}</code></dd>
        <dt class="text-muted-foreground">{m.api_delivery_created()}</dt>
        <dd>{formatDate(delivery.createdAt)}</dd>
        {#if delivery.createdByName}
          <dt class="text-muted-foreground">{m.api_delivery_created_by()}</dt>
          <dd>{delivery.createdByName}</dd>
        {/if}
        {#if delivery.resendOf}
          <dt class="text-muted-foreground">{m.api_delivery_resend_of()}</dt>
          <dd>
            <a class="link font-mono text-xs" href="/integration/webhooks/{delivery.resendOf}">
              {delivery.resendOf}
            </a>
          </dd>
        {/if}
        <dt class="text-muted-foreground">{m.api_delivery_attempts()}</dt>
        <dd class="tabular-nums">{delivery.attemptCount}</dd>
        <dt class="text-muted-foreground">{m.api_delivery_error()}</dt>
        <dd>{errorLabel(delivery.error)}</dd>
      </dl>
      {#if delivery.state === 'delivered' || delivery.state === 'failed'}
        <form method="POST" action="?/resend" {@attach enhance()}>
          <Button type="submit" variant="outline">{m.api_delivery_resend()}</Button>
        </form>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.api_delivery_attempt_list()}</Card.Title>
    </Card.Header>
    <Card.Content>
      {#if delivery.attempts.length === 0}
        <p class="text-muted-foreground text-sm">{m.api_delivery_no_attempts()}</p>
      {:else}
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.Head></Table.Head>
              <Table.Head>{m.api_delivery_time()}</Table.Head>
              <Table.Head class="text-right">{m.api_delivery_response()}</Table.Head>
              <Table.Head>{m.api_delivery_error()}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each delivery.attempts as attempt (attempt.n)}
              <Table.Row>
                <Table.Cell class="whitespace-nowrap">
                  {m.api_delivery_attempt_n({ n: String(attempt.n) })}
                </Table.Cell>
                <Table.Cell class="text-muted-foreground text-xs">
                  <div>{formatDate(attempt.at)}</div>
                  <div>{m.api_delivery_duration({ ms: String(attempt.ms) })}</div>
                </Table.Cell>
                <Table.Cell class="text-right tabular-nums">{attempt.status ?? '—'}</Table.Cell>
                <Table.Cell class="grid gap-1">
                  <span>{errorLabel(attempt.error)}</span>
                  {#if attempt.body}
                    <details class="text-xs">
                      <summary class="text-muted-foreground cursor-pointer">
                        {m.api_delivery_body()}
                      </summary>
                      <pre
                        class="bg-muted mt-1 max-h-48 overflow-auto rounded p-2 font-mono break-all whitespace-pre-wrap">{attempt.body}</pre>
                    </details>
                  {/if}
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.api_delivery_payload()}</Card.Title>
    </Card.Header>
    <Card.Content>
      <pre
        class="bg-muted overflow-auto rounded p-3 font-mono text-xs"
        data-testid="delivery-payload">{JSON.stringify(delivery.payload, null, 2)}</pre>
    </Card.Content>
  </Card.Root>
</div>
