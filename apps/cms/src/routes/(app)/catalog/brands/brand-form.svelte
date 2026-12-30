<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import type { PickedMedia } from '#lib/components/media-dialog.svelte';
  import MediaPicker from '#lib/components/media-picker.svelte';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import LocalizedField from '../../settings/localized-field.svelte';
  import KeyField from '../types/key-field.svelte';

  // Fields of a brand, shared by the new and edit pages.
  let {
    languages,
    primary,
    values,
    logo = null,
    invalid,
  }: {
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    values?: { key: string; name: Record<string, string>; sortOrder: number };
    logo?: PickedMedia | null;
    invalid: (field: string) => boolean;
  } = $props();
</script>

<KeyField value={values?.key} invalid={invalid('key')} />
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
<MediaPicker
  id="logo"
  name="logo"
  label={m.catalog_brands_logo()}
  value={logo}
  kind="image"
  invalid={invalid('logo')}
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
<AiFill kind="catalog_dictionary" />
