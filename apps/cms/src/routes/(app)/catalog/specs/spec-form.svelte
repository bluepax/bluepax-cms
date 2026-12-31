<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { selectClass } from '#lib/ui.ts';
  import LocalizedField from '../../settings/localized-field.svelte';
  import { nameIn } from '../types/definitions.ts';
  import KeyField from '../types/key-field.svelte';
  import { specTypeName } from './spec-text.ts';

  // Fields of a spec, shared by the new and edit pages. Key and type are typed once.
  type SpecType = 'number' | 'text' | 'enum';
  interface Values {
    key: string;
    type: SpecType;
    name: Record<string, string>;
    unit: string;
    multiple: boolean;
    filterable: boolean;
    onCard: boolean;
    sortOrder: number;
    scope: { types: string[]; categories: string[] };
  }

  let {
    languages,
    primary,
    choices,
    values,
    invalid,
  }: {
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    /** Every catalog type with its categories. */
    choices: {
      id: string;
      name: Record<string, string>;
      categories: { id: string; name: string }[];
    }[];
    values?: Values;
    invalid: (field: string) => boolean;
  } = $props();

  // svelte-ignore state_referenced_locally
  let type = $state<SpecType>(values?.type ?? 'number');
  // svelte-ignore state_referenced_locally
  let scopeTypes = $state<string[]>(values?.scope.types ?? []);
  // svelte-ignore state_referenced_locally
  let scopeCategories = $state<string[]>(values?.scope.categories ?? []);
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
<div class="grid items-start gap-4 sm:grid-cols-3">
  <div class="grid gap-2">
    <Label for="type">{m.catalog_specs_type()}</Label>
    {#if values}
      <Input id="type" value={specTypeName(values.type)} disabled />
    {:else}
      <select
        id="type"
        name="type"
        class={selectClass}
        bind:value={type}
        aria-invalid={invalid('type')}
      >
        <option value="number">{m.catalog_specs_type_number()}</option>
        <option value="text">{m.catalog_specs_type_text()}</option>
        <option value="enum">{m.catalog_specs_type_enum()}</option>
      </select>
      <p class="text-muted-foreground text-xs">{m.catalog_specs_type_hint()}</p>
    {/if}
  </div>
  <div class="grid gap-2">
    <Label for="unit">{m.catalog_specs_unit()}</Label>
    <Input
      id="unit"
      name="unit"
      maxlength={20}
      value={values?.unit ?? ''}
      aria-invalid={invalid('unit')}
    />
    <p class="text-muted-foreground text-xs">{m.catalog_specs_unit_hint()}</p>
  </div>
  <div class="grid gap-2">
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
</div>
<div class="flex flex-wrap gap-x-6 gap-y-2">
  {#if type === 'enum'}
    <label class="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        name="multiple"
        checked={values?.multiple ?? false}
        aria-invalid={invalid('multiple')}
      />
      {m.catalog_specs_multiple()}
    </label>
  {/if}
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="filterable" checked={values?.filterable ?? false} />
    {m.catalog_specs_filterable()}
  </label>
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="onCard" checked={values?.onCard ?? false} />
    {m.catalog_specs_on_card()}
  </label>
</div>
<fieldset class="grid gap-3">
  <legend class="mb-2 text-sm font-medium">{m.catalog_specs_scope()}</legend>
  {#each choices as choice (choice.id)}
    <div class="grid gap-1.5">
      <label class="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" name="scopeType" value={choice.id} bind:group={scopeTypes} />
        {m.catalog_specs_scope_whole({ name: nameIn(choice.name, primary) })}
      </label>
      {#if choice.categories.length > 0}
        <div class="ms-6 flex flex-wrap gap-x-5 gap-y-1.5">
          {#each choice.categories as category (category.id)}
            {#if scopeTypes.includes(choice.id)}
              <label class="text-muted-foreground flex items-center gap-2 text-sm">
                <input type="checkbox" checked disabled />
                {category.name}
              </label>
            {:else}
              <label class="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="scopeCategory"
                  value={category.id}
                  bind:group={scopeCategories}
                />
                {category.name}
              </label>
            {/if}
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    <p class="text-muted-foreground text-sm">{m.catalog_specs_scope_no_types()}</p>
  {/each}
  <p class="text-muted-foreground text-xs">{m.catalog_specs_scope_hint()}</p>
</fieldset>
<AiFill kind="catalog_dictionary" />
