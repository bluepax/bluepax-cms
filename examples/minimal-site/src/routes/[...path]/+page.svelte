<script lang="ts">
  import AuthorView from '#lib/components/AuthorView.svelte';
  import CatalogCategoryView from '#lib/components/catalog/CatalogCategoryView.svelte';
  import CatalogItemView from '#lib/components/catalog/CatalogItemView.svelte';
  import CatalogTypeView from '#lib/components/catalog/CatalogTypeView.svelte';
  import CategoryListView from '#lib/components/CategoryListView.svelte';
  import PageView from '#lib/components/PageView.svelte';
  import PostListView from '#lib/components/PostListView.svelte';
  import PostView from '#lib/components/PostView.svelte';
  import Seo from '#lib/components/Seo.svelte';
  import TermView from '#lib/components/TermView.svelte';

  let { data } = $props();
  const view = $derived(data.view);
</script>

{#if view.kind === 'page'}
  <Seo seo={view.page.seo} />
  <PageView page={view.page} site={data.site} />
{:else if view.kind === 'post'}
  <Seo seo={view.post.seo} />
  <PostView post={view.post} site={data.site} />
{:else if view.kind === 'postList'}
  <Seo seo={view.list.seo} />
  <PostListView list={view.list} posts={view.posts} site={data.site} />
{:else if view.kind === 'postCategoryList'}
  <Seo seo={view.list.seo} />
  <CategoryListView list={view.list} categories={view.categories} site={data.site} />
{:else if view.kind === 'author'}
  <Seo seo={view.author.seo} />
  <AuthorView author={view.author} posts={view.posts} site={data.site} />
{:else if view.kind === 'catalogType'}
  {#if view.catalog.type.seo}<Seo seo={view.catalog.type.seo} />{/if}
  <CatalogTypeView catalog={view.catalog} items={view.items} site={data.site} />
{:else if view.kind === 'catalogCategory'}
  <Seo seo={view.category.seo} />
  <CatalogCategoryView category={view.category} items={view.items} site={data.site} />
{:else if view.kind === 'catalogItem'}
  <Seo seo={view.item.seo} />
  <CatalogItemView item={view.item} site={data.site} />
{:else}
  <Seo seo={view.term.seo} />
  <TermView term={view.term} posts={view.posts} site={data.site} />
{/if}
