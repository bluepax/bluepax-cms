<script lang="ts">
  import { page } from '$app/state';
  import { m } from '#lib/paraglide/messages.js';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();

  // Who may only use AI sees writing, translation and the fact library (docs/adr/0075, 0076,
  // 0078).
  const tabs = $derived([
    ...(data.aiTabs.use
      ? [
          { href: '/ai/writing', label: m.ai_tab_writing() },
          { href: '/ai/translations', label: m.ai_tab_translations() },
        ]
      : []),
    ...(data.aiTabs.manage
      ? [
          { href: '/ai', label: m.ai_tab_providers() },
          { href: '/ai/usage', label: m.ai_tab_usage() },
        ]
      : []),
    ...(data.aiTabs.use ? [{ href: '/ai/facts', label: m.ai_tab_facts() }] : []),
    ...(data.aiTabs.manage ? [{ href: '/ai/prompts', label: m.ai_tab_prompts() }] : []),
  ]);
  // The longest address that fits: `/ai` is also the start of every other tab's.
  const current = $derived(
    tabs
      .filter(
        (tab) => page.url.pathname === tab.href || page.url.pathname.startsWith(`${tab.href}/`),
      )
      .toSorted((a, b) => b.href.length - a.href.length)[0],
  );
</script>

<h1 class="mb-6 page-title">{m.nav_ai()}</h1>
{#if tabs.length > 1}
  <nav class="mb-6 tabs" aria-label={m.nav_ai()}>
    {#each tabs as tab (tab.href)}
      <a href={tab.href} class="tab" aria-current={current?.href === tab.href ? 'page' : undefined}>
        {tab.label}
      </a>
    {/each}
  </nav>
{:else}
  <h2 class="mb-6 text-lg font-medium">{tabs[0]?.label}</h2>
{/if}

{@render children()}
