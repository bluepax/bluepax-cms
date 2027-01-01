<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues, keepValuesInPlace } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import LocalizedField from '../../../settings/localized-field.svelte';
  import Notice from '../../../settings/notice.svelte';
  import CatalogNav from '../../catalog-nav.svelte';
  import { definitionError, nameIn } from '../../types/definitions.ts';
  import KeyField from '../../types/key-field.svelte';
  import SpecForm from '../spec-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'update'));
  const badNew = $derived(failedFields(form, 'optionAdd'));
  const title = $derived(nameIn(data.spec.name, data.primaryLanguage));
  const confirmDelete = (event: Event) => {
    confirmSubmit(event, m.catalog_specs_delete_confirm());
  };
  const confirmOptionDelete = (event: Event) => {
    confirmSubmit(event, m.catalog_specs_option_delete_confirm());
  };
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 page-title">{title}</h1>
<CatalogNav
  current="/catalog/specs"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>
<Notice
  {form}
  arrived={data.created && 'create'}
  texts={{
    create: m.catalog_specs_created(),
    optionAdd: m.catalog_specs_option_added(),
    optionDelete: m.catalog_specs_option_deleted(),
  }}
  errorText={(code) => definitionError(code, form)}
/>

<div class="grid max-w-3xl gap-6">
  <form method="POST" action="?/update" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Content class="grid gap-4">
        <SpecForm
          languages={data.languages}
          primary={data.primaryLanguage}
          choices={data.choices}
          values={data.spec}
          invalid={bad}
        />
        <div class="flex gap-2">
          <Button type="submit">{m.save()}</Button>
          <Button
            type="submit"
            variant="destructive"
            formaction="?/delete"
            formnovalidate
            onclick={confirmDelete}
          >
            {m.catalog_specs_delete()}
          </Button>
        </div>
      </Card.Content>
    </Card.Root>
  </form>

  {#if data.spec.type === 'enum'}
    <Card.Root>
      <Card.Header><Card.Title>{m.catalog_specs_options()}</Card.Title></Card.Header>
      <Card.Content class="grid gap-6">
        {#each data.spec.options as option (option.id)}
          {const badOption = $derived(failedFields(form, `option:${option.id}`))}
          <form
            method="POST"
            action="?/optionUpdate&option={option.id}"
            {@attach enhance(keepValuesInPlace)}
            class="grid gap-3 border-b pb-6"
          >
            <input type="hidden" name="optionId" value={option.id} />
            <KeyField id="key-{option.id}" value={option.key} />
            <LocalizedField
              id="label-{option.id}"
              name="label"
              label={m.catalog_specs_option_label()}
              languages={data.languages}
              primary={data.primaryLanguage}
              values={option.label}
              maxlength={200}
              invalid={badOption}
            />
            <AiFill kind="catalog_dictionary" compact />
            <div class="flex flex-wrap items-end gap-3">
              <div class="grid w-32 gap-2">
                <Label for="sortOrder-{option.id}">{m.settings_sort_order()}</Label>
                <Input
                  id="sortOrder-{option.id}"
                  name="sortOrder"
                  type="number"
                  step="1"
                  value={String(option.sortOrder)}
                  aria-invalid={badOption('sortOrder')}
                />
              </div>
              <Button type="submit" size="sm">{m.save()}</Button>
              <Button
                type="submit"
                size="sm"
                variant="destructive"
                formaction="?/optionDelete"
                formnovalidate
                onclick={confirmOptionDelete}
              >
                {m.catalog_dict_delete()}
              </Button>
            </div>
          </form>
        {:else}
          <p class="text-muted-foreground text-sm">{m.catalog_specs_options_none()}</p>
        {/each}

        <form method="POST" action="?/optionAdd" {@attach enhance()} class="grid gap-3">
          <h3 class="text-sm font-medium">{m.catalog_specs_option_new()}</h3>
          <KeyField id="key-new" invalid={badNew('key')} />
          <LocalizedField
            id="label-new"
            name="label"
            label={m.catalog_specs_option_label()}
            hint={m.catalog_dict_name_hint()}
            languages={data.languages}
            primary={data.primaryLanguage}
            maxlength={200}
            invalid={badNew}
          />
          <AiFill kind="catalog_dictionary" compact />
          <div class="flex flex-wrap items-end gap-3">
            <div class="grid w-32 gap-2">
              <Label for="sortOrder-new">{m.settings_sort_order()}</Label>
              <Input
                id="sortOrder-new"
                name="sortOrder"
                type="number"
                step="1"
                value="0"
                aria-invalid={badNew('sortOrder')}
              />
            </div>
            <Button type="submit" size="sm">{m.catalog_specs_option_add()}</Button>
          </div>
        </form>
      </Card.Content>
    </Card.Root>
  {/if}
</div>
