<script lang="ts">
  import { snippetParts } from '@bluepax/cms-client';
  import SearchForm from '#lib/components/SearchForm.svelte';
  import { messages } from '#lib/i18n.ts';

  let { data } = $props();
  const site = $derived(data.site);
  const t = $derived(messages(site.locale));
  const results = $derived(data.results);
  const pages = $derived(results ? Math.max(1, Math.ceil(results.total / results.pageSize)) : 1);
  const link = (n: number) =>
    `/search?q=${encodeURIComponent(data.q)}&locale=${encodeURIComponent(site.locale)}` +
    (n > 1 ? `&page=${n}` : '');
</script>

<svelte:head>
  <title>{data.q ? t.searchTitle(data.q) : t.search} · {site.name}</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="container narrow">
  <header class="page-header">
    <h1>{t.search}</h1>
    <SearchForm {site} q={data.q} />
  </header>

  {#if data.problem}
    <p class="notice" role="alert">
      {data.problem === 'query_too_long' ? t.queryTooLong : t.queryInvalid}
    </p>
  {:else if results}
    <!-- `data-track-search`: the "search" conversion event (static/tracking.js). -->
    <p class="meta" role="status" data-track-search={data.q}>{t.resultCount(results.total)}</p>
    {#if results.items.length === 0}
      <p>{t.noResults}</p>
    {:else}
      <ol class="results">
        {#each results.items as item (`${item.type}:${item.id}`)}
          <li>
            <p class="eyebrow">{t.searchTypes[item.type]}</p>
            <h2><a href={item.path}>{item.title}</a></h2>
            {#if item.snippet}
              <!-- The matched words come as offsets: no HTML from the CMS is inserted. -->
              <p>
                {#each snippetParts(item.snippet, item.highlights) as part, i (i)}
                  {#if part.match}<mark>{part.text}</mark>{:else}{part.text}{/if}
                {/each}
              </p>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
    {#if pages > 1}
      <nav class="pagination">
        {#if results.page > 1}<a href={link(results.page - 1)} rel="prev">{t.previous}</a>{/if}
        <span>{t.pageOf(results.page, pages)}</span>
        {#if results.page < pages}<a href={link(results.page + 1)} rel="next">{t.next}</a>{/if}
      </nav>
    {/if}
  {/if}
</div>
