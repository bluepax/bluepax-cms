<script lang="ts">
  import type { BlockOf } from '#lib/blocks.ts';

  // 7 Category entry and 8 Catalog list (catalog module) show data from endpoints that arrive
  // with that module in M4 (`/catalog/…`). Until then the block keeps its place on the page and
  // shows nothing.
  let { block }: { block: BlockOf<'category-entry' | 'catalog-list'> } = $props();
</script>

<section class="block pending" data-block={block.type} aria-hidden="true"></section>
