<script lang="ts">
  import type { BlockContext, BlockOf } from '#lib/blocks.ts';
  import { messages } from '#lib/i18n.ts';
  import MediaImage from '../MediaImage.svelte';

  // 7 Category entry: the categories of one catalog type, which the CMS reads for the block
  // (`catalogType`, `categories`). Nothing is shown while the type has none in the language.
  let { block, ctx }: { block: BlockOf<'category-entry'>; ctx: BlockContext } = $props();
  const t = $derived(messages(ctx.locale));
</script>

{#if block.catalogType && block.categories && block.categories.length > 0}
  <section class="block container category-entry">
    <h2>
      {#if block.catalogType.path}
        <a href={block.catalogType.path}>{block.catalogType.name}</a>
      {:else}
        {block.catalogType.name}
      {/if}
    </h2>
    <div class="grid">
      {#each block.categories as category (category.id)}
        <article class="card catalog-card">
          {#if category.cover}
            <a href={category.path} tabindex="-1" aria-hidden="true">
              <MediaImage
                media={category.cover}
                locale={ctx.locale}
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
  </section>
{/if}
