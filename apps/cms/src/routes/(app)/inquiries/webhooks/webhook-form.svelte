<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import {
    WEBHOOK_TEMPLATE_TEXT,
    WEBHOOK_TEMPLATES,
    WEBHOOK_URL_HINT,
    type WebhookTemplate,
  } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { selectClass } from '#lib/ui.ts';

  // The fields of a push address (docs/adr/0048). A saved address never shows its URL or secret
  // again: empty keeps them. The type is chosen once, when the address is added.
  let {
    values,
    invalid,
  }: {
    values: {
      name: string;
      template: WebhookTemplate;
      enabled: boolean;
      allowPrivate: boolean;
      /** Set for a saved address. */
      urlHint?: string;
      secretSet?: boolean;
    };
    invalid: (field: string) => boolean;
  } = $props();

  const saved = $derived(values.urlHint !== undefined);
  // svelte-ignore state_referenced_locally
  let template = $state<WebhookTemplate>(values.template);
  const signs = $derived(template === 'feishu' || template === 'dingtalk');
</script>

<div class="grid gap-2">
  <Label for="name">{m.inquiries_webhook_name()}</Label>
  <Input
    id="name"
    name="name"
    required
    maxlength={100}
    value={values.name}
    aria-invalid={invalid('name')}
    aria-describedby="nameHint"
  />
  <p id="nameHint" class="text-muted-foreground text-xs">{m.inquiries_webhook_name_hint()}</p>
</div>

<div class="grid gap-2">
  <Label for="template">{m.inquiries_webhook_template()}</Label>
  {#if saved}
    <p id="template" class="text-sm">{WEBHOOK_TEMPLATE_TEXT[template]()}</p>
  {:else}
    <select
      id="template"
      name="template"
      class="{selectClass} w-56"
      bind:value={template}
      aria-invalid={invalid('template')}
    >
      {#each WEBHOOK_TEMPLATES as option (option)}
        <option value={option}>{WEBHOOK_TEMPLATE_TEXT[option]()}</option>
      {/each}
    </select>
  {/if}
</div>

<div class="grid gap-2">
  <Label for="url">{m.inquiries_webhook_url()}</Label>
  <Input
    id="url"
    name="url"
    type="url"
    maxlength={2000}
    required={!saved}
    autocomplete="off"
    aria-invalid={invalid('url')}
    aria-describedby="urlHint"
  />
  <p id="urlHint" class="text-muted-foreground text-xs">
    {WEBHOOK_URL_HINT[template]()}
    {#if values.urlHint !== undefined}
      <br />{m.inquiries_webhook_url_keep({ hint: values.urlHint })}
    {/if}
  </p>
  {#if signs}
    <p class="text-muted-foreground text-xs">{m.inquiries_webhook_keyword_hint()}</p>
  {/if}
</div>

{#if signs}
  <div class="grid gap-2">
    <Label for="secret">{m.inquiries_webhook_secret()}</Label>
    <Input
      id="secret"
      name="secret"
      type="password"
      maxlength={200}
      autocomplete="off"
      aria-invalid={invalid('secret')}
      aria-describedby="secretHint"
    />
    <p id="secretHint" class="text-muted-foreground text-xs">
      {m.inquiries_webhook_secret_hint()}
      {#if values.secretSet}<br />{m.inquiries_webhook_secret_keep()}{/if}
    </p>
    {#if values.secretSet}
      <label class="flex items-center gap-2 text-sm">
        <input type="checkbox" name="clearSecret" />
        {m.inquiries_webhook_secret_clear()}
      </label>
    {/if}
  </div>
{/if}

<label class="flex items-start gap-2 text-sm">
  <input type="checkbox" name="enabled" class="mt-1" checked={values.enabled} />
  <span class="grid gap-1">
    <span class="font-medium">{m.inquiries_webhook_enabled()}</span>
    <span class="text-muted-foreground text-xs">{m.inquiries_webhook_enabled_hint()}</span>
  </span>
</label>

{#if template === 'generic'}
  <label class="flex items-start gap-2 text-sm">
    <input type="checkbox" name="allowPrivate" class="mt-1" checked={values.allowPrivate} />
    <span class="grid gap-1">
      <span class="font-medium">{m.inquiries_webhook_allow_private()}</span>
      <span class="text-muted-foreground text-xs">{m.inquiries_webhook_allow_private_hint()}</span>
    </span>
  </label>
{/if}
