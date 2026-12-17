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
      emails: string[];
    };
    options: {
      entities: { id: string; names: Record<string, string> }[];
    };
    primary: string;
    invalid: (field: string) => boolean;
  } = $props();
</script>

<div class="grid gap-1">
  <Label for="emails">{m.inquiries_routing_recipients()}</Label>
  <textarea
    id="emails"
    name="emails"
    class={textareaClass}
    dir="ltr"
    spellcheck="false"
    aria-describedby="emails-hint"
    aria-invalid={invalid('emails')}>{values?.emails.join('\n') ?? ''}</textarea
  >
  <p id="emails-hint" class="text-muted-foreground text-xs">{m.inquiries_routing_emails_hint()}</p>
</div>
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
