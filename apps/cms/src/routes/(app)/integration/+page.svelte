<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { goto } from '$app/navigation';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { failedFields, formatDate } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import ApiConsole from './api-console.svelte';
  import TokenCard from './token-card.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  type Result = { saved?: string; failed?: string; reason?: string; result?: unknown } | null;
  const result = $derived(form as Result);
  const issuedBy = (action: string) =>
    result?.saved === action ? (result.result as { token: string }).token : null;
  const issued = $derived(issuedBy('issue'));
  const issuedManagement = $derived(issuedBy('issueManagement'));
  const secret = $derived(
    result?.saved === 'preview' ? (result.result as { secret: string }).secret : null,
  );
  const formKey = $derived(
    result?.saved === 'formKey' ? (result.result as { formKey: string }).formKey : null,
  );
  const webhookSecret = $derived(
    result?.saved === 'webhookSecret' ? (result.result as { secret: string }).secret : null,
  );
  const badFrontend = $derived(failedFields(form, 'frontend'));
  const badWebhook = $derived(failedFields(form, 'webhook'));
  const badIssue = $derived(failedFields(form, 'issue'));
  const badIssueManagement = $derived(failedFields(form, 'issueManagement'));

  const notice = $derived.by(() => {
    if (!result) return null;
    if (result.reason === 'too_many_tokens') {
      return { error: true, text: m.api_token_too_many() };
    }
    if (result.reason === 'not_configured') {
      return { error: true, text: m.api_webhook_not_configured() };
    }
    if (result.reason === 'in_progress') return { error: true, text: m.api_webhook_in_progress() };
    if (result.failed) return { error: true, text: m.settings_invalid() };
    const texts: Record<string, string> = {
      frontend: m.saved(),
      revoke: m.api_token_revoked(),
      revokeManagement: m.api_token_revoked(),
      webhook: m.api_webhook_saved(),
      webhookTest: m.api_webhook_test_sent(),
      resend: m.api_webhook_resent(),
    };
    return result.saved && texts[result.saved]
      ? { error: false, text: texts[result.saved]! }
      : null;
  });

  const scopeLabels: Record<string, () => string> = {
    'delivery:read': m.api_scope_read,
    'events:write': m.api_scope_events,
    'system:read': m.api_scope_system,
    'storage:check': m.api_scope_storage_check,
    'content:read': m.api_scope_content_read,
  };
  const scopeLabel = (scope: string) => scopeLabels[scope]?.() ?? scope;
  // `?/action` has no `deliveries`: following it would put the list back to the failed ones and
  // scroll to the top, away from a secret that is shown once.
  const inPlace: SubmitFunction =
    () =>
    ({ update }) =>
      update({ navigate: false });
  const keepValues: SubmitFunction =
    () =>
    ({ update }) =>
      update({ navigate: false, reset: false });
  /** A new delivery has not failed: the list shows all of them, or its result would be missing. */
  const showDelivery: SubmitFunction =
    () =>
    async ({ result, update }) => {
      if (result.type !== 'success') return update({ navigate: false });
      await update({ navigate: false, refreshAll: false });
      await goto('/integration?deliveries=all', {
        reset: false,
        refreshAll: true,
      });
    };
  // On the button: `enhance` submits whatever a submit listener does.
  const confirmRotate = (event: MouseEvent) => {
    if (data.frontend.previewSecretSet) confirmSubmit(event, m.api_preview_rotate_confirm());
  };
  const confirmFormKeyRotate = (event: MouseEvent) => {
    if (data.frontend.formKeySet) confirmSubmit(event, m.api_form_key_rotate_confirm());
  };
  const confirmWebhookRotate = (event: MouseEvent) => {
    if (data.webhook.secretSet) confirmSubmit(event, m.api_webhook_rotate_confirm());
  };

  const deliveryStates: Record<string, () => string> = {
    pending: m.api_delivery_pending,
    retrying: m.api_delivery_retrying,
    delivered: m.api_delivery_delivered,
    failed: m.api_delivery_failed,
  };
  const stateVariant = (state: string) =>
    state === 'delivered' ? 'success' : state === 'failed' ? 'destructive' : 'warning';
  const resendable = (state: string) => state === 'delivered' || state === 'failed';

  let copied = $state<string | null>(null);
  async function copy(value: string) {
    await navigator.clipboard.writeText(value);
    copied = value;
  }

  resultToast(
    () => form,
    () => notice,
  );
