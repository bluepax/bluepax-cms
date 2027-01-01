<script lang="ts">
  import { page } from '$app/state';
  import { m } from '#lib/paraglide/messages.js';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();

  // The settings tab is admin only (chapter 4): editors do not see it.
  const tabs = $derived([
    { href: '/insights', label: m.insights_tab_seo(), ranged: true },
    { href: '/insights/geo', label: m.insights_tab_geo(), ranged: true },
    ...(data.canManage
      ? [{ href: '/insights/settings', label: m.insights_tab_settings(), ranged: false }]
      : []),
  ]);
  const current = $derived(
    tabs.findLast(
      (tab) => page.url.pathname === tab.href || page.url.pathname.startsWith(`${tab.href}/`),
    ),
  );
  // The chosen range travels with the tabs; the default one keeps the address short.
  const withRange = (href: string, days: number) =>
    days === data.defaultRange ? href : `${href}?days=${days}`;
</script>

<h1 class="mb-6 page-title">{m.nav_insights()}</h1>
<nav class="mb-6 tabs" aria-label={m.nav_insights()}>
  {#each tabs as tab (tab.href)}
    <a
      href={tab.ranged ? withRange(tab.href, data.days) : tab.href}
      class="tab"
      aria-current={current?.href === tab.href ? 'page' : undefined}
    >
      {tab.label}
    </a>
  {/each}
</nav>

{#if current?.ranged && page.url.pathname === current.href}
  <!-- One range for every panel below it (chapter 14); pages under a tab have none. -->
  <div class="mb-6 flex flex-wrap items-center gap-2 text-sm" data-range>
    <span class="text-muted-foreground" id="insights-range">{m.insights_range()}</span>
    <div
      class="segments"
      role="group"
      aria-labelledby="insights-range"
      data-sveltekit-reset="false"
    >
      {#each data.ranges as days (days)}
        <a
          href={withRange(current.href, days)}
          class="segment"
          aria-current={days === data.days ? 'true' : undefined}
        >
          {m.insights_range_days({ days: String(days) })}
        </a>
      {/each}
    </div>
  </div>
{/if}

{@render children()}
