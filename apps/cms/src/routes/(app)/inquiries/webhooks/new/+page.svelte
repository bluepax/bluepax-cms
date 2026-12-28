<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason, WEBHOOK_LIMIT } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import SecretNotice from '../secret-notice.svelte';
  import WebhookForm from '../webhook-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const created = $derived(
    form && 'result' in form ? (form.result as { id: string; secret: string }) : null,
  );
</script>

<svelte:head>
  <title>{m.inquiries_webhooks_new()} · {m.app_name()}</title>
</svelte:head>

<a href="/inquiries/webhooks" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.inquiries_nav_webhooks()}
</a>

{#if created}
  <div class="grid max-w-3xl gap-4" data-created>
    <p class="text-sm">{m.inquiries_webhook_created()}</p>
    <SecretNotice secret={created.secret} />
    <p class="text-muted-foreground text-sm">{m.inquiries_webhook_generic_secret()}</p>
    <a href="/inquiries/webhooks/{created.id}" class="text-primary text-sm underline">
      {m.inquiries_webhook_go()}
    </a>
  </div>
{:else if data.full}
  <p class="text-muted-foreground text-sm">{m.inquiries_webhooks_full({ max: WEBHOOK_LIMIT })}</p>
{:else}
  <Notice {form} reasonText={inquiriesReason} />
  <form method="POST" action="?/create" {@attach enhance(keepValues)} class="max-w-3xl">
    <Card.Root>
      <Card.Header><Card.Title>{m.inquiries_webhooks_new()}</Card.Title></Card.Header>
      <Card.Content class="grid gap-4">
        <WebhookForm
          values={{ name: '', template: 'generic', enabled: true, allowPrivate: false }}
          invalid={failedFields(form, 'create')}
        />
        <div><Button type="submit">{m.inquiries_webhooks_new()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
{/if}
