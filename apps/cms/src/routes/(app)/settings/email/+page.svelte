<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import ResultDetails from '#lib/components/result-details.svelte';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import {
    mailErrorLabel,
    mailKindLabel,
    mailStateLabel,
    mailStateVariant,
  } from '#lib/mail-labels.ts';
  import { untrack } from 'svelte';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { failedFields, formatDate, selectClass } from '#lib/ui.ts';
  import Notice from '../notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const smtp = $derived(data.smtp);
  const bad = $derived(failedFields(form, 'smtp'));

  // The fields have their own copy of the settings: sending a test mail reloads the page's data,
  // which must not undo what is typed but not saved yet.
  const saved = () => ({
    host: data.smtp?.host ?? '',
    port: String(data.smtp?.port ?? 587),
    security: data.smtp?.security ?? 'starttls',
    username: data.smtp?.username ?? '',
    fromAddress: data.smtp?.fromAddress ?? '',
  });
  let fields = $state(untrack(saved));
  // Never keep a password in the form.
  let password = $state('');
  let clearPassword = $state(false);
  const submit: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'success') {
        fields = saved();
        password = '';
        clearPassword = false;
      }
    };

  // The test mail is sent while the admin waits; the address stays in its field.
  let sending = $state(false);
  let testTo = $state(untrack(() => data.ownEmail));
  const test = $derived(form && 'test' in form ? form.test : undefined);
  const submitTest: SubmitFunction = () => {
    sending = true;
    return async ({ update, result }) => {
      await update({ reset: false });
      // A failed test is in the log too, but only a success reloads the page's data by itself.
      if (result.type === 'failure') await invalidateAll();
      sending = false;
    };
  };
  // Sending everything failed again: how many are on their way, and why others are not.
  const resent = $derived.by(() => {
    if (form && 'resendError' in form && form.resendError) {
      return { error: true, lines: [m.mail_resend_not_configured()] };
    }
    const done = form && 'resent' in form ? form.resent : undefined;
    if (!done) return null;
    const lines = [
      done.queued > 0
        ? m.settings_mail_resent_queued({ count: String(done.queued) })
        : m.settings_mail_resent_none(),
    ];
    if (done.resent > 0) lines.push(m.settings_mail_resent_before({ count: String(done.resent) }));
    if (done.expired > 0) {
      lines.push(m.settings_mail_resent_expired({ count: String(done.expired) }));
    }
    if (done.test > 0) lines.push(m.settings_mail_resent_test({ count: String(done.test) }));
    return { error: false, lines };
  });
  let resending = $state(false);
  const submitResend: SubmitFunction = () => {
    resending = true;
    return async ({ update }) => {
      await update({ reset: false });
      resending = false;
    };
  };
  const confirmResend = (event: MouseEvent) => {
    if (!confirm(m.settings_mail_resend_all_confirm())) event.preventDefault();
  };

  const lastPage = $derived(Math.max(Math.ceil(data.mails.total / data.mails.pageSize), 1));
  const pageHref = (page: number) =>
    `/settings/email?${data.failedOnly ? 'mails=failed&' : ''}page=${page}`;
  const testFailure = $derived(
    !test || test.ok
      ? null
      : test.error === 'limited'
        ? m.settings_mail_test_limited({ minutes: String(test.minutes) })
        : m.settings_mail_test_failed({ reason: mailErrorLabel(test.error ?? '') }),
  );

  // The test mail and the queued mails; `Notice` shows the rest.
  resultToast(
    () => (test || resent ? form : null),
    () => {
      if (resent) return { error: resent.error, text: resent.lines };
      return test
        ? {
            error: !test.ok,
            text: testFailure ?? m.settings_mail_test_ok(),
            details: !!test.detail,
          }
        : null;
    },
  );
</script>

<svelte:head>
  <title>{m.settings_email()} · {m.app_name()}</title>
</svelte:head>

<Notice form={test || resent ? null : form} texts={{ clear: m.settings_smtp_cleared() }} />

