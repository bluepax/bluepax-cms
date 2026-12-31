<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { FIELD_TYPE_TEXT } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { selectClass } from '#lib/ui.ts';
  import LocalizedField from '../../settings/localized-field.svelte';
  import ChoiceRows from '../choice-rows.svelte';

  // A custom field of the inquiry form, shared by the new and edit pages. Key and type are
  // chosen once: inquiries hold values under them.
  interface Values {
    key: string;
    type: string;
    label: Record<string, string>;
    hint: Record<string, string>;
    required: boolean;
    enabled: boolean;
    options: { key: string; label: Record<string, string>; enabled: boolean }[];
    min: number | null;
    max: number | null;
    integer: boolean;
    businessTypes: string[];
  }
  let {
    languages,
    primary,
    businessTypes,
    values,
    invalid,
  }: {
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    businessTypes: { key: string; name: Record<string, string>; enabled: boolean }[];
    values?: Values;
    invalid: (field: string) => boolean;
  } = $props();

  // svelte-ignore state_referenced_locally
  let type = $state(values?.type ?? 'text');
  const isText = $derived(type === 'text' || type === 'textarea');
  const limited = $derived(isText || type === 'number');
  const chosen = $derived(type === 'select' || type === 'multiSelect');
</script>

<div class="grid items-start gap-4 sm:grid-cols-2">
  <div class="grid gap-2">
    <Label for="key">{m.inquiries_key()}</Label>
    {#if values}
      <Input id="key" class="font-mono" value={values.key} disabled />
    {:else}
      <Input
        id="key"
        name="key"
        class="font-mono"
        required
        maxlength={40}
        pattern="[a-z][a-z0-9\-]*"
        placeholder="expected-quantity"
        autocapitalize="none"
        spellcheck={false}
        aria-invalid={invalid('key')}
      />
      <p class="text-muted-foreground text-xs">{m.inquiries_field_key_hint()}</p>
    {/if}
  </div>
  <div class="grid gap-2">
    <Label for="type">{m.inquiries_field_type()}</Label>
    {#if values}
      <Input id="type" value={FIELD_TYPE_TEXT[values.type]?.() ?? values.type} disabled />
    {:else}
      <select
        id="type"
        name="type"
        class={selectClass}
        bind:value={type}
        aria-invalid={invalid('type')}
      >
        {#each Object.entries(FIELD_TYPE_TEXT) as [value, label] (value)}
          <option {value}>{label()}</option>
        {/each}
      </select>
      <p class="text-muted-foreground text-xs">{m.inquiries_field_type_hint()}</p>
    {/if}
  </div>
</div>
<LocalizedField
  id="label"
  name="label"
  label={m.inquiries_name()}
  hint={m.inquiries_field_label_hint()}
  {languages}
  {primary}
  values={values?.label}
  maxlength={200}
  {invalid}
/>
<LocalizedField
  id="hint"
  name="hint"
  label={m.inquiries_field_hint()}
  {languages}
  values={values?.hint}
  maxlength={500}
  {invalid}
/>
{#if chosen}
  <fieldset class="grid gap-3">
    <legend class="mb-2 text-sm font-medium">{m.inquiries_field_options()}</legend>
    <ChoiceRows
      name="option"
      items={values?.options ?? []}
      {languages}
      {primary}
      max={200}
      keyPlaceholder="small"
      addLabel={m.inquiries_field_option_add()}
      emptyText={m.inquiries_field_options_none()}
      invalid={(field) => invalid(`options.${field}`)}
    />
    <p class="text-muted-foreground text-xs">{m.inquiries_key_hint()}</p>
  </fieldset>
{/if}
{#if limited}
  <div class="grid items-start gap-4 sm:grid-cols-2">
    <div class="grid gap-2">
      <Label for="min">{isText ? m.inquiries_field_min_length() : m.inquiries_field_min()}</Label>
      <Input
        id="min"
        name="min"
        type="number"
        step={isText ? '1' : 'any'}
        value={values?.min ?? ''}
        aria-invalid={invalid('min')}
      />
    </div>
    <div class="grid gap-2">
      <Label for="max">{isText ? m.inquiries_field_max_length() : m.inquiries_field_max()}</Label>
      <Input
        id="max"
        name="max"
        type="number"
        step={isText ? '1' : 'any'}
        value={values?.max ?? ''}
        aria-invalid={invalid('max')}
      />
      {#if isText}
        <p class="text-muted-foreground text-xs">
          {m.inquiries_field_max_hint({ max: type === 'text' ? 500 : 5000 })}
        </p>
      {/if}
    </div>
  </div>
{/if}
<div class="flex flex-wrap gap-x-6 gap-y-2">
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="enabled" checked={values?.enabled ?? true} />
    {m.inquiries_field_enabled()}
  </label>
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="required" checked={values?.required ?? false} />
    {m.inquiries_field_required()}
  </label>
  {#if type === 'number'}
    <label class="flex items-center gap-2 text-sm">
      <input type="checkbox" name="integer" checked={values?.integer ?? false} />
      {m.inquiries_field_integer()}
    </label>
  {/if}
</div>
{#if businessTypes.length > 0}
  <fieldset class="grid gap-2">
    <legend class="mb-2 text-sm font-medium">{m.inquiries_field_types()}</legend>
    <div class="flex flex-wrap gap-x-5 gap-y-1.5">
      {#each businessTypes as businessType (businessType.key)}
        <label class="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="businessTypes"
            value={businessType.key}
            checked={values?.businessTypes.includes(businessType.key) ?? false}
            aria-invalid={invalid('businessTypes')}
          />
          {businessType.name[primary] ?? businessType.key}
        </label>
      {/each}
    </div>
    <p class="text-muted-foreground text-xs">{m.inquiries_field_types_hint()}</p>
  </fieldset>
{/if}
<AiFill kind="inquiries" />
