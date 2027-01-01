<script lang="ts">
  import type { PostSummary } from '@bluepax/cms-client';
  import { messages } from '#lib/i18n.ts';
  import LocalTime from './LocalTime.svelte';

  let { post }: { post: PostSummary } = $props();
  const t = $derived(messages(post.locale));
  const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);
  // Only worth showing when the content changed on a later day (UTC, like all the server renders).
  const updated = $derived(
    post.modifiedAt && (!post.publishedAt || day(post.modifiedAt) !== day(post.publishedAt))
      ? post.modifiedAt
      : null,
  );
</script>

<p class="meta">
  {#if post.publishedAt}
    <span>
      {t.publishedOn}
      <LocalTime iso={post.publishedAt} locale={post.locale} />
    </span>
  {/if}
  {#if updated}
    <span>
      {t.updatedOn}
      <LocalTime iso={updated} locale={post.locale} />
    </span>
  {/if}
  {#if post.authors.length > 0}
    <span>
      {t.by}
      {#each post.authors as author, i (author.id)}
        {#if i > 0},
        {/if}
        {#if author.path}<a href={author.path} rel="author">
            {author.name}
          </a>{:else}{author.name}{/if}
      {/each}
    </span>
  {/if}
</p>
