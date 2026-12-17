<script lang="ts">
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn } from '#lib/posts.ts';
  import { selectClass, textareaClass } from '#lib/ui.ts';

  // Where a rule sends an inquiry: the legal entity it belongs to and who gets the mail.
  let {
    values,
    options,
    primary,
    invalid,
  }: {
    values?: {
      legalEntityId: string | null;
      toAdmins: boolean;
      emails: string[];
      userIds: string[];
    };
    options: {
      accounts: { id: string; name: string; email: string; disabled: boolean }[];
      entities: { id: string; names: Record<string, string> }[];
    };
    primary: string;
    invalid: (field: string) => boolean;
  } = $props();

  // A disabled account gets nothing, so it is only shown while the rule still names it.
  const accounts = $derived(
    options.accounts.filter((account) => !account.disabled || values?.userIds.includes(account.id)),
  );
</script>

<fieldset class="grid gap-3">
  <legend class="mb-2 text-sm font-medium">{m.inquiries_routing_recipients()}</legend>
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="toAdmins" checked={values?.toAdmins ?? false} />
    {m.inquiries_routing_admins()}
  </label>
  {#each accounts as account (account.id)}
    <label class="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        name="userIds"
        value={account.id}
        checked={values?.userIds.includes(account.id) ?? false}
      />
      <span class="min-w-0 break-words">
        {account.name} <span class="text-muted-foreground">{account.email}</span>
        {#if account.disabled}
          <span class="text-muted-foreground text-xs">{m.inquiries_routing_disabled()}</span>
        {/if}
      </span>
    </label>
  {/each}
  <div class="grid gap-1">
    <Label for="emails">{m.inquiries_routing_emails()}</Label>
    <textarea
      id="emails"
      name="emails"
      class={textareaClass}
      dir="ltr"
      spellcheck="false"
      aria-invalid={invalid('emails')}>{values?.emails.join('\n') ?? ''}</textarea
    >
    <p class="text-muted-foreground text-xs">{m.inquiries_routing_emails_hint()}</p>
  </div>
</fieldset>
<div class="grid gap-1">
  <Label for="legalEntityId">{m.inquiries_entity()}</Label>
  <select
    id="legalEntityId"
    name="legalEntityId"
    class={selectClass}
    value={values?.legalEntityId ?? ''}
    aria-invalid={invalid('legalEntityId')}
  >
    <option value="">{m.inquiries_routing_entity_none()}</option>
    {#each options.entities as entity (entity.id)}
      <option value={entity.id}>{labelIn(entity.names, primary, primary)}</option>
    {/each}
  </select>
  <p class="text-muted-foreground text-xs">{m.inquiries_routing_entity_hint()}</p>
</div>
