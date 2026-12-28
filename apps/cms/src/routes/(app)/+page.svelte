<script lang="ts">
  // The admin home (chapter 5, "仪表盘"; docs/adr/0050): cards in the order of the site type,
  // only those the account may see, and reminders for whoever can fix them. Read only.
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { plainNumber } from '#lib/charts.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import { scheduleTime } from '#lib/schedules.ts';
  import type { PageProps } from './$types';
  import Ga4Note from './insights/ga4-note.svelte';
  import GscNote from './insights/gsc-note.svelte';

  let { data }: PageProps = $props();

  const board = $derived(data.dashboard);
  const kindName = (kind: string) =>
    kind === 'page'
      ? m.dashboard_kind_page()
      : kind === 'post'
        ? m.dashboard_kind_post()
        : m.dashboard_kind_catalog_item();
  const itemName = (kind: string) =>
    kind === 'page'
      ? m.dashboard_item_page()
      : kind === 'post'
        ? m.dashboard_item_post()
        : m.dashboard_item_catalog_item();
  // The insights cards write their numbers the way their panels do (docs/adr/0061).
  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const number = (value: number) => plainNumber(value, locale);
  const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
  const position = (value: number | null) => (value === null ? '–' : value.toFixed(1));
  const countryName = (code: string) => {
    if (code === 'ZZ') return m.insights_gsc_country_unknown();
    try {
      return new Intl.DisplayNames(locale, { type: 'region' }).of(code) ?? code;
    } catch {
      return code;
    }
  };
  const reminderLink: Record<string, { href: string; text: () => string }> = {
    system: { href: '/about', text: m.dashboard_reminder_system_link },
    mail_off: { href: '/settings/email', text: m.dashboard_reminder_mail_link },
    nobody_told: { href: '/inquiries/routing', text: m.dashboard_reminder_nobody_link },
    push_failed: {
      href: '/inquiries/webhooks?pushes=failed',
      text: m.dashboard_reminder_push_link,
    },
  };
</script>

<svelte:head>
  <title>{m.home_title()} · {m.app_name()}</title>
</svelte:head>

<h1 class="text-2xl font-semibold">{m.home_welcome({ name: data.user.displayName })}</h1>

