<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import ActivityIcon from '@lucide/svelte/icons/activity';
  import BoxIcon from '@lucide/svelte/icons/box';
  import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import GlobeIcon from '@lucide/svelte/icons/globe';
  import HouseIcon from '@lucide/svelte/icons/house';
  import ImageIcon from '@lucide/svelte/icons/image';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import InfoIcon from '@lucide/svelte/icons/info';
  import LogOutIcon from '@lucide/svelte/icons/log-out';
  import MapPinIcon from '@lucide/svelte/icons/map-pin';
  import MenuIcon from '@lucide/svelte/icons/menu';
  import NewspaperIcon from '@lucide/svelte/icons/newspaper';
  import PlugIcon from '@lucide/svelte/icons/plug';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import SparklesIcon from '@lucide/svelte/icons/sparkles';
  import UserIcon from '@lucide/svelte/icons/user';
  import UsersIcon from '@lucide/svelte/icons/users';
  import XIcon from '@lucide/svelte/icons/x';
  import ConfirmDialog from '#lib/components/confirm-dialog.svelte';
  import Toasts from '#lib/components/toasts/toasts.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { confirmMarked } from '#lib/confirm.svelte.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { provideToasts } from '#lib/toasts.svelte.ts';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
  const toasts = provideToasts();

  // Menu labels are message keys declared in the module manifests.
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const label = (key: string) => messages[key]?.() ?? key;

  // Every entry is one click away: small headings set the groups apart, nothing folds. By label,
  // since the address of an entry depends on what the account may open (lib/server/menu.ts).
  const places: Record<string, { icon: typeof HouseIcon; group: 'content' | 'growth' | 'site' }> = {
    nav_pages: { icon: FileTextIcon, group: 'content' },
    nav_posts: { icon: NewspaperIcon, group: 'content' },
    nav_catalog: { icon: BoxIcon, group: 'content' },
    nav_media: { icon: ImageIcon, group: 'content' },
    nav_inquiries: { icon: InboxIcon, group: 'growth' },
    nav_seo: { icon: GlobeIcon, group: 'growth' },
    nav_insights: { icon: ChartColumnIcon, group: 'growth' },
    nav_ai: { icon: SparklesIcon, group: 'growth' },
    nav_tracking: { icon: ActivityIcon, group: 'growth' },
    nav_regions: { icon: MapPinIcon, group: 'site' },
    nav_settings: { icon: SettingsIcon, group: 'site' },
    nav_api: { icon: PlugIcon, group: 'site' },
    nav_users: { icon: UsersIcon, group: 'site' },
  };
  const order = Object.keys(places);
  const rank = (key: string) => (places[key] ? order.indexOf(key) : order.length);

  // By section: an entry leads to the first page of its section the user may open, which need
  // not be a prefix of the others (`/ai/writing` and `/ai/usage`).
  const active = (href: string) =>
    href === '/'
      ? page.url.pathname === '/'
      : `${page.url.pathname}/`.startsWith(`/${href.split('/')[1]}/`);

  const entries = $derived(
    data.menu
      .toSorted((a, b) => rank(a.label) - rank(b.label))
      .map((item) => ({
        label: label(item.label),
        href: item.href,
        icon: places[item.label]?.icon ?? BoxIcon,
        group: places[item.label]?.group ?? 'site',
      })),
  );
  const groups = $derived(
    [
      { id: 'home', label: null, items: [{ label: m.nav_home(), href: '/', icon: HouseIcon }] },
      {
        id: 'content',
        label: m.nav_group_content(),
        items: entries.filter((entry) => entry.group === 'content'),
      },
      {
        id: 'growth',
        label: m.nav_group_growth(),
        items: entries.filter((entry) => entry.group === 'growth'),
      },
      {
        id: 'site',
        label: m.nav_group_site(),
        items: [
          ...entries.filter((entry) => entry.group === 'site'),
          { label: m.nav_about(), href: '/about', icon: InfoIcon },
        ],
      },
    ].filter((group) => group.items.length > 0),
  );

  let drawer = $state<HTMLElement>();
  afterNavigate(() => {
    if (drawer?.matches(':popover-open')) drawer.hidePopover();
  });
