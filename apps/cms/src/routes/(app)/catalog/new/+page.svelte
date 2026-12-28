<script lang="ts">
  import { enhance } from '$app/forms';
  import TranslationFields from '#lib/components/translation-fields.svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { catalogErrorText, type CatalogFormResult } from '#lib/catalog.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn } from '#lib/pages.ts';
  import { labelIn } from '#lib/posts.ts';
  import { keepValues, selectClass } from '#lib/ui.ts';
  import { typeName } from '../categories/text.ts';
  import type { PageProps } from './$types';

  // A new catalog item: its category (which decides the catalog type) and a first language.
  let { data, form }: PageProps = $props();

  // svelte-ignore state_referenced_locally
  let locale = $state(data.locale);
  const result = $derived(form as CatalogFormResult | null);
  const invalid = $derived(failedIn(form));
  const dir = $derived(data.languages.find((l) => l.code === locale)?.dir ?? 'ltr');
  const groups = $derived(
    data.types
      .map((type) => ({
        type,
        categories: data.categories.filter((c) => c.catalogTypeId === type.id),
      }))
      .filter((group) => group.categories.length > 0),
  );
</script>

<svelte:head>
  <title>{m.catalog_items_new()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-6">
  <a href="/catalog" class="text-muted-foreground text-sm hover:underline">← {m.nav_catalog()}</a>
  <h1 class="mt-2 text-2xl font-semibold">{m.catalog_items_new()}</h1>
</div>

{#if result?.error}
  <Alert.Root variant="destructive" class="mb-6 max-w-2xl" role="alert">
    <Alert.Description>{catalogErrorText(result.error, result.details)}</Alert.Description>
  </Alert.Root>
{/if}

{#if data.categories.length === 0}
  <p class="text-muted-foreground max-w-2xl text-sm">{m.catalog_items_no_categories()}</p>
{:else}
  <form method="POST" action="?/create" {@attach enhance(keepValues)} class="max-w-2xl">
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.catalog_items_new()}</Card.Title>
        <Card.Description>{m.catalog_items_new_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <div class="grid gap-2">
          <Label for="categoryId">{m.catalog_items_category()}</Label>
          <select
            id="categoryId"
            name="categoryId"
            class={selectClass}
            required
            value={data.category}
            aria-invalid={invalid('categoryId')}
          >
            <option value="" disabled>—</option>
            {#each groups as group (group.type.id)}
              <optgroup label={typeName(group.type, data.primary)}>
                {#each group.categories as category (category.id)}
                  <option value={category.id}>
                    {labelIn(category.names, locale, data.primary)}
                  </option>
                {/each}
              </optgroup>
            {/each}
          </select>
        </div>
        <div class="grid gap-2">
          <Label for="locale">{m.pages_language()}</Label>
          <select id="locale" name="locale" class={selectClass} bind:value={locale}>
            {#each data.languages as language (language.code)}
              <option value={language.code}>{language.code}</option>
            {/each}
          </select>
        </div>
        <TranslationFields
          {dir}
          lang={locale}
          reserved={[]}
          {invalid}
          name="name"
          label={m.catalog_items_name()}
        />
        <div><Button type="submit">{m.pages_create()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
{/if}
