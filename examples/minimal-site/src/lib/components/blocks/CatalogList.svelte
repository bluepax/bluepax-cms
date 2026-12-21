<script lang="ts">
  import type { BlockOf } from '#lib/blocks.ts';
  import CatalogItemCard from '../catalog/CatalogItemCard.svelte';

  // 8 Catalog list: the catalog items the editor picked, or the first of a category; the CMS
  // sends their cards (`items`), only those published in the language.
  let { block }: { block: BlockOf<'catalog-list'> } = $props();
</script>

{#if block.items && block.items.length > 0}
  <section class="block container catalog-list">
    <div class="grid">
      {#each block.items as item (item.id)}
        <CatalogItemCard {item} />
      {/each}
    </div>
  </section>
{/if}
