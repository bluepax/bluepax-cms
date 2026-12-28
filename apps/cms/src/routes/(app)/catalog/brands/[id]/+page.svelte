<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import CatalogNav from '../../catalog-nav.svelte';
  import { definitionError, nameIn } from '../../types/definitions.ts';
  import BrandForm from '../brand-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'update'));
  const title = $derived(nameIn(data.brand.name, data.primaryLanguage));
  const confirmDelete = (event: Event) => {
    if (!confirm(m.catalog_brands_delete_confirm())) event.preventDefault();
  };
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<CatalogNav
  current="/catalog/brands"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>
<Notice
  form={form ?? (data.created ? { saved: 'create' } : null)}
  texts={{ create: m.catalog_brands_created() }}
  errorText={(code) => definitionError(code, form)}
/>

<form method="POST" action="?/update" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header><Card.Title>{title}</Card.Title></Card.Header>
    <Card.Content class="grid gap-4">
      <BrandForm
        languages={data.languages}
        primary={data.primaryLanguage}
        values={data.brand}
        logo={data.logo}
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
          {m.catalog_brands_delete()}
        </Button>
      </div>
    </Card.Content>
  </Card.Root>
</form>
