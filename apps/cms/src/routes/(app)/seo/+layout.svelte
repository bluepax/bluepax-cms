<script lang="ts">
  import { page } from '$app/state';
  import { m } from '#lib/paraglide/messages.js';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();

  // Robots, the crawler list and the verification tags are admin only (chapter 28): editors do not see them.
  const links = $derived([
    { href: '/seo', label: m.seo_overview() },
    { href: '/seo/redirects', label: m.seo_redirects() },
    { href: '/seo/not-found', label: m.seo_not_found() },
    { href: '/seo/defaults', label: m.seo_defaults() },
    { href: '/seo/llms', label: m.seo_files() },
    ...(data.canManage
      ? [
          { href: '/seo/robots', label: m.seo_robots_txt() },
          { href: '/seo/crawlers', label: m.seo_crawlers() },
          { href: '/seo/verification', label: m.seo_verification() },
        ]
      : []),
  ]);
  const current = $derived(
    links.findLast(
      (l) => page.url.pathname === l.href || page.url.pathname.startsWith(`${l.href}/`),
    )?.href,
  );
</script>

<h1 class="mb-6 text-2xl font-semibold">{m.nav_seo()}</h1>
<nav class="mb-6 flex flex-wrap gap-1 border-b" aria-label={m.nav_seo()}>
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

{@render children()}
