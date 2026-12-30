<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import LocalizedField from '../settings/localized-field.svelte';

  // Fields of a region, shared by the new and edit pages.
  let {
    languages,
    primary,
    values,
    invalid,
  }: {
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    values?: { name: Record<string, string>; sortOrder: number };
    invalid: (field: string) => boolean;
  } = $props();
</script>

<LocalizedField
  id="name"
  name="name"
  label={m.regions_region_name()}
  hint={m.regions_name_hint()}
  {languages}
  {primary}
  values={values?.name}
  maxlength={200}
  {invalid}
/>
<div class="grid max-w-40 gap-2">
  <Label for="sortOrder">{m.settings_sort_order()}</Label>
  <Input
    id="sortOrder"
    name="sortOrder"
    type="number"
    step="1"
    value={String(values?.sortOrder ?? 0)}
    aria-invalid={invalid('sortOrder')}
  />
</div>
<AiFill kind="regions" />
