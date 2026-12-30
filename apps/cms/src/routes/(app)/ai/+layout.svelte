<script lang="ts">
  import { page } from '$app/state';
  import { m } from '#lib/paraglide/messages.js';
  import type { LayoutProps } from './$types';

  let { children }: LayoutProps = $props();

  const tabs = $derived([
    { href: '/ai', label: m.ai_tab_providers() },
    { href: '/ai/usage', label: m.ai_tab_usage() },
  ]);
  const current = $derived(
    tabs.findLast(
      (tab) => page.url.pathname === tab.href || page.url.pathname.startsWith(`${tab.href}/`),
    ),
  );
</script>

<h1 class="mb-6 page-title">{m.nav_ai()}</h1>
<nav class="mb-6 tabs" aria-label={m.nav_ai()}>
  {#each tabs as tab (tab.href)}
    <a href={tab.href} class="tab" aria-current={current?.href === tab.href ? 'page' : undefined}>
      {tab.label}
    </a>
  {/each}
</nav>

{@render children()}