</script>

<svelte:head>
  <title>{m.nav_api()} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-2 page-title">{m.nav_api()}</h1>
<p class="text-muted-foreground mb-6 max-w-3xl text-sm">{m.api_intro()}</p>

<div class="grid max-w-3xl gap-6">
  <form method="POST" action="?/frontend" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.api_frontend()}</Card.Title>
        <Card.Description>{m.api_frontend_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-2">
        <Label for="baseUrl">{m.settings_frontend_base_url()}</Label>
        <Input
          id="baseUrl"
          name="baseUrl"
          type="url"
          required
          value={data.frontend.baseUrl}
          aria-invalid={badFrontend('baseUrl')}
        />
      </Card.Content>
      <Card.Footer>
        <Button type="submit">{m.save()}</Button>
      </Card.Footer>
    </Card.Root>
  </form>

  <TokenCard
    title={m.api_tokens()}
    hint={m.api_tokens_hint()}
    namePlaceholder={m.api_token_name_placeholder()}
    tokens={data.tokens}
    scopes={data.scopes}
    expiryDays={data.expiryDays}
    {issued}
    issueAction="issue"
    revokeAction="revoke"
    testId="issued-token"
    invalid={badIssue}
    {scopeLabel}
  />

  <TokenCard
    title={m.api_management_tokens()}
    hint={m.api_management_tokens_hint()}
    namePlaceholder={m.api_management_name_placeholder()}
    tokens={data.managementTokens}
    scopes={data.managementScopes}
    expiryDays={data.expiryDays}
    issued={issuedManagement}
    issueAction="issueManagement"
    revokeAction="revokeManagement"
    idPrefix="management-"
    testId="issued-management-token"
    invalid={badIssueManagement}
    {scopeLabel}
    scopeHint={(scope) => (scope === 'content:read' ? m.api_scope_content_read_hint() : null)}
    optInScopes={['content:read']}
  />

  <Card.Root>
    <Card.Header>
      <Card.Title class="flex items-center gap-2">
        {m.api_preview()}
        {#if data.frontend.previewSecretSet}
          <Badge variant="success">{m.api_preview_set()}</Badge>
        {:else}
          <Badge variant="neutral">{m.api_preview_unset()}</Badge>
        {/if}
      </Card.Title>
      <Card.Description>{m.api_preview_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#if data.frontend.previewSecretChangedAt}
        <p class="text-muted-foreground text-sm">
          {m.api_preview_changed({ date: formatDate(data.frontend.previewSecretChangedAt) })}
        </p>
      {/if}
      {#if secret}
        <Alert.Root role="status">
          <Alert.Title>{m.api_preview_created()}</Alert.Title>
          <Alert.Description class="grid gap-2">
            <code class="bg-muted rounded px-2 py-1 font-mono text-xs break-all">{secret}</code>
            <span>{m.api_shown_once()}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="w-fit"
              onclick={() => copy(secret)}
            >
              {copied === secret ? m.api_copied() : m.api_copy()}
            </Button>
          </Alert.Description>
        </Alert.Root>
      {/if}
      <form method="POST" action="?/preview" {@attach enhance(inPlace)}>
        <Button
          type="submit"
          variant={data.frontend.previewSecretSet ? 'outline' : 'default'}
          onclick={confirmRotate}
        >
          {data.frontend.previewSecretSet ? m.api_preview_rotate() : m.api_preview_create()}
        </Button>
      </form>
    </Card.Content>
  </Card.Root>

  {#if data.inquiries}
    <Card.Root>
      <Card.Header>
        <Card.Title class="flex items-center gap-2">
          {m.api_form_key()}
          {#if data.frontend.formKeySet}
            <Badge variant="success">{m.api_preview_set()}</Badge>
          {:else}
            <Badge variant="neutral">{m.api_preview_unset()}</Badge>
          {/if}
        </Card.Title>
        <Card.Description>{m.api_form_key_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        {#if data.frontend.formKeyChangedAt}
          <p class="text-muted-foreground text-sm">
            {m.api_form_key_changed({
              date: formatDate(data.frontend.formKeyChangedAt),
              used: formatDate(data.frontend.formKeyLastUsedAt),
            })}
          </p>
        {/if}
        {#if formKey}
          <Alert.Root role="status">
            <Alert.Title>{m.api_form_key_created()}</Alert.Title>
            <Alert.Description class="grid gap-2">
              <code
                class="bg-muted rounded px-2 py-1 font-mono text-xs break-all"
                data-testid="form-key"
              >
                {formKey}
              </code>
              <span>{m.api_shown_once()}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="w-fit"
                onclick={() => copy(formKey)}
              >
                {copied === formKey ? m.api_copied() : m.api_copy()}
              </Button>
            </Alert.Description>
          </Alert.Root>
        {/if}
        <form method="POST" action="?/formKey" {@attach enhance(inPlace)}>
          <Button
            type="submit"
            variant={data.frontend.formKeySet ? 'outline' : 'default'}
            onclick={confirmFormKeyRotate}
          >
            {data.frontend.formKeySet ? m.api_form_key_rotate() : m.api_form_key_create()}
          </Button>
        </form>
      </Card.Content>
    </Card.Root>
  {/if}

  <Card.Root>
    <Card.Header>
      <Card.Title class="flex items-center gap-2">
        {m.api_webhook()}
        {#if data.webhook.configured}
          <Badge variant="success">{m.api_webhook_configured()}</Badge>
        {:else}
          <Badge variant="neutral">{m.api_webhook_unconfigured()}</Badge>
        {/if}
      </Card.Title>
      <Card.Description>{m.api_webhook_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-6">
      <form method="POST" action="?/webhook" {@attach enhance(keepValues)} class="grid gap-4">
        <div class="grid gap-2">
          <Label for="webhookUrl">{m.api_webhook_url()}</Label>
          <Input
            id="webhookUrl"
            name="webhookUrl"
            type="url"
            maxlength={2000}
            placeholder="https://www.example.com/api/bluepax-webhook"
            value={data.webhook.url}
            aria-invalid={badWebhook('webhookUrl')}
            aria-describedby="webhookUrlHint"
          />
          <p id="webhookUrlHint" class="text-muted-foreground text-xs">
            {m.api_webhook_url_hint()}
          </p>
        </div>
        <label class="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="allowPrivate"
            class="mt-1"
            checked={data.webhook.allowPrivate}
          />
          <span class="grid gap-1">
            <span class="font-medium">{m.api_webhook_allow_private()}</span>
            <span class="text-muted-foreground text-xs">{m.api_webhook_allow_private_hint()}</span>
          </span>
        </label>
        <Button type="submit" class="w-fit">{m.save()}</Button>
      </form>

      <div class="grid gap-4 border-t pt-4">
        <h3 class="text-sm font-medium">{m.api_webhook_secret()}</h3>
        <p class="text-muted-foreground text-sm">
          {data.webhook.secretChangedAt
            ? m.api_webhook_secret_changed({ date: formatDate(data.webhook.secretChangedAt) })
            : m.api_webhook_secret_unset()}
        </p>
        {#if webhookSecret}
          <Alert.Root role="status">
            <Alert.Title>{m.api_webhook_secret_created()}</Alert.Title>
            <Alert.Description class="grid gap-2">
              <code
                class="bg-muted rounded px-2 py-1 font-mono text-xs break-all"
                data-testid="webhook-secret"
              >
                {webhookSecret}
              </code>
              <span>{m.api_shown_once()}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="w-fit"
                onclick={() => copy(webhookSecret)}
              >
                {copied === webhookSecret ? m.api_copied() : m.api_copy()}
              </Button>
            </Alert.Description>
          </Alert.Root>
        {/if}
        <div class="flex flex-wrap gap-2">
          <form method="POST" action="?/webhookSecret" {@attach enhance(inPlace)}>
            <Button
              type="submit"
              variant={data.webhook.secretSet ? 'outline' : 'default'}
              onclick={confirmWebhookRotate}
            >
              {data.webhook.secretSet
                ? m.api_webhook_secret_rotate()
                : m.api_webhook_secret_create()}
            </Button>
          </form>
          <form method="POST" action="?/webhookTest" {@attach enhance(showDelivery)}>
            <Button type="submit" variant="outline" disabled={!data.webhook.configured}>
              {m.api_webhook_test()}
            </Button>
          </form>
        </div>
      </div>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.api_deliveries()}</Card.Title>
      <Card.Description>{m.api_deliveries_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <nav class="segments" aria-label={m.api_deliveries()}>
        <a
          href="?deliveries=all"
          data-sveltekit-noscroll
          class="segment"
          aria-current={data.failedOnly ? undefined : 'page'}
        >
          {m.api_deliveries_all()}
        </a>
        <a
          href="?"
          data-sveltekit-noscroll
          class="segment"
          aria-current={data.failedOnly ? 'page' : undefined}
        >
          {m.api_deliveries_failed_only()}
        </a>
      </nav>
      {#if data.deliveries.length === 0}
        <p class="text-muted-foreground text-sm">
          {data.failedOnly ? m.api_deliveries_none_failed() : m.api_deliveries_none()}
        </p>
      {:else}
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.Head>{m.api_delivery_event()}</Table.Head>
              <Table.Head>{m.api_delivery_status()}</Table.Head>
              <Table.Head class="text-right">{m.api_delivery_attempts()}</Table.Head>
              <Table.Head class="text-right">{m.api_delivery_response()}</Table.Head>
              <Table.Head>{m.api_delivery_time()}</Table.Head>
              <Table.Head></Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each data.deliveries as delivery (delivery.id)}
              <Table.Row>
                <Table.Cell><code class="font-mono text-xs">{delivery.event}</code></Table.Cell>
                <Table.Cell>
                  <Badge variant={stateVariant(delivery.state)}>
                    {deliveryStates[delivery.state]?.() ?? delivery.state}
                  </Badge>
                </Table.Cell>
                <Table.Cell class="text-right tabular-nums">{delivery.attemptCount}</Table.Cell>
                <Table.Cell class="text-right tabular-nums">
                  {delivery.responseStatus ?? '—'}
                </Table.Cell>
                <Table.Cell class="text-muted-foreground text-xs">
                  {formatDate(delivery.createdAt)}
                </Table.Cell>
                <Table.Cell>
                  <div class="flex items-center justify-end gap-2">
                    <a class="link text-sm" href="/integration/webhooks/{delivery.id}">
                      {m.api_delivery_details()}
                    </a>
                    {#if resendable(delivery.state)}
                      <form method="POST" action="?/resend" {@attach enhance(showDelivery)}>
                        <input type="hidden" name="id" value={delivery.id} />
                        <Button type="submit" variant="outline" size="sm">
                          {m.api_delivery_resend()}
                        </Button>
                      </form>
                    {/if}
                  </div>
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
      <Card.Title>{m.api_docs()}</Card.Title>
      <Card.Description>{m.api_docs_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <div class="flex flex-wrap gap-x-6 gap-y-2">
        <a
          class="link w-fit text-sm"
          href="/api/delivery/v1/openapi.json"
          target="_blank"
          rel="noopener"
        >
          {m.api_docs_openapi()}
        </a>
        <a
          class="link w-fit text-sm"
          href="/api/manage/v1/openapi.json"
          target="_blank"
          rel="noopener"
        >
          {m.api_docs_openapi_management()}
        </a>
        {#if data.inquiries}
          <a
            class="link w-fit text-sm"
            href="/api/inquiry/v1/openapi.json"
            target="_blank"
            rel="noopener"
          >
            {m.api_docs_openapi_inquiry()}
          </a>
        {/if}
      </div>
      <ApiConsole apis={data.apis} />
    </Card.Content>
  </Card.Root>
</div>
