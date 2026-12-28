<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import {
    mailErrorLabel,
    mailKindLabel,
    mailStateLabel,
    mailStateVariant,
  } from '#lib/mail-labels.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const mail = $derived(data.mail);

  const refusals: Record<string, () => string> = {
    not_failed: m.mail_resend_not_failed,
    already_resent: m.mail_resend_already,
    not_configured: m.mail_resend_not_configured,
    expired: m.mail_resend_expired,
    inquiry_gone: m.mail_resend_inquiry_gone,
  };
  const refusal = $derived(form?.reason ? refusals[form.reason]?.() : undefined);
</script>

<svelte:head>
  <title>{m.mail_log_title()} · {m.settings_email()} · {m.app_name()}</title>
</svelte:head>

<a class="text-muted-foreground mb-4 inline-block text-sm underline" href="/settings/email">
  ← {m.mail_log_back()}
</a>
<h2 class="mb-6 flex items-center gap-3 text-xl font-semibold">
  {m.mail_log_title()}
  <Badge variant={mailStateVariant(mail.state)}>{mailStateLabel(mail.state)}</Badge>
</h2>

{#if refusal}
  <Alert.Root variant="destructive" class="mb-6 max-w-3xl" role="status">
    <Alert.Description>{refusal}</Alert.Description>
  </Alert.Root>
{/if}

<Card.Root class="max-w-3xl">
  <Card.Content class="grid gap-4">
    <dl class="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
      <dt class="text-muted-foreground">{m.mail_log_kind()}</dt>
      <dd>{mailKindLabel(mail.kind)}</dd>
      <dt class="text-muted-foreground">{m.mail_log_recipient()}</dt>
      <dd class="break-all">{mail.recipient}</dd>
      <dt class="text-muted-foreground">{m.mail_log_language()}</dt>
      <dd>{mail.locale === 'zh' ? m.lang_zh() : m.lang_en()}</dd>
      <dt class="text-muted-foreground">{m.mail_log_created()}</dt>
      <dd>{formatDate(mail.createdAt)}</dd>
      {#if mail.createdByName}
        <dt class="text-muted-foreground">{m.mail_log_created_by()}</dt>
        <dd>{mail.createdByName}</dd>
      {/if}
      {#if mail.resendOf}
        <dt class="text-muted-foreground">{m.mail_log_resend_of()}</dt>
        <dd>
          <a class="font-mono text-xs underline" href="/settings/email/{mail.resendOf}">
            {mail.resendOf}
          </a>
        </dd>
      {/if}
      <dt class="text-muted-foreground">{m.mail_log_attempts()}</dt>
      <dd class="tabular-nums">{mail.attemptCount}</dd>
      {#if mail.lastAttemptAt}
        <dt class="text-muted-foreground">{m.mail_log_last_attempt()}</dt>
        <dd>{formatDate(mail.lastAttemptAt)}</dd>
      {/if}
      {#if mail.sentAt}
        <dt class="text-muted-foreground">{m.mail_log_sent()}</dt>
        <dd>{formatDate(mail.sentAt)}</dd>
      {/if}
      {#if mail.failedAt}
        <dt class="text-muted-foreground">{m.mail_log_failed_at()}</dt>
        <dd>{formatDate(mail.failedAt)}</dd>
      {/if}
      {#if mail.error}
        <dt class="text-muted-foreground">{m.mail_log_error()}</dt>
        <dd>{mailErrorLabel(mail.error)}</dd>
      {/if}
      {#if mail.errorDetail}
        <dt class="text-muted-foreground">{m.mail_log_detail()}</dt>
        <dd class="font-mono text-xs break-words">{mail.errorDetail}</dd>
      {/if}
    </dl>
    {#if mail.resendable}
      <form method="POST" action="?/resend" {@attach enhance()} class="grid gap-2">
        <div><Button type="submit" variant="outline">{m.mail_log_resend()}</Button></div>
        <p class="text-muted-foreground text-xs">{m.mail_log_resend_hint()}</p>
      </form>
    {/if}
  </Card.Content>
</Card.Root>
