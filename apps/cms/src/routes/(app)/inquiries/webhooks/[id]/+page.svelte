<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import ResultDetails from '#lib/components/result-details.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason, pushErrorText } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { failedFields, formatDate, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import Notice from '../../../settings/notice.svelte';
  import SecretNotice from '../secret-notice.svelte';
  import WebhookForm from '../webhook-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const webhook = $derived(data.webhook);

  type Result = { saved?: string; result?: unknown } | null | undefined;
  const result = $derived(form as Result);
  const secret = $derived(result?.saved === 'secret' ? (result.result as string) : null);
  const test = $derived(
    result?.saved === 'test'
      ? (result.result as { delivered: boolean; error?: string; detail?: string | null })
      : null,
  );
  const testFailure = $derived(
    test && !test.delivered
      ? m.inquiries_webhook_test_failed({ reason: pushErrorText(test.error ?? '') })
      : null,
  );
  // `Notice` shows the rest; the secret has its own place.
  resultToast(
    () => (test ? form : null),
    () => ({
      error: testFailure !== null,
      text: testFailure ?? m.inquiries_webhook_test_ok(),
      details: testFailure !== null && !!test?.detail,
    }),
  );

  // On the buttons: `enhance` submits whatever a submit listener does.
  const confirmDelete = (event: MouseEvent) => {
    confirmSubmit(event, m.inquiries_webhook_delete_confirm());
  };
  const confirmRotate = (event: MouseEvent) => {
    confirmSubmit(event, m.inquiries_webhook_secret_rotate_confirm());
  };
</script>

<svelte:head>
  <title>{webhook.name} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/inquiries/webhooks" label={m.inquiries_nav_webhooks()} class="mb-2" />
<h1 class="mb-6 page-title">{m.inquiries_webhook()}</h1>
<Notice
  form={test ? null : form}
  arrived={!form && data.created && 'created'}
  silent={secret !== null}
  texts={{ created: m.inquiries_webhook_created() }}
  reasonText={inquiriesReason}
/>

<div class="grid max-w-3xl gap-6">
  <form method="POST" action="?/save" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Content class="grid gap-4">
        {#key webhook}
          <WebhookForm values={webhook} invalid={failedFields(form, 'save')} />
        {/key}
        <div class="flex gap-2">
          <Button type="submit">{m.save()}</Button>
          <Button
            type="submit"
            variant="destructive"
            formaction="?/delete"
            formnovalidate
            onclick={confirmDelete}
          >
            {m.inquiries_webhook_delete()}
          </Button>
        </div>
      </Card.Content>
    </Card.Root>
  </form>

  {#if webhook.template === 'generic'}
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.inquiries_webhook_secret()}</Card.Title>
        <Card.Description>{m.inquiries_webhook_generic_secret()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        {#if webhook.secretChangedAt}
          <p class="text-muted-foreground text-sm">
            {m.inquiries_webhook_secret_changed({ date: formatDate(webhook.secretChangedAt) })}
          </p>
        {/if}
        {#if secret}<SecretNotice {secret} />{/if}
        <form method="POST" action="?/secret" {@attach enhance()}>
          <Button type="submit" variant="outline" onclick={confirmRotate}>
            {m.inquiries_webhook_secret_rotate()}
          </Button>
        </form>
      </Card.Content>
    </Card.Root>
  {/if}

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.inquiries_webhook_test()}</Card.Title>
      <Card.Description>{m.inquiries_webhook_test_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#if testFailure && test?.detail}
        <ResultDetails title={testFailure}>
          <code class="block text-xs break-all">{test.detail}</code>
        </ResultDetails>
      {/if}
      <form method="POST" action="?/test" {@attach enhance()}>
        <Button type="submit" variant="outline">{m.inquiries_webhook_test()}</Button>
      </form>
    </Card.Content>
  </Card.Root>
</div>