{#if board.reminders.length > 0}
  <div class="mt-4 grid max-w-3xl gap-2" data-reminders>
    {#each board.reminders as reminder (reminder.kind)}
      <Alert.Root data-reminder={reminder.kind}>
        <Alert.Description class="text-amber-700 dark:text-amber-400">
          {#if reminder.kind === 'system'}
            {reminder.status === 'fail'
              ? m.dashboard_reminder_system_fail()
              : m.dashboard_reminder_system_warn()}
          {:else if reminder.kind === 'mail_off'}
            {m.dashboard_reminder_mail_off()}
          {:else if reminder.kind === 'nobody_told'}
            {m.dashboard_reminder_nobody()}
          {:else}
            {m.dashboard_reminder_push_failed({ count: reminder.count })}
          {/if}
          <a href={reminderLink[reminder.kind]!.href} class="underline">
            {reminderLink[reminder.kind]!.text()}
          </a>
        </Alert.Description>
      </Alert.Root>
    {/each}
  </div>
{/if}

{#snippet title(entry: { title: string; locale: string; dir: 'ltr' | 'rtl' })}
  <span
    class="line-clamp-2 font-medium [overflow-wrap:anywhere] group-hover:underline"
    lang={entry.locale}
    dir={entry.dir}
    title={entry.title || undefined}
  >
    {entry.title || m.dashboard_untitled()}
  </span>
{/snippet}

{#snippet meta(kind: string, locale: string)}
  <span class="text-muted-foreground shrink-0 text-xs">{itemName(kind)}</span>
  <Badge variant="outline" class="shrink-0 font-mono text-xs">{locale}</Badge>
{/snippet}

{#snippet counts(rows: { kind: string; locale: string; count: number; href: string }[])}
  {#if rows.length > 0}
    <ul class="flex flex-wrap gap-2" aria-label={m.dashboard_counts()} data-counts>
      {#each rows as row (`${row.kind}/${row.locale}`)}
        <li>
          <a
            href={row.href}
            class="hover:bg-muted inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs"
            data-count={`${row.kind}/${row.locale}`}
          >
            {kindName(row.kind)}
            <span class="font-mono">{row.locale}</span>
            <span class="font-semibold">{row.count}</span>
          </a>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#if board.cards.length === 0}
  <p class="text-muted-foreground mt-4" data-no-cards>{m.dashboard_none()}</p>
{:else}
  <div class="mt-6 grid gap-6 lg:grid-cols-2">
    {#each board.cards as card (card)}
      {#if card === 'pending-drafts' && board.pending}
        <Card.Root class="min-w-0" data-card="pending-drafts">
          <Card.Header>
            <Card.Title>{m.dashboard_pending_title()}</Card.Title>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            {#if board.pending.total === 0}
              <p class="text-muted-foreground">{m.dashboard_pending_empty()}</p>
            {:else}
              <p data-total>{m.dashboard_pending_total({ count: board.pending.total })}</p>
              {@render counts(board.pending.counts)}
              <ul class="grid grid-cols-1 gap-3">
                {#each board.pending.latest as entry (`${entry.kind}/${entry.id}/${entry.locale}`)}
                  <li>
                    <a href={entry.href} class="group grid min-w-0 gap-1">
                      {@render title(entry)}
                      <span class="flex min-w-0 items-center gap-2">
                        {@render meta(entry.kind, entry.locale)}
                        <span class="text-muted-foreground ml-auto shrink-0 text-xs">
                          {scheduleTime(entry.at, board.timeZone)}
                        </span>
                      </span>
                    </a>
                  </li>
                {/each}
              </ul>
            {/if}
          </Card.Content>
        </Card.Root>
      {:else if card === 'scheduled' && board.scheduled}
        <Card.Root class="min-w-0" data-card="scheduled">
          <Card.Header>
            <Card.Title>{m.dashboard_scheduled_title()}</Card.Title>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            <p data-total>{m.dashboard_scheduled_total({ count: board.scheduled.total })}</p>
            {#if board.scheduled.trouble > 0}
              <p class="text-red-700 dark:text-red-400" data-trouble>
                {m.dashboard_scheduled_trouble({ count: board.scheduled.trouble })}
              </p>
            {/if}
            {@render counts(board.scheduled.counts)}
            <ul class="grid grid-cols-1 gap-3">
              {#each board.scheduled.next as entry (`${entry.kind}/${entry.id}/${entry.locale}`)}
                <li>
                  <a href={entry.href} class="group grid min-w-0 gap-1">
                    {@render title(entry)}
                    <span class="flex min-w-0 items-center gap-2">
                      {@render meta(entry.kind, entry.locale)}
                      {#if entry.status === 'failed'}
                        <Badge
                          class="ml-auto shrink-0 bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200"
                          data-failed
                        >
                          {m.schedule_failed_badge()}
                        </Badge>
                      {:else}
                        <span
                          class="ml-auto shrink-0 text-xs {entry.overdue
                            ? 'text-red-700 dark:text-red-400'
                            : 'text-muted-foreground'}"
                        >
                          {#if entry.overdue}{m.dashboard_scheduled_overdue()} ·{/if}
                          {scheduleTime(entry.at, board.timeZone)}
                        </span>
                      {/if}
                    </span>
                  </a>
                </li>
              {/each}
            </ul>
          </Card.Content>
        </Card.Root>
      {:else if card === 'recent-published' && board.recent}
        <Card.Root class="min-w-0" data-card="recent-published">
          <Card.Header>
            <Card.Title>{m.dashboard_recent_title()}</Card.Title>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            {#if board.recent.latest.length === 0}
              <p class="text-muted-foreground">{m.dashboard_recent_empty()}</p>
            {:else}
              <ul class="grid grid-cols-1 gap-3">
                {#each board.recent.latest as entry (`${entry.kind}/${entry.id}/${entry.locale}`)}
                  <li>
                    <a href={entry.href} class="group grid min-w-0 gap-1">
                      {@render title(entry)}
                      <span class="flex min-w-0 items-center gap-2">
                        {@render meta(entry.kind, entry.locale)}
                        <span class="text-muted-foreground ml-auto shrink-0 text-xs">
                          {scheduleTime(entry.at, board.timeZone)}
                        </span>
                      </span>
                    </a>
                  </li>
                {/each}
              </ul>
              <p class="text-muted-foreground flex flex-wrap gap-x-3 text-xs">
                {m.dashboard_recent_links()}
                {#each board.recent.links as link (link.kind)}
                  <a href={link.href} class="underline">{kindName(link.kind)}</a>
                {/each}
              </p>
            {/if}
          </Card.Content>
        </Card.Root>
      {:else if card === 'new-inquiries' && board.inquiries}
        <Card.Root class="min-w-0" data-card="new-inquiries">
          <Card.Header>
            <Card.Title>{m.dashboard_inquiries_title()}</Card.Title>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            {#if board.inquiries.total === 0}
              <p class="text-muted-foreground">
                {m.dashboard_inquiries_empty({ days: board.inquiries.days })}
                <a href="/inquiries" class="underline">{m.dashboard_inquiries_all()}</a>
              </p>
            {:else}
              <p>
                <a href={board.inquiries.href} class="underline" data-total>
                  {m.dashboard_inquiries_total({
                    days: board.inquiries.days,
                    count: board.inquiries.total,
                  })}
                </a>
              </p>
              <ul class="grid grid-cols-1 gap-3">
                {#each board.inquiries.latest as inquiry (inquiry.id)}
                  <li>
                    <a
                      href="/inquiries/{inquiry.id}"
                      class="flex min-w-0 items-baseline gap-2 hover:underline"
                    >
                      <span
                        class="max-w-[60%] min-w-0 shrink-0 truncate font-medium"
                        title={inquiry.name}
                        dir="auto"
                      >
                        {inquiry.name}
                      </span>
                      {#if inquiry.company}
                        <span
                          class="text-muted-foreground min-w-0 flex-1 truncate text-xs"
                          title={inquiry.company}
                          dir="auto"
                        >
                          {inquiry.company}
                        </span>
                      {/if}
                      <span class="text-muted-foreground ml-auto shrink-0 text-xs">
                        {scheduleTime(inquiry.createdAt, board.timeZone)}
                      </span>
                    </a>
                  </li>
                {/each}
              </ul>
            {/if}
          </Card.Content>
        </Card.Root>
      {:else if card === 'search-summary' && board.insights}
        {const search = $derived(board.insights.search)}
        <Card.Root class="min-w-0" data-card="search-summary">
          <Card.Header>
            <Card.Title>{m.dashboard_search_title()}</Card.Title>
            <Card.Description>
              {m.insights_range_days({ days: board.insights.days })}
              {#if search.country}
                <span data-country={search.country}>
                  · {m.dashboard_search_country({ country: countryName(search.country) })}
                </span>
              {/if}
            </Card.Description>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            {#if !search.hasData}
              <GscNote standing={search.standing} empty settings={board.insights.settings} />
            {:else}
              <dl class="grid grid-cols-2 gap-3" data-totals>
                {#each [{ key: 'clicks', label: m.insights_gsc_clicks(), value: number(search.totals.clicks) }, { key: 'impressions', label: m.insights_gsc_impressions(), value: number(search.totals.impressions) }, { key: 'ctr', label: m.insights_gsc_ctr(), value: percent(search.totals.ctr) }, { key: 'position', label: m.insights_gsc_position(), value: position(search.totals.position) }] as total (total.key)}
                  <div class="rounded-md border px-3 py-2" data-total={total.key}>
                    <dt class="text-muted-foreground text-xs">{total.label}</dt>
                    <dd class="text-xl font-semibold tabular-nums">{total.value}</dd>
                  </div>
                {/each}
              </dl>
              <GscNote
                standing={search.standing}
                empty={false}
                settings={board.insights.settings}
              />
            {/if}
            <p class="text-xs">
              <a href={search.href} class="underline">{m.dashboard_search_link()}</a>
            </p>
          </Card.Content>
        </Card.Root>
      {:else if card === 'conversion-summary' && board.insights}
        {const conversions = $derived(board.insights.conversions)}
        <Card.Root class="min-w-0" data-card="conversion-summary">
          <Card.Header>
            <Card.Title>{m.dashboard_conversion_title()}</Card.Title>
            <Card.Description>
              {m.insights_range_days({ days: board.insights.days })}
            </Card.Description>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            {#if !conversions.hasData}
              <Ga4Note standing={conversions.standing} empty settings={board.insights.settings} />
            {:else}
              <dl class="grid grid-cols-2 gap-3" data-totals>
                {#each [{ key: 'key-events', label: m.insights_ga4_key_events(), value: number(conversions.keyEvents) }, { key: 'sessions', label: m.insights_ga4_sessions(), value: number(conversions.sessions) }] as total (total.key)}
                  <div class="rounded-md border px-3 py-2" data-total={total.key}>
                    <dt class="text-muted-foreground text-xs">{total.label}</dt>
                    <dd class="text-xl font-semibold tabular-nums">{total.value}</dd>
                  </div>
                {/each}
              </dl>
              {#if conversions.events.length > 0}
                <div class="grid grid-cols-1 gap-1">
                  <p class="text-muted-foreground text-xs">{m.dashboard_conversion_top()}</p>
                  <ul class="grid grid-cols-1 gap-1 text-sm" data-events>
                    {#each conversions.events as event (event.event)}
                      <li class="flex min-w-0 items-baseline gap-2">
                        <span class="min-w-0 truncate font-mono text-xs" title={event.event}>
                          {event.event}
                        </span>
                        <span class="ml-auto shrink-0 tabular-nums">{number(event.keyEvents)}</span>
                      </li>
                    {/each}
                  </ul>
                </div>
              {:else}
                <p class="text-muted-foreground text-sm">{m.insights_ga4_events_empty()}</p>
              {/if}
              <Ga4Note
                standing={conversions.standing}
                empty={false}
                settings={board.insights.settings}
              />
            {/if}
            <p class="text-xs">
              <a href={conversions.href} class="underline">{m.dashboard_traffic_link()}</a>
            </p>
          </Card.Content>
        </Card.Root>
      {:else if card === 'popular-posts' && board.insights}
        {const popular = $derived(board.insights.popular)}
        <Card.Root class="min-w-0" data-card="popular-posts">
          <Card.Header>
            <Card.Title>{m.dashboard_popular_title()}</Card.Title>
            <Card.Description>
              {m.insights_range_days({ days: board.insights.days })}
            </Card.Description>
          </Card.Header>
          <Card.Content class="grid grid-cols-1 gap-3">
            {#if !popular.hasData}
              <Ga4Note standing={popular.standing} empty settings={board.insights.settings} />
            {:else}
              {#if popular.posts.length > 0}
                <ol class="grid grid-cols-1 gap-2 text-sm" data-posts>
                  {#each popular.posts as post (`${post.postId}/${post.locale}`)}
                    <li class="flex min-w-0 items-baseline gap-2">
                      <span class="min-w-0 truncate" title={post.path} dir="auto">
                        {#if board.postsEditable}
                          <a
                            href="/posts/{post.postId}?locale={encodeURIComponent(post.locale)}"
                            class="font-medium hover:underline"
                          >
                            {post.title}
                          </a>
                        {:else}
                          <span class="font-medium">{post.title}</span>
                        {/if}
                      </span>
                      <Badge variant="outline" class="shrink-0 font-mono text-xs">
                        {post.locale}
                      </Badge>
                      <span
                        class="ml-auto shrink-0 tabular-nums"
                        title={m.insights_ga4_views()}
                        data-views
                      >
                        {number(post.views)}
                      </span>
                    </li>
                  {/each}
                </ol>
              {:else}
                <p class="text-muted-foreground text-sm">{m.insights_ga4_posts_empty()}</p>
              {/if}
              <Ga4Note
                standing={popular.standing}
                empty={false}
                settings={board.insights.settings}
              />
            {/if}
            <p class="text-xs">
              <a href={popular.href} class="underline">{m.dashboard_traffic_link()}</a>
            </p>
          </Card.Content>
        </Card.Root>
      {/if}
    {/each}
  </div>
{/if}
