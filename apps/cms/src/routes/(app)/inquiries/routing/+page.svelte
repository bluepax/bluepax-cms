<script lang="ts">
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { businessTypeName, inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn } from '#lib/posts.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import InquiriesNav from '../inquiries-nav.svelte';
  import RecipientsForm from './recipients-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const primary = $derived(data.primaryLanguage);
  type Rule = (typeof data.rules)[number];

  const named = (values: Record<string, string> | undefined, key: string) =>
    (values && labelIn(values, primary, primary)) || key;

  function when(rule: Rule): string {
    const separator = m.list_separator();
    if (rule.condition === 'business_type') {
      const names = rule.values.map((key) => businessTypeName(data.businessTypes, key, primary));
      return `${m.inquiries_business_type()}: ${names.join(separator)}`;
    }
    if (rule.condition === 'catalog_type') {
      const names = rule.values.map((id) =>
        named(data.options.types.find((type) => type.id === id)?.names, '—'),
      );
      return `${m.inquiries_routing_catalog_type()}: ${names.join(separator)}`;
    }
    const field = data.fields.find((entry) => entry.key === rule.fieldKey);
    const names = rule.values.map((key) =>
      named(field?.options.find((option) => option.key === key)?.label, key),
    );
    return `${named(field?.label, rule.fieldKey)}: ${names.join(separator)}`;
  }
  const who = (rule: Rule) =>
    [
      ...(rule.toAdmins ? [m.inquiries_routing_admins()] : []),
      ...rule.userIds.map(
        (id) => data.options.accounts.find((account) => account.id === id)?.name ?? '—',
      ),
      ...rule.emails,
    ].join(m.list_separator());
  const entityName = (id: string | null) =>
    id ? named(data.options.entities.find((entity) => entity.id === id)?.names, '—') : '—';
  const nobody = $derived(
    !data.fallback.toAdmins &&
      data.fallback.userIds.length === 0 &&
      data.fallback.emails.length === 0,
  );
</script>

<svelte:head>
  <title>{m.inquiries_nav_routing()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4 flex flex-wrap items-center justify-between gap-4">
  <h1 class="text-2xl font-semibold">{m.inquiries_nav_routing()}</h1>
  <a href="/inquiries/routing/new" class={buttonVariants({ size: 'sm' })}>
    <PlusIcon class="size-4" />
    {m.inquiries_routing_new()}
  </a>
</div>
<InquiriesNav
  current="/inquiries/routing"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>

<Notice
  form={form ?? (data.created ? { saved: 'created' } : data.deleted ? { saved: 'deleted' } : null)}
  texts={{ created: m.inquiries_routing_created(), deleted: m.inquiries_routing_deleted() }}
  reasonText={inquiriesReason}
/>
{#if !data.mailEnabled}
  <Alert.Root class="mb-6 max-w-5xl" data-mail-off>
    <Alert.Description>
      {m.inquiries_routing_mail_off()}
      <a href="/settings/email" class="underline">{m.inquiries_routing_mail_link()}</a>
    </Alert.Description>
  </Alert.Root>
{/if}

<p class="text-muted-foreground mb-4 max-w-3xl text-sm">{m.inquiries_routing_hint()}</p>

<div class="mb-8 max-w-5xl">
  {#if data.rules.length === 0}
    <p class="text-muted-foreground text-sm">{m.inquiries_routing_none()}</p>
  {:else}
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>{m.inquiries_routing_rule()}</Table.Head>
          <Table.Head>{m.inquiries_routing_recipients()}</Table.Head>
          <Table.Head>{m.inquiries_entity()}</Table.Head>
          <Table.Head></Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each data.rules as rule, index (rule.id)}
          <Table.Row>
            <Table.Cell class="whitespace-normal">
              <a href="/inquiries/routing/{rule.id}" class="font-medium hover:underline">
                {when(rule)}
              </a>
            </Table.Cell>
            <Table.Cell class="break-words whitespace-normal">{who(rule)}</Table.Cell>
            <Table.Cell class="whitespace-normal">{entityName(rule.legalEntityId)}</Table.Cell>
            <Table.Cell>
              <form method="POST" action="?/move" use:enhance class="flex justify-end gap-1">
                <input type="hidden" name="id" value={rule.id} />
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
                  disabled={index === data.rules.length - 1}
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

<form method="POST" action="?/default_rule" use:enhance={keepValues} class="max-w-3xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.inquiries_routing_default()}</Card.Title>
      <Card.Description>{m.inquiries_routing_default_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#if nobody}
        <p class="text-sm text-amber-700 dark:text-amber-400" data-nobody>
          {m.inquiries_routing_nobody()}
        </p>
      {/if}
      <RecipientsForm
        values={data.fallback}
        options={data.options}
        {primary}
        invalid={failedFields(form, 'default_rule')}
      />
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
