<script lang="ts">
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn } from '#lib/posts.ts';
  import { selectClass } from '#lib/ui.ts';

  // The default business type of a catalog type, a catalog item or the inquiry form block
  // (docs/adr/0045). Only those the form offers can be chosen; one that was switched off or
  // removed stays visible until another is picked.
  let {
    id,
    name,
    value = $bindable(),
    types,
    primary,
    hint,
    invalid = false,
    onchange,
  }: {
    id: string;
    name?: string;
    value: string | null;
    types: { key: string; name: Record<string, string>; enabled: boolean }[];
    primary: string;
    hint: string;
    invalid?: boolean;
    onchange?: () => void;
  } = $props();

  const current = $derived(types.find((type) => type.key === value));
  const label = (type: { key: string; name: Record<string, string> }) =>
    labelIn(type.name, primary, primary) || type.key;
</script>

<label class="grid gap-1 text-sm" for={id}>
  <span class="font-medium">{m.business_type_default()}</span>
  <select
    {id}
    {name}
    class={selectClass}
    bind:value={() => value ?? '', (next) => (value = next || null)}
    aria-invalid={invalid}
    {onchange}
  >
    <option value="">{m.business_type_none()}</option>
    {#each types.filter((type) => type.enabled) as type (type.key)}
      <option value={type.key}>{label(type)}</option>
    {/each}
    {#if value && !current?.enabled}
      <option {value}>{m.business_type_off({ name: current ? label(current) : value })}</option>
    {/if}
  </select>
  <span class="text-muted-foreground text-xs">{hint}</span>
</label>