<form method="POST" action="?/save" {@attach enhance(submit)} class="max-w-3xl">
  <Card.Root>
    <Card.Header>
      <Card.Title class="flex items-center gap-2">
        {m.settings_smtp()}
        {#if smtp}
          <Badge variant="secondary">{m.settings_smtp_on()}</Badge>
        {:else}
          <Badge variant="outline">{m.settings_smtp_off()}</Badge>
        {/if}
      </Card.Title>
      <Card.Description>
        {smtp ? m.settings_smtp_hint() : m.settings_smtp_off_hint()}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <div class="grid items-start gap-4 sm:grid-cols-[2fr_1fr]">
        <div class="grid gap-2">
          <Label for="host">{m.settings_smtp_host()}</Label>
          <Input
            id="host"
            name="host"
            placeholder="smtp.example.com"
            bind:value={fields.host}
            required
            aria-invalid={bad('host')}
          />
          <p class="text-muted-foreground text-xs">{m.settings_smtp_private_hint()}</p>
        </div>
        <div class="grid gap-2">
          <Label for="port">{m.settings_smtp_port()}</Label>
          <Input
            id="port"
            name="port"
            type="number"
            min="1"
            max="65535"
            bind:value={fields.port}
            required
            aria-invalid={bad('port')}
          />
        </div>
      </div>
      <div class="grid gap-2">
        <Label for="security">{m.settings_smtp_security()}</Label>
        <select id="security" name="security" class={selectClass} bind:value={fields.security}>
          <option value="starttls">{m.settings_smtp_starttls()}</option>
          <option value="tls">{m.settings_smtp_tls()}</option>
          <option value="none">{m.settings_smtp_none()}</option>
        </select>
      </div>
      <div class="grid items-start gap-4 sm:grid-cols-2">
        <div class="grid gap-2">
          <Label for="username">{m.settings_smtp_username()}</Label>
          <Input
            id="username"
            name="username"
            autocomplete="off"
            bind:value={fields.username}
            aria-invalid={bad('username')}
          />
        </div>
        <div class="grid gap-2">
          <Label for="password">{m.settings_smtp_password()}</Label>
          <Input
            id="password"
            name="password"
            type="password"
            autocomplete="new-password"
            placeholder={smtp?.hasPassword ? '••••••••' : ''}
            bind:value={password}
          />
          <p class="text-muted-foreground text-xs">
            {smtp?.hasPassword ? m.settings_smtp_password_kept() : m.settings_smtp_password_hint()}
          </p>
          {#if smtp?.hasPassword}
            <label class="flex items-center gap-2 text-sm">
              <input type="checkbox" name="clearPassword" bind:checked={clearPassword} />
              {m.settings_smtp_password_clear()}
            </label>
          {/if}
        </div>
      </div>
      <div class="grid gap-2">
        <Label for="fromAddress">{m.settings_smtp_from()}</Label>
        <Input
          id="fromAddress"
          name="fromAddress"
          type="email"
          placeholder="noreply@example.com"
          bind:value={fields.fromAddress}
          required
          aria-invalid={bad('fromAddress')}
        />
        <p class="text-muted-foreground text-xs">{m.settings_smtp_from_hint()}</p>
      </div>
      <div class="flex gap-2">
        <Button type="submit">{m.save()}</Button>
        {#if smtp}
          <Button type="submit" variant="outline" formaction="?/clear" formnovalidate>
            {m.settings_smtp_clear()}
          </Button>
        {/if}
      </div>
    </Card.Content>
  </Card.Root>
</form>

{#if smtp}
  <form method="POST" action="?/test" {@attach enhance(submitTest)} class="mt-6 max-w-3xl">
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.settings_mail_test()}</Card.Title>
        <Card.Description>{m.settings_mail_test_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        {#if test?.detail && !sending}
          <ResultDetails title={testFailure ?? m.settings_mail_test_ok()} error={!test.ok}>
            <p class="text-xs break-words">
              {m.settings_mail_server_said({ detail: test.detail })}
            </p>
          </ResultDetails>
        {/if}
        <div class="grid gap-2">
          <Label for="to">{m.settings_mail_test_to()}</Label>
          <Input id="to" name="to" type="email" bind:value={testTo} required />
        </div>
        <div>
          <Button type="submit" variant="outline" disabled={sending}>
            {sending ? m.settings_mail_test_sending() : m.settings_mail_test_submit()}
          </Button>
        </div>
      </Card.Content>
    </Card.Root>
  </form>
{/if}

<Card.Root class="mt-6 max-w-5xl">
  <Card.Header>
    <Card.Title>{m.settings_mail_log()}</Card.Title>
    <Card.Description>
      {m.settings_mail_log_hint({ days: String(data.retentionDays) })}
    </Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4">
    <nav class="flex gap-4 text-sm">
      <a
        href="/settings/email"
        data-sveltekit-noscroll
        class={data.failedOnly ? 'text-muted-foreground underline' : 'font-medium'}
        aria-current={data.failedOnly ? undefined : 'true'}
      >
        {m.settings_mail_log_all()}
      </a>
      <a
        href="/settings/email?mails=failed"
        data-sveltekit-noscroll
        class={data.failedOnly ? 'font-medium' : 'text-muted-foreground underline'}
        aria-current={data.failedOnly ? 'true' : undefined}
      >
        {m.settings_mail_log_failed()}
      </a>
    </nav>
    {#if smtp && data.mails.failed > 0}
      <form
        method="POST"
        action="?/resendAll"
        {@attach enhance(submitResend)}
        class="flex flex-wrap items-center gap-x-3 gap-y-1"
      >
        <Button type="submit" variant="outline" disabled={resending} onclick={confirmResend}>
          {m.settings_mail_resend_all()}
        </Button>
        <p class="text-muted-foreground text-xs">{m.settings_mail_resend_all_hint()}</p>
      </form>
    {/if}
    {#if data.mails.items.length === 0}
      <p class="text-muted-foreground text-sm">
        {data.failedOnly ? m.settings_mail_log_empty_failed() : m.settings_mail_log_empty()}
      </p>
    {:else}
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>{m.mail_log_time()}</Table.Head>
            <Table.Head>{m.mail_log_kind()}</Table.Head>
            <Table.Head>{m.mail_log_recipient()}</Table.Head>
            <Table.Head>{m.mail_log_status()}</Table.Head>
            <Table.Head class="text-right whitespace-nowrap">{m.mail_log_attempts()}</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each data.mails.items as mail (mail.id)}
            <Table.Row>
              <Table.Cell class="text-muted-foreground text-xs whitespace-nowrap">
                {formatDate(mail.createdAt)}
              </Table.Cell>
              <Table.Cell class="whitespace-nowrap">
                <a class="underline" href="/settings/email/{mail.id}">{mailKindLabel(mail.kind)}</a>
              </Table.Cell>
              <Table.Cell class="break-all">{mail.recipient}</Table.Cell>
              <Table.Cell class="min-w-48">
                <Badge variant={mailStateVariant(mail.state)}>{mailStateLabel(mail.state)}</Badge>
                {#if mail.error}
                  <p class="text-muted-foreground mt-1 text-xs whitespace-normal">
                    {mailErrorLabel(mail.error)}
                  </p>
                {/if}
              </Table.Cell>
              <Table.Cell class="text-right tabular-nums">{mail.attemptCount}</Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
      {#if lastPage > 1}
        <nav class="flex items-center gap-2 text-sm" aria-label={m.pages_pagination()}>
          {#if data.mails.page > 1}
            <a href={pageHref(data.mails.page - 1)} data-sveltekit-noscroll class="underline">
              {m.pages_previous()}
            </a>
          {/if}
          <span>{data.mails.page} / {lastPage}</span>
          {#if data.mails.page < lastPage}
            <a href={pageHref(data.mails.page + 1)} data-sveltekit-noscroll class="underline">
              {m.pages_next()}
            </a>
          {/if}
        </nav>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>