</script>

<svelte:window onclick={confirmMarked} />

{#snippet menu()}
  <nav class="flex-1 px-3 pb-4" aria-label={m.nav_label()}>
    {#each groups as group (group.id)}
      {#if group.label}
        <p class="text-muted-foreground px-2.5 pt-4 pb-1 text-xs">{group.label}</p>
      {/if}
      <ul class="grid gap-px">
        {#each group.items as item (item.href)}
          <li>
            <a
              href={item.href}
              class={[
                'group flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm outline-none',
                'focus-visible:ring-ring/50 focus-visible:ring-3',
                active(item.href)
                  ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                  : 'hover:bg-foreground/5',
              ]}
              aria-current={active(item.href) ? 'page' : undefined}
            >
              <item.icon
                class={['size-4 shrink-0', { 'text-muted-foreground': !active(item.href) }]}
                aria-hidden="true"
              />
              {item.label}
            </a>
          </li>
        {/each}
      </ul>
    {/each}
  </nav>
  <div class="bg-sidebar sticky bottom-0 flex items-center gap-1 border-t p-3 text-sm">
    <a
      href="/account"
      class={[
        'focus-visible:ring-ring/50 flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 py-1.5 outline-none focus-visible:ring-3',
        active('/account') ? 'bg-sidebar-accent' : 'hover:bg-foreground/5',
      ]}
      aria-current={active('/account') ? 'page' : undefined}
    >
      <UserIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0">
        <span class="text-foreground block truncate font-medium">{data.user.displayName}</span>
        <span class="text-muted-foreground block truncate text-xs">{data.user.roleName}</span>
      </span>
    </a>
    <form method="POST" action="/logout">
      <Button type="submit" variant="ghost" size="icon" aria-label={m.logout()} title={m.logout()}>
        <LogOutIcon class="size-4" />
      </Button>
    </form>
  </div>
{/snippet}

<div class="flex min-h-svh">
  <aside
    class="bg-sidebar text-sidebar-foreground sticky top-0 hidden h-svh w-56 shrink-0 flex-col overflow-y-auto border-r md:flex"
  >
    <div class="text-foreground px-5.5 pt-5 pb-3 font-semibold">{m.app_name()}</div>
    {@render menu()}
  </aside>

  <div class="flex min-w-0 flex-1 flex-col [--topbar:3rem] md:[--topbar:0px]">
    <!-- Narrow screens: the same menu in a drawer. A popover opens without JavaScript, too. -->
    <header
      class="bg-background sticky top-0 z-40 flex h-12 items-center gap-1 border-b px-2 md:hidden"
    >
      <Button variant="ghost" size="icon" popovertarget="admin-menu" aria-label={m.nav_open()}>
        <MenuIcon class="size-5" />
      </Button>
      <span class="font-semibold">{m.app_name()}</span>
    </header>
    <div
      bind:this={drawer}
      id="admin-menu"
      popover="auto"
      class="drawer bg-sidebar text-sidebar-foreground inset-y-0 start-0 m-0 h-svh max-h-none w-64 max-w-[85vw] flex-col overflow-y-auto border-0 border-e p-0 open:flex md:hidden"
    >
      <div class="flex h-12 shrink-0 items-center justify-between ps-5.5 pe-2">
        <span class="text-foreground font-semibold">{m.app_name()}</span>
        <Button
          variant="ghost"
          size="icon"
          popovertarget="admin-menu"
          popovertargetaction="hide"
          aria-label={m.nav_close()}
        >
          <XIcon class="size-4" />
        </Button>
      </div>
      {@render menu()}
    </div>
    <main
      class="mx-auto w-full max-w-7xl flex-1 px-(--page-x) py-6 [--page-x:1rem] sm:[--page-x:1.5rem] lg:[--page-x:2rem]"
    >
      {@render children()}
    </main>
    <Toasts {toasts} />
    <ConfirmDialog />
  </div>
</div>
