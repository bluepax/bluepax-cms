<script lang="ts">
  import type { ListPage, PostList as Posts, Site } from '@bluepax/cms-client';
  import PostList from './PostList.svelte';

  // The page of all posts (`/en/blog`).
  let { list, posts, site }: { list: ListPage; posts: Posts; site: Site } = $props();
</script>

<section class="container">
  <header class="page-header">
    <h1>{list.title}</h1>
    {#if list.description}<p class="lead">{list.description}</p>{/if}
  </header>
  <PostList {posts} {site} />
</section>
