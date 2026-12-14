<script lang="ts">
  import CatalogUses from '#lib/components/catalog-uses.svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn } from '#lib/posts.ts';
  import CatalogNav from '../../catalog-nav.svelte';
  import { categoryErrorText, typeName, type CategoryFormResult } from '../text.ts';
  import type { PageProps } from './$types';
  import CategoryForm from './category-form.svelte';

  // The editor of a category: a tab per content language. A language without a version shows
  // an empty form; saving it adds the language. Cover, order and the filter switch are shared.
  let { data, form }: PageProps = $props();

  const result = $derived(form as CategoryFormResult | null);
  const primary = $derived(data.primaryLanguage);
  const dir = $derived(data.languages.find((l) => l.code === data.locale)?.dir ?? 'ltr');
  const names = $derived(
    Object.fromEntries(data.category.translations.map((t) => [t.locale, t.name])),
  );
  const heading = $derived(labelIn(names, data.locale, primary));
  const has = (code: string) => data.category.translations.some((t) => t.locale === code);
  /** A new language starts from the slug of another one; names are typed per language. */
  const otherSlug = $derived(
    data.category.translations.find((t) => t.locale === primary)?.slug ??
      data.category.translations[0]?.slug ??
      '',
  );
</script>

<svelte:head>
  <title>{heading} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 text-2xl font-semibold">{m.nav_catalog()}</h1>
<CatalogNav
  current="/catalog/categories"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>

<div class="mb-4">
  <a href="/catalog/categories" class="text-muted-foreground text-sm hover:underline">
    ← {m.catalog_categories_title()}
  </a>
  <h2 class="mt-2 text-xl font-semibold"><span {dir}>{heading}</span></h2>
  <p class="text-muted-foreground text-sm">
    {m.catalog_category_type_text({ name: typeName(data.category.type, primary) })}
    <span class="font-mono text-xs">({data.category.type.key})</span>
    {#if !data.category.type.enabled}
      <span class="rounded border px-1.5 py-0.5 text-xs">{m.catalog_categories_type_off()}</span>
    {/if}
    · {m.catalog_categories_items_text({ count: data.category.items })}
  </p>
</div>

<nav class="mb-6 flex flex-wrap gap-1 border-b" aria-label={m.pages_languages()}>
  {#each data.languages as language (language.code)}
    <a
      href="?locale={encodeURIComponent(language.code)}"
      class="-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm {data.locale ===
      language.code
        ? 'border-primary font-medium'
        : 'text-muted-foreground border-transparent'}"
      aria-current={data.locale === language.code ? 'page' : undefined}
    >
      <span class="font-mono">{language.code}</span>
      {#if !has(language.code)}
        <span class="text-muted-foreground rounded border border-dashed px-1.5 py-0.5 text-xs">
          {m.pages_status_missing()}
        </span>
      {/if}
    </a>
  {/each}
</nav>

{#if result?.error}
  <Alert.Root variant="destructive" class="mb-6" role="alert">
    <Alert.Title>{categoryErrorText(result.error, result.details)}</Alert.Title>
  </Alert.Root>
{:else if result?.saved === 'save'}
  <Alert.Root class="mb-6" role="status">
    <Alert.Description>
      {result.created ? m.posts_translation_added() : m.saved()}
    </Alert.Description>
  </Alert.Root>
{/if}

<CatalogUses uses={data.uses} />

{#key `${data.locale}:${new Date(data.category.updatedAt).getTime()}`}
  <CategoryForm
    category={data.category}
    version={new Date(data.category.updatedAt).toISOString()}
    locale={data.locale}
    {dir}
    translation={data.translation}
    {otherSlug}
    media={data.media}
    frontendBaseUrl={data.frontendBaseUrl}
    routes={data.routes}
    {form}
  />
{/key}
