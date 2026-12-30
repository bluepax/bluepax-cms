<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import Notice from '../../../settings/notice.svelte';
  import CatalogNav from '../../catalog-nav.svelte';
  import { definitionError, nameIn } from '../../types/definitions.ts';
  import BrandForm from '../brand-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'update'));
  const title = $derived(nameIn(data.brand.name, data.primaryLanguage));
  const confirmDelete = (event: Event) => {
    confirmSubmit(event, m.catalog_brands_delete_confirm());
  };
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 page-title">{title}</h1>
<CatalogNav
  current="/catalog/brands"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>
<Notice
  {form}
  arrived={data.created && 'create'}
  texts={{ create: m.catalog_brands_created() }}
  errorText={(code) => definitionError(code, form)}
/>

<form method="POST" action="?/update" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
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
