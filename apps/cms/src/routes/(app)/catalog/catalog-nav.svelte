<script lang="ts">
  import { m } from '#lib/paraglide/messages.js';

  // Sections of the catalog module: items and categories for editors; catalog types, specs and
  // brands (the definitions) only for those who may manage them.
  let {
    current,
    items = true,
    categories = false,
    manage = false,
  }: { current: string; items?: boolean; categories?: boolean; manage?: boolean } = $props();
  const links = $derived([
    ...(items ? [{ href: '/catalog', label: m.catalog_nav_items() }] : []),
    ...(categories ? [{ href: '/catalog/categories', label: m.catalog_nav_categories() }] : []),
    ...(manage
      ? [
          { href: '/catalog/types', label: m.catalog_nav_types() },
          { href: '/catalog/specs', label: m.catalog_nav_specs() },
          { href: '/catalog/brands', label: m.catalog_nav_brands() },
        ]
      : []),
  ]);
</script>

<nav class="mb-4 flex gap-1 border-b" aria-label={m.nav_catalog()}>
  {#each links as link (link.href)}
    <a
      href={link.href}
      class="-mb-px border-b-2 px-3 py-2 text-sm {current === link.href
        ? 'border-primary font-medium'
        : 'text-muted-foreground border-transparent'}"
      aria-current={current === link.href ? 'page' : undefined}
    >
      {link.label}
    </a>
  {/each}
</nav>
