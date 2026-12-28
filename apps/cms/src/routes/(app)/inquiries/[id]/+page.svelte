<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import {
    businessTypeName,
    countryName,
    inquiriesReason,
    INQUIRY_STATUS_TEXT,
    inquiryStatusClass,
  } from '#lib/inquiries.ts';
  import { mailKindLabel, mailStateLabel, mailStateVariant } from '#lib/mail-labels.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, formatDateIn, mailtoHref, selectClass, textareaClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const inquiry = $derived(data.inquiry);
  const bad = $derived(failedFields(form, 'update'));
  const badNote = $derived(failedFields(form, 'note'));

  // Visitors wrote these: only http(s) addresses become links.
  const isWeb = (url: string) => /^https?:\/\//i.test(url);
  const confirmDelete = (event: MouseEvent) => {
    if (!confirm(m.inquiries_delete_confirm())) event.preventDefault();
  };

  // Also after a refusal: when somebody else was faster, the form shows what they chose.
  const handle: SubmitFunction =
    () =>
    async ({ result, update }) => {
      await update({ reset: false });
      if (result.type === 'failure') await invalidateAll();
    };

  const contact = $derived(
    [
      { label: m.inquiries_company(), value: inquiry.company },
      { label: m.inquiries_email(), value: inquiry.email, href: mailtoHref(inquiry.email) },
      { label: m.inquiries_phone(), value: inquiry.phone },
      { label: m.inquiries_country(), value: countryName(inquiry.country) },
      { label: m.inquiries_city(), value: inquiry.city },
      {
        label: m.inquiries_business_type(),
        value: businessTypeName(data.businessTypes, inquiry.businessType, data.primaryLanguage),
      },
    ].filter((row) => row.value),
  );
  const item = $derived(
    inquiry.catalogItem
      ? [inquiry.catalogItem.model, inquiry.catalogItem.name].filter(Boolean).join(' · ')
      : inquiry.catalogItemId
        ? m.inquiries_not_found_any_more()
        : '',
  );
  const office = $derived(
    inquiry.office?.name ?? (inquiry.officeId ? m.inquiries_not_found_any_more() : ''),
  );
  const source = $derived(
    [
      { label: m.inquiries_item(), value: item },
      { label: m.inquiries_office(), value: office },
      { label: m.inquiries_entity(), value: inquiry.legalEntity?.name ?? '' },
      { label: m.inquiries_language(), value: inquiry.locale },
      { label: m.inquiries_source_url(), value: inquiry.sourceUrl },
      { label: m.inquiries_landing_url(), value: inquiry.landingUrl },
      { label: m.inquiries_referrer(), value: inquiry.referrerDomain },
      { label: 'utm_source', value: inquiry.utmSource },
      { label: 'utm_medium', value: inquiry.utmMedium },
      { label: 'utm_campaign', value: inquiry.utmCampaign },
      { label: 'utm_term', value: inquiry.utmTerm },
      { label: 'utm_content', value: inquiry.utmContent },
      ...Object.entries(inquiry.clickIds).map(([label, value]) => ({ label, value })),
      { label: m.inquiries_client_ip(), value: data.technical?.clientIp ?? '' },
      { label: m.inquiries_user_agent(), value: data.technical?.userAgent ?? '' },
    ].filter((row) => row.value),
  );
</script>

<svelte:head>
  <title>{inquiry.name} · {m.nav_inquiries()} · {m.app_name()}</title>
</svelte:head>

<a href="/inquiries" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.nav_inquiries()}
</a>

