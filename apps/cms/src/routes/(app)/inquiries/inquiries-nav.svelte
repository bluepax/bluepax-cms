<script lang="ts">
  import { m } from '#lib/paraglide/messages.js';

  // Sections of the inquiries module: list and statistics for editors, the form for admins.
  let { current, view, manage }: { current: string; view: boolean; manage: boolean } = $props();
  const links = $derived([
    ...(view
      ? [
          { href: '/inquiries', label: m.inquiries_nav_list() },
          { href: '/inquiries/stats', label: m.inquiries_nav_stats() },
        ]
      : []),
    ...(manage
      ? [
          { href: '/inquiries/business-types', label: m.inquiries_nav_business_types() },
          { href: '/inquiries/fields', label: m.inquiries_nav_fields() },
          { href: '/inquiries/routing', label: m.inquiries_nav_routing() },
          { href: '/inquiries/webhooks', label: m.inquiries_nav_webhooks() },
          { href: '/inquiries/settings', label: m.inquiries_nav_settings() },
        ]
      : []),
  ]);
</script>

<nav class="mb-4 flex flex-wrap gap-1 border-b" aria-label={m.nav_inquiries()}>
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
