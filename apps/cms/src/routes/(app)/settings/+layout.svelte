<script lang="ts">
  import { page } from '$app/state';
  import { m } from '#lib/paraglide/messages.js';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();

  const links = $derived([
    { href: '/settings', label: m.settings_general() },
    { href: '/settings/languages', label: m.settings_languages() },
    { href: '/settings/branding', label: m.settings_branding() },
    { href: '/settings/contact', label: m.settings_contact() },
    { href: '/settings/entities', label: m.settings_entities() },
    { href: '/settings/navigation', label: m.settings_navigation() },
    { href: '/settings/frontend', label: m.settings_frontend() },
    { href: '/settings/modules', label: m.settings_modules() },
    { href: '/settings/email', label: m.settings_email() },
    { href: '/settings/config', label: m.settings_config() },
    ...(data.canBackups ? [{ href: '/settings/backups', label: m.settings_backups() }] : []),
  ]);
  const current = $derived(
    links.findLast(
      (l) => page.url.pathname === l.href || page.url.pathname.startsWith(`${l.href}/`),
    )?.href,
  );
</script>

<h1 class="mb-6 page-title">{m.nav_settings()}</h1>
<nav class="mb-6 tabs">
  {#each links as link (link.href)}
    <a href={link.href} class="tab" aria-current={current === link.href ? 'page' : undefined}>
      {link.label}
    </a>
  {/each}
</nav>

{@render children()}
