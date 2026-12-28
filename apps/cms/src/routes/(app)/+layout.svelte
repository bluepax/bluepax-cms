<script lang="ts">
  import { page } from '$app/state';
  import ActivityIcon from '@lucide/svelte/icons/activity';
  import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import GlobeIcon from '@lucide/svelte/icons/globe';
  import HouseIcon from '@lucide/svelte/icons/house';
  import ImageIcon from '@lucide/svelte/icons/image';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import InfoIcon from '@lucide/svelte/icons/info';
  import LogOutIcon from '@lucide/svelte/icons/log-out';
  import MapPinIcon from '@lucide/svelte/icons/map-pin';
  import NewspaperIcon from '@lucide/svelte/icons/newspaper';
  import PlugIcon from '@lucide/svelte/icons/plug';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import UserIcon from '@lucide/svelte/icons/user';
  import UsersIcon from '@lucide/svelte/icons/users';
  import Toasts from '#lib/components/toasts/toasts.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { provideToasts } from '#lib/toasts.svelte.ts';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
  const toasts = provideToasts();

  // Menu labels are message keys declared in the module manifests.
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const label = (key: string) => messages[key]?.() ?? key;
  const icons: Record<string, typeof HouseIcon> = {
    '/pages': FileTextIcon,
    '/posts': NewspaperIcon,
    '/seo': GlobeIcon,
    '/insights': ChartColumnIcon,
    '/inquiries': InboxIcon,
    '/inquiries/fields': InboxIcon,
    '/regions': MapPinIcon,
    '/tracking': ActivityIcon,
    '/media': ImageIcon,
    '/settings': SettingsIcon,
    '/integration': PlugIcon,
    '/users': UsersIcon,
  };

  const active = (href: string) =>
    href === '/' ? page.url.pathname === '/' : page.url.pathname.startsWith(href);

  const nav = $derived([
    { label: m.nav_home(), href: '/', icon: HouseIcon },
    ...data.menu.map((item) => ({
      label: label(item.label),
      href: item.href,
      icon: icons[item.href] ?? InfoIcon,
    })),
    { label: m.nav_about(), href: '/about', icon: InfoIcon },
  ]);
</script>

<div class="flex min-h-svh">
  <aside class="bg-sidebar text-sidebar-foreground hidden w-60 shrink-0 flex-col border-r md:flex">
    <div class="px-5 py-4 text-base font-semibold">{m.app_name()}</div>
    <nav class="flex-1 space-y-1 px-3">
      {#each nav as item (item.href)}
        <a
          href={item.href}
          class={[
            'hover:bg-sidebar-accent flex items-center gap-2 rounded-md px-3 py-2 text-sm',
            { 'bg-sidebar-accent font-medium': active(item.href) },
          ]}
          aria-current={active(item.href) ? 'page' : undefined}
        >
          <item.icon class="size-4" />
          {item.label}
        </a>
      {/each}
    </nav>
    <div class="border-t p-3 text-sm">
      <a
        href="/account"
        class="hover:bg-sidebar-accent flex items-center gap-2 rounded-md px-3 py-2"
      >
        <UserIcon class="size-4" />
        <span class="min-w-0">
          <span class="block truncate font-medium">{data.user.displayName}</span>
          <span class="text-muted-foreground block truncate text-xs">{data.user.roleName}</span>
        </span>
      </a>
      <form method="POST" action="/logout">
        <Button type="submit" variant="ghost" class="w-full justify-start gap-2 px-3">
          <LogOutIcon class="size-4" />
          {m.logout()}
        </Button>
      </form>
    </div>
  </aside>

  <div class="flex min-w-0 flex-1 flex-col">
    <!-- Narrow screens: the menu is one row that scrolls sideways, so no label is squeezed
         into a column of single characters and the page itself never gets wider. -->
    <header class="border-b md:hidden">
      <div class="px-4 pt-3 font-semibold">{m.app_name()}</div>
      <nav class="flex gap-1 overflow-x-auto px-2 py-2 text-sm whitespace-nowrap">
        {#each nav as item (item.href)}
          <a
            href={item.href}
            class={[
              'shrink-0 rounded-md px-2 py-1',
              { 'bg-accent font-medium': active(item.href) },
            ]}
            aria-current={active(item.href) ? 'page' : undefined}
          >
            {item.label}
          </a>
        {/each}
        <a
          href="/account"
          class={['shrink-0 rounded-md px-2 py-1', { 'bg-accent font-medium': active('/account') }]}
          aria-current={active('/account') ? 'page' : undefined}
        >
          {m.nav_account()}
        </a>
      </nav>
    </header>
    <main class="mx-auto w-full max-w-6xl flex-1 p-6">
      {@render children()}
    </main>
    <Toasts {toasts} />
  </div>
</div>
