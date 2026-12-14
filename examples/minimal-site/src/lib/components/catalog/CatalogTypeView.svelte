<script lang="ts">
  import type { CatalogCategoryList, CatalogItemList, Site } from '@bluepax/cms-client';
  import { page as current } from '$app/state';
  import { messages } from '#lib/i18n.ts';
  import MediaImage from '../MediaImage.svelte';
  import CatalogItemCard from './CatalogItemCard.svelte';
  import { pageLink } from './specs.ts';

  // The page of a catalog type (e.g. `/en/products`): its categories in the editors' order.
  // With filters in the address — the choice of a Hero block's selector bar — it lists the
  // matching items of the whole type instead (`items`).
  let {
    catalog,
    items,
    site,
  }: { catalog: CatalogCategoryList; items: CatalogItemList | null; site: Site } = $props();
  const t = $derived(messages(site.locale));
  const pages = $derived(items ? Math.max(1, Math.ceil(items.total / items.pageSize)) : 1);
  const link = (n: number) => pageLink(current.url.pathname, current.url.search, n);
</script>

<section class="container">
  <header class="page-header">
    <h1>{catalog.type.name}</h1>
  </header>
  {#if items}
    <h2>{t.matchingItems}</h2>
    <p class="meta" role="status">
      {t.itemCount(items.total)} · <a href={current.url.pathname}>{t.allCategories}</a>
    </p>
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
  {:else if catalog.categories.length === 0}
    <p>{t.noCategories}</p>
  {:else}
    <div class="grid">
      {#each catalog.categories as category (category.id)}
        <article class="card catalog-card">
          {#if category.cover}
            <a href={category.path} tabindex="-1" aria-hidden="true">
              <MediaImage
                media={category.cover}
                locale={category.locale}
                sizes="(min-width: 960px) 30vw, 100vw"
              />
            </a>
          {/if}
          <h3><a href={category.path}>{category.name}</a></h3>
          <p class="meta">{t.itemCount(category.itemCount)}</p>
          {#if category.description}<p>{category.description}</p>{/if}
        </article>
      {/each}
    </div>
  {/if}
</section>
