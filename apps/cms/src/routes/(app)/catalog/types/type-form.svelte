<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import LocalizedField from '../../settings/localized-field.svelte';
  import KeyField from './key-field.svelte';

  // Fields of a catalog type, shared by the new and edit pages. The key of a type is part of
  // its addresses and can be changed (docs/adr/0039), unlike the keys of specs and brands.
  let {
    languages,
    primary,
    values,
    invalid,
  }: {
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    values?: { key: string; name: Record<string, string>; sortOrder: number; enabled: boolean };
    invalid: (field: string) => boolean;
  } = $props();
</script>

<KeyField value={values?.key} invalid={invalid('key')} editable />
<LocalizedField
  id="name"
  name="name"
  label={m.catalog_dict_name()}
  hint={m.catalog_dict_name_hint()}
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
<div class="grid gap-1">
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="enabled" checked={values?.enabled ?? true} />
    {m.catalog_types_enabled()}
  </label>
  <p class="text-muted-foreground text-xs">{m.catalog_types_enabled_hint()}</p>
</div>
