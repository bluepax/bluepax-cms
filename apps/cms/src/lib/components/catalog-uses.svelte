<script lang="ts" module>
  /** One place that uses a catalog type, category or item (the server's `CatalogUse`). */
  export interface CatalogUse {
    kind: 'page' | 'post' | 'item' | 'menu';
    /** Language of the page, post or item version; the menu of a menu item. */
    where: string;
    title: string;
  }
</script>

<script lang="ts">
  import { m } from '#lib/paraglide/messages.js';

  // Where a catalog type, category or item is used outside the catalog (docs/adr/0040): pages,
  // posts, descriptions of other items and menus. What is used cannot be deleted, so the list
  // says what to change first. Nothing is shown while nothing uses it.
  let { uses }: { uses: CatalogUse[] } = $props();

  function text(use: CatalogUse): string {
    const title = use.title || '—';
    switch (use.kind) {
      case 'page':
        return m.catalog_use_page({ locale: use.where, title });
      case 'post':
        return m.catalog_use_post({ locale: use.where, title });
      case 'item':
        return m.catalog_use_item({ locale: use.where, title });
      default:
        return use.where === 'footer'
          ? m.catalog_use_footer({ title })
          : m.catalog_use_header({ title });
    }
  }
</script>

{#if uses.length > 0}
  <section
    class="bg-card mb-6 grid max-w-3xl gap-2 rounded-lg border p-4"
    aria-labelledby="catalog-uses-title"
    data-uses={uses.length}
  >
    <h2 id="catalog-uses-title" class="text-sm font-semibold">
      {m.catalog_uses_title({ count: uses.length })}
    </h2>
    <p class="text-muted-foreground text-xs">{m.catalog_uses_hint()}</p>
    <ul class="list-disc ps-5 text-sm">
      {#each uses as use, index (index)}
        <li>{text(use)}</li>
      {/each}
    </ul>
  </section>
{/if}
