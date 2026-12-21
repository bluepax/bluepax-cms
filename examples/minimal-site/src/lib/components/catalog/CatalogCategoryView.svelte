<script lang="ts">
  import {
    catalogListQuery,
    type CatalogCategory,
    type CatalogItemList,
    type Site,
  } from '@bluepax/cms-client';
  import { page as current } from '$app/state';
  import { messages } from '#lib/i18n.ts';
  import CatalogItemCard from './CatalogItemCard.svelte';
  import { pageLink } from './specs.ts';

  // A catalog category page: its items, and a filter form when the category shows filters. The
  // form is a plain GET form whose fields carry the API's parameter names (`brand`,
  // `spec.<key>`, `spec.<key>.min`, `spec.<key>.max`, `q`), so a filtered list is an address
  // that works without JavaScript and the server passes its query on (`catalogListQuery`).
  let { category, items, site }: { category: CatalogCategory; items: CatalogItemList; site: Site } =
    $props();

  const t = $derived(messages(site.locale));
  const query = $derived(catalogListQuery(current.url.searchParams));
  const chosen = (key: string): readonly string[] => {
    const filter = query.specs?.[key];
    return typeof filter === 'string' ? [filter] : Array.isArray(filter) ? filter : [];
  };
  const bound = (key: string, which: 'min' | 'max'): string => {
    const filter = query.specs?.[key];
    if (typeof filter !== 'object' || Array.isArray(filter)) return '';
    return String((filter as { min?: string | number; max?: string | number })[which] ?? '');
  };
  const brands = $derived([query.brand ?? []].flat());
  const filtered = $derived(Boolean(query.q || query.brand || query.specs));
  const hasFilters = $derived(items.filters.brands.length + items.filters.specs.length > 0);

  const pages = $derived(Math.max(1, Math.ceil(items.total / items.pageSize)));
  // The other pages of the same filtered list.
  const link = (n: number) => pageLink(current.url.pathname, current.url.search, n);
</script>

<section class="container">
  <header class="page-header">
    {#if items.type.path}
      <p class="eyebrow"><a href={items.type.path}>{items.type.name}</a></p>
    {/if}
    <h1>{category.name}</h1>
    {#if category.description}<p class="lead">{category.description}</p>{/if}
  </header>

  {#if category.showFilters}
    <form class="catalog-filters" method="get" action={current.url.pathname}>
      <label>
        <span>{t.keyword}</span>
        <input type="search" name="q" value={query.q ?? ''} maxlength="200" />
      </label>
      {#if hasFilters}
        {#if items.filters.brands.length > 0}
          <fieldset>
            <legend>{t.brand}</legend>
            {#each items.filters.brands as brand (brand.id)}
              <label>
                <input
                  type="checkbox"
                  name="brand"
                  value={brand.key}
                  checked={brands.includes(brand.key)}
                />
                {brand.name}
              </label>
            {/each}
          </fieldset>
        {/if}
        {#each items.filters.specs as spec (spec.key)}
          <fieldset>
            <legend>{spec.name}{spec.unit ? ` (${spec.unit})` : ''}</legend>
            {#if spec.type === 'enum'}
              {#each spec.options as option (option.key)}
                <label>
                  <input
                    type="checkbox"
                    name="spec.{spec.key}"
                    value={option.key}
                    checked={chosen(spec.key).includes(option.key)}
                  />
                  {option.label}
                </label>
              {/each}
            {:else}
              <label>
                <span>{t.from}</span>
                <input
                  type="number"
                  step="any"
                  name="spec.{spec.key}.min"
                  placeholder={String(spec.min ?? '')}
                  value={bound(spec.key, 'min')}
                />
              </label>
              <label>
                <span>{t.to}</span>
                <input
                  type="number"
                  step="any"
                  name="spec.{spec.key}.max"
                  placeholder={String(spec.max ?? '')}
                  value={bound(spec.key, 'max')}
                />
              </label>
            {/if}
          </fieldset>
        {/each}
      {/if}
      <p class="actions">
        <button type="submit">{t.applyFilters}</button>
        {#if filtered}<a href={current.url.pathname}>{t.clearFilters}</a>{/if}
      </p>
    </form>
  {/if}

  <p class="meta" role="status">{t.itemCount(items.total)}</p>
  {#if items.items.length === 0}
    <p>{t.noItems}</p>
  {:else}
    <div class="grid">
      {#each items.items as item (item.id)}
        <CatalogItemCard {item} />
      {/each}
    </div>
  {/if}
  {#if pages > 1}
    <nav class="pagination">
      {#if items.page > 1}<a href={link(items.page - 1)} rel="prev">{t.previous}</a>{/if}
      <span>{t.pageOf(items.page, pages)}</span>
      {#if items.page < pages}<a href={link(items.page + 1)} rel="next">{t.next}</a>{/if}
    </nav>
  {/if}
</section>
