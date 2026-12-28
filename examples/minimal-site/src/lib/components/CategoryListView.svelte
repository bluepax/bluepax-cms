<script lang="ts">
  import type { ListPage, Site, TermList } from '@bluepax/cms-client';
  import { page as current } from '$app/state';
  import { messages } from '#lib/i18n.ts';

  // The page of all post categories (`/en/blog/category`), in the editors' order, with links to
  // the previous and next page (`?page=`).
  let { list, categories, site }: { list: ListPage; categories: TermList; site: Site } = $props();

  const t = $derived(messages(site.locale));
  const pages = $derived(Math.max(1, Math.ceil(categories.total / categories.pageSize)));
  const link = (n: number) =>
    n === 1 ? current.url.pathname : `${current.url.pathname}?page=${n}`;
</script>

<section class="container">
  <header class="page-header">
    <h1>{list.title}</h1>
    {#if list.description}<p class="lead">{list.description}</p>{/if}
  </header>
  {#if categories.items.length === 0}
    <p>{t.noCategories}</p>
  {:else}
    <div class="grid">
      {#each categories.items as category (category.id)}
        <article class="card">
          <h3><a href={category.path}>{category.name}</a></h3>
          {#if category.description}<p>{category.description}</p>{/if}
        </article>
      {/each}
    </div>
  {/if}
  {#if pages > 1}
    <nav class="pagination">
      {#if categories.page > 1}<a href={link(categories.page - 1)} rel="prev">{t.previous}</a>{/if}
      <span>{t.pageOf(categories.page, pages)}</span>
      {#if categories.page < pages}
        <a href={link(categories.page + 1)} rel="next">{t.next}</a>
      {/if}
    </nav>
  {/if}
</section>
