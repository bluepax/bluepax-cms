<script lang="ts">
  import type { ComponentProps } from 'svelte';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn } from '#lib/posts.ts';
  import { selectClass } from '#lib/ui.ts';
  import RecipientsForm from './recipients-form.svelte';

  type Named = { key: string; name: Record<string, string> };
  type Recipients = ComponentProps<typeof RecipientsForm>;

  let {
    values,
    options,
    businessTypes,
    fields,
    primary,
    invalid,
  }: {
    values?: Recipients['values'] & { condition: string; fieldKey: string; values: string[] };
    options: Recipients['options'] & {
      types: { id: string; key: string; names: Record<string, string> }[];
    };
    businessTypes: Named[];
    /** The single-select fields. */
    fields: {
      key: string;
      label: Record<string, string>;
      options: { key: string; label: Record<string, string> }[];
    }[];
    primary: string;
    invalid: (field: string) => boolean;
  } = $props();

  // One select for what the rule looks at: `business_type`, `catalog_type` or `field:<key>`.
  const what = (rule: typeof values) =>
    rule ? (rule.condition === 'field' ? `field:${rule.fieldKey}` : rule.condition) : '';
  // svelte-ignore state_referenced_locally
  let looksAt = $state(what(values) || 'business_type');

  const choices = $derived.by(() => {
    if (looksAt === 'business_type') {
      return businessTypes.map((type) => ({
        value: type.key,
        label: labelIn(type.name, primary, primary) || type.key,
      }));
    }
    if (looksAt === 'catalog_type') {
      return options.types.map((type) => ({
        value: type.id,
        label: labelIn(type.names, primary, primary) || type.key,
      }));
    }
    const field = fields.find((entry) => `field:${entry.key}` === looksAt);
    return (field?.options ?? []).map((option) => ({
      value: option.key,
      label: labelIn(option.label, primary, primary) || option.key,
    }));
  });
  const chosen = $derived(looksAt === what(values) ? (values?.values ?? []) : []);
</script>

<div class="grid gap-1">
  <Label for="looksAt">{m.inquiries_routing_when()}</Label>
  <select
    id="looksAt"
    name="looksAt"
    class={selectClass}
    bind:value={looksAt}
    aria-invalid={invalid('condition') || invalid('fieldKey')}
  >
    <option value="business_type">{m.inquiries_business_type()}</option>
    <option value="catalog_type">{m.inquiries_routing_catalog_type()}</option>
    {#each fields as field (field.key)}
      <option value="field:{field.key}">
        {labelIn(field.label, primary, primary) || field.key}
      </option>
    {/each}
  </select>
  <p class="text-muted-foreground text-xs">{m.inquiries_routing_when_hint()}</p>
</div>
<fieldset class="grid gap-2">
  <legend class="mb-2 text-sm font-medium">{m.inquiries_routing_values()}</legend>
  {#key looksAt}
    {#each choices as choice (choice.value)}
      <label class="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="values"
          value={choice.value}
          checked={chosen.includes(choice.value)}
        />
        {choice.label}
      </label>
    {:else}
      <p class="text-muted-foreground text-sm">{m.inquiries_routing_values_none()}</p>
    {/each}
  {/key}
</fieldset>
<RecipientsForm {values} {options} {primary} {invalid} />