<div class="mb-4 flex flex-wrap items-center gap-3">
  <h1 class="text-2xl font-semibold" dir="auto">{inquiry.name}</h1>
  <span class="rounded px-2 py-0.5 text-xs {inquiryStatusClass(inquiry.status)}">
    {INQUIRY_STATUS_TEXT[inquiry.status]()}
  </span>
  {#if inquiry.turnstile === 'unverified'}
    <Badge variant="outline">{m.inquiries_unverified()}</Badge>
  {/if}
  <span class="text-muted-foreground text-sm">
    {formatDateIn(inquiry.createdAt, data.timeZone)}
  </span>
</div>

<Notice {form} reasonText={inquiriesReason} texts={{ note: m.inquiries_note_added() }} />

{#if data.trapped}
  <Alert.Root class="mb-6 max-w-3xl">
    <Alert.Description>
      {data.trapped === 'waiting' ? m.inquiries_trapped_hint() : m.inquiries_trapped_kept()}
    </Alert.Description>
  </Alert.Root>
{/if}

{#snippet rows(list: { label: string; value: string; href?: string }[])}
  <dl class="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
    {#each list as row (row.label)}
      <dt class="text-muted-foreground">{row.label}</dt>
      <dd class="min-w-0 break-words whitespace-pre-wrap" dir="auto">
        {#if row.href}
          <a href={row.href} class="underline underline-offset-4">{row.value}</a>
        {:else if isWeb(row.value)}
          <a
            href={row.value}
            target="_blank"
            rel="noopener noreferrer nofollow"
            class="break-all underline underline-offset-4"
          >
            {row.value}
          </a>
        {:else}{row.value}{/if}
      </dd>
    {/each}
  </dl>
{/snippet}

<div class="grid max-w-5xl items-start gap-6 lg:grid-cols-[2fr_1fr]">
  <div class="grid gap-6">
    <Card.Root>
      <Card.Header><Card.Title>{m.inquiries_message()}</Card.Title></Card.Header>
      <Card.Content class="grid gap-6">
        <p class="text-sm break-words whitespace-pre-wrap" dir="auto" lang={inquiry.locale}>
          {inquiry.message}
        </p>
        {@render rows(contact)}
        {#if data.fields.length > 0}
          <dl class="grid gap-x-4 gap-y-2 border-t pt-4 text-sm sm:grid-cols-[10rem_1fr]">
            {#each data.fields as field (field.key)}
              <dt class="text-muted-foreground">
                {field.label}
                {#if field.retired}
                  <span class="text-xs">{m.inquiries_field_retired()}</span>
                {/if}
              </dt>
              <dd class="min-w-0 break-words whitespace-pre-wrap" dir="auto">
                {field.type === 'country' ? countryName(field.text) : field.text}
              </dd>
            {/each}
          </dl>
        {/if}
      </Card.Content>
    </Card.Root>
    <Card.Root>
      <Card.Header><Card.Title>{m.inquiries_source()}</Card.Title></Card.Header>
      <Card.Content>{@render rows(source)}</Card.Content>
    </Card.Root>
  </div>

  <div class="grid gap-6">
    <Card.Root>
      <Card.Header><Card.Title>{m.inquiries_handling()}</Card.Title></Card.Header>
      <Card.Content>
        <form
          method="POST"
          action="?/update"
          {@attach enhance(handle)}
          autocomplete="off"
          class="grid gap-4"
        >
          <!-- What this page shows: the CMS only writes what differs from it. -->
          <input type="hidden" name="seenStatus" value={inquiry.status} />
          <input type="hidden" name="seenAssigneeId" value={inquiry.assigneeId ?? ''} />
          <div class="grid gap-2">
            <Label for="status">{m.inquiries_status()}</Label>
            <select
              id="status"
              name="status"
              class={selectClass}
              disabled={!data.may.edit}
              aria-invalid={bad('status')}
              value={inquiry.status}
            >
              {#each Object.entries(INQUIRY_STATUS_TEXT) as [status, label] (status)}
                <option value={status}>{label()}</option>
              {/each}
            </select>
          </div>
          <div class="grid gap-2">
            <Label for="assigneeId">{m.inquiries_assignee()}</Label>
            <select
              id="assigneeId"
              name="assigneeId"
              class={selectClass}
              disabled={!data.may.edit}
              aria-invalid={bad('assigneeId')}
              value={inquiry.assigneeId ?? ''}
            >
              <option value="">{m.inquiries_assignee_none()}</option>
              {#if data.formerAssignee}
                <option value={inquiry.assigneeId}>{m.inquiries_assignee_former()}</option>
              {/if}
              {#each data.assignees as user (user.id)}
                <option value={user.id}>{user.name}</option>
              {/each}
            </select>
          </div>
          {#if data.may.edit}
            <div><Button type="submit">{m.save()}</Button></div>
          {/if}
        </form>
      </Card.Content>
    </Card.Root>

    <Card.Root>
      <Card.Header><Card.Title>{m.inquiries_notes()}</Card.Title></Card.Header>
      <Card.Content class="grid gap-4">
        {#each data.notes as note (note.id)}
          <div class="grid gap-1 border-b pb-3">
            <p class="text-sm break-words whitespace-pre-wrap" dir="auto">{note.body}</p>
            <p class="text-muted-foreground text-xs">
              {note.author ?? '—'} · {formatDateIn(note.createdAt, data.timeZone)}
            </p>
          </div>
        {:else}
          <p class="text-muted-foreground text-sm">{m.inquiries_notes_none()}</p>
        {/each}
        {#if data.may.edit}
          <form method="POST" action="?/note" {@attach enhance()} class="grid gap-2">
            <Label for="note">{m.inquiries_note_new()}</Label>
            <textarea
              id="note"
              name="note"
              class={textareaClass}
              maxlength={5000}
              required
              aria-invalid={badNote('note')}></textarea>
            <div><Button type="submit" variant="outline">{m.inquiries_note_add()}</Button></div>
          </form>
        {/if}
      </Card.Content>
    </Card.Root>

    {#if data.mails}
      <Card.Root data-inquiry-mails>
        <Card.Header><Card.Title>{m.inquiries_mails()}</Card.Title></Card.Header>
        <Card.Content class="grid gap-3 text-sm">
          {#each data.mails as mail (mail.id)}
            <div class="grid gap-1 border-b pb-3 last:border-0 last:pb-0">
              <div class="flex flex-wrap items-center gap-2">
                <a
                  href="/settings/email/{mail.id}"
                  class="min-w-0 break-all underline underline-offset-4"
                >
                  {mail.recipient}
                </a>
                <Badge variant={mailStateVariant(mail.state)}>{mailStateLabel(mail.state)}</Badge>
              </div>
              <p class="text-muted-foreground text-xs">
                {mailKindLabel(mail.kind)} · {formatDateIn(mail.createdAt, data.timeZone)}
              </p>
            </div>
          {:else}
            <p class="text-muted-foreground">{m.inquiries_mails_none()}</p>
          {/each}
        </Card.Content>
      </Card.Root>
    {/if}

    {#if data.may.delete}
      <form method="POST" action="?/delete" {@attach enhance()} class="grid gap-2">
        <div>
          <Button type="submit" variant="destructive" onclick={confirmDelete}>
            {m.inquiries_delete()}
          </Button>
        </div>
        <p class="text-muted-foreground text-xs">{m.inquiries_delete_hint()}</p>
      </form>
    {/if}
  </div>
</div>
