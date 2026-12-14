<script lang="ts">
  import type { CatalogCategoryList, Site } from '@bluepax/cms-client';
  import { messages } from '#lib/i18n.ts';
  import MediaImage from '../MediaImage.svelte';

  // The page of a catalog type (e.g. `/en/products`): its categories in the editors' order.
  let { catalog, site }: { catalog: CatalogCategoryList; site: Site } = $props();
  const t = $derived(messages(site.locale));
</script>

<section class="container">
  <header class="page-header">
    <h1>{catalog.type.name}</h1>
  </header>
  {#if catalog.categories.length === 0}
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
