<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import TranslationFields from '#lib/components/translation-fields.svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn } from '#lib/pages.ts';
  import { labelIn } from '#lib/posts.ts';
  import { keepValues, selectClass } from '#lib/ui.ts';
  import CatalogNav from '../catalog-nav.svelte';
  import type { PageProps } from './$types';
  import { categoryErrorText, typeName, type CategoryFormResult } from './text.ts';

  // The categories of the catalog, all or those of one catalog type, with a form for a new one.
  let { data, form }: PageProps = $props();

  const result = $derived(form as CategoryFormResult | null);
  const primary = $derived(data.primaryLanguage);
  const typeOf = $derived(new Map(data.types.map((type) => [type.id, type])));
  /** New categories only go into catalog types that are switched on. */
  const open = $derived(data.types.filter((type) => type.enabled));
  // svelte-ignore state_referenced_locally
  let locale = $state(data.primaryLanguage);
  const dir = $derived(data.languages.find((l) => l.code === locale)?.dir ?? 'ltr');
  const dirOf = (code: string) => data.languages.find((l) => l.code === code)?.dir ?? 'ltr';
</script>

<svelte:head>
  <title>{m.catalog_categories_title()} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 text-2xl font-semibold">{m.nav_catalog()}</h1>
<CatalogNav
  current="/catalog/categories"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>

{#if page.url.searchParams.has('deleted')}
  <Alert.Root class="mb-4 max-w-3xl" role="status">
    <Alert.Description>{m.catalog_categories_deleted()}</Alert.Description>
  </Alert.Root>
{/if}

{#if data.types.length === 0}
  <div class="grid max-w-3xl gap-2 text-sm">
    <p class="text-muted-foreground">{m.catalog_categories_no_types()}</p>
    {#if data.catalogNav.manage}
      <p><a href="/catalog/types" class="underline">{m.catalog_categories_no_types_link()}</a></p>
    {/if}
  </div>
{:else}
  <div class="grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
    <div class="grid content-start gap-4">
      <p class="text-muted-foreground text-sm">{m.catalog_categories_intro()}</p>
      <form method="GET" class="flex items-end gap-2">
        <label class="grid gap-1 text-sm">
          <span class="font-medium">{m.catalog_categories_type()}</span>
          <select name="type" class="{selectClass} w-56" value={data.typeId}>
            <option value="">{m.catalog_categories_type_all()}</option>
            {#each data.types as type (type.id)}
              <option value={type.id}>{typeName(type, primary)}</option>
            {/each}
          </select>
        </label>
        <Button type="submit" variant="outline">{m.pages_filter()}</Button>
      </form>
      {#if data.categories.length === 0}
        <p class="text-muted-foreground text-sm">{m.catalog_categories_none()}</p>
      {:else}
        <div class="rounded-md border">
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head class="whitespace-nowrap">{m.posts_name()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.catalog_categories_type()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.pages_slug()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.pages_languages()}</Table.Head>
                <Table.Head class="text-end whitespace-nowrap">
                  {m.catalog_categories_items()}
                </Table.Head>
                <Table.Head class="text-end whitespace-nowrap">
                  {m.settings_sort_order()}
                </Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each data.categories as item (item.id)}
                {const type = $derived(typeOf.get(item.catalogTypeId))}
                <Table.Row>
                  <Table.Cell>
                    <a
                      href="/catalog/categories/{item.id}"
                      class="font-medium hover:underline"
                      dir={dirOf(
                        item.names[primary] ? primary : (Object.keys(item.names)[0] ?? primary),
                      )}
                    >
                      {labelIn(item.names, primary, primary)}
                    </a>
                  </Table.Cell>
                  <Table.Cell class="whitespace-nowrap">
                    {type ? typeName(type, primary) : item.typeKey}
                    {#if type && !type.enabled}
                      <span class="text-muted-foreground rounded border px-1.5 py-0.5 text-xs">
                        {m.catalog_categories_type_off()}
                      </span>
                    {/if}
                  </Table.Cell>
                  <Table.Cell class="font-mono text-xs">
                    {item.slugs[primary] ?? Object.values(item.slugs)[0] ?? '—'}
                  </Table.Cell>
                  <Table.Cell>
                    <div class="flex flex-wrap gap-1">
                      {#each data.languages as language (language.code)}
                        <a
                          href="/catalog/categories/{item.id}?locale={encodeURIComponent(
                            language.code,
                          )}"
                          class="rounded px-1.5 py-0.5 font-mono text-xs {item.names[language.code]
                            ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'
                            : 'text-muted-foreground border border-dashed'}"
                          title={item.names[language.code] ?? m.pages_status_missing()}
                        >
                          {language.code}
                        </a>
                      {/each}
                    </div>
                  </Table.Cell>
                  <Table.Cell class="text-end">{item.items}</Table.Cell>
                  <Table.Cell class="text-muted-foreground text-end font-mono text-xs">
                    {item.sortOrder}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </div>

    {#if open.length === 0}
      <p class="text-muted-foreground content-start text-sm">
        {m.catalog_categories_no_enabled_types()}
      </p>
    {:else}
      <form method="POST" action="?/create" {@attach enhance(keepValues)} class="content-start">
        <Card.Root>
          <Card.Header>
            <Card.Title>{m.catalog_category_new()}</Card.Title>
            <Card.Description>{m.catalog_category_new_hint()}</Card.Description>
          </Card.Header>
          <Card.Content class="grid gap-4">
            {#if result?.error}
              <p class="text-destructive text-sm" role="alert">
                {categoryErrorText(result.error, result.details)}
              </p>
            {/if}
            <div class="grid gap-2">
              <Label for="typeId">{m.catalog_categories_type()}</Label>
              <select
                id="typeId"
                name="typeId"
                class={selectClass}
                required
                value={open.some((type) => type.id === data.typeId) ? data.typeId : open[0]?.id}
                aria-invalid={failedIn(form)('typeId')}
              >
                {#each open as type (type.id)}
                  <option value={type.id}>{typeName(type, primary)}</option>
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
              invalid={failedIn(form)}
              name="name"
              label={m.posts_name()}
            />
            <div><Button type="submit">{m.pages_create()}</Button></div>
          </Card.Content>
        </Card.Root>
      </form>
    {/if}
  </div>
{/if}
