<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import CatalogNav from '../../catalog-nav.svelte';
  import { definitionError } from '../definitions.ts';
  import TypeForm from '../type-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'create'));
</script>

<svelte:head>
  <title>{m.catalog_types_new()} · {m.app_name()}</title>
</svelte:head>

<CatalogNav
  current="/catalog/types"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>
<Notice {form} errorText={(code) => definitionError(code, form)} />

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header><Card.Title>{m.catalog_types_new()}</Card.Title></Card.Header>
    <Card.Content class="grid gap-4">
      <TypeForm
        languages={data.languages}
        primary={data.primaryLanguage}
        businessTypes={data.businessTypes}
        invalid={bad}
      />
      <div><Button type="submit">{m.settings_create()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
