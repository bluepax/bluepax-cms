<script lang="ts">
  // The traffic and conversions panel (chapter 14, "看板"; docs/adr/0059): what GA4 counted in
  // the chosen range, from the local copy the daily sync fills. Conversions are GA4's key
  // events.
  import { plainNumber, shortDay } from '#lib/charts.ts';
  import LineChart from '#lib/components/charts/line-chart.svelte';
  import { GA4_LIMITS } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import type { SessionMetrics, TrafficReport } from '#lib/server/modules/insights/ga4-report.ts';
  import Ga4Note from './ga4-note.svelte';

  let {
    report,
    settings,
    editable,
  }: {
    report: TrafficReport;
    settings: string | null;
    /** Whether the account may edit posts: the popular posts then link to their editors. */
    editable: boolean;
  } = $props();

  const postHref = (postId: string, locale: string) =>
    `/posts/${postId}?locale=${encodeURIComponent(locale)}`;

  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const number = (value: number) => plainNumber(value, locale);
  const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
  // GA4 names its default channels in English; the ones it documents get a translation.
  const channels: Record<string, () => string> = {
    Direct: m.insights_ga4_channel_direct,
    'Organic Search': m.insights_ga4_channel_organic_search,
    'Paid Search': m.insights_ga4_channel_paid_search,
    'Organic Social': m.insights_ga4_channel_organic_social,
    'Paid Social': m.insights_ga4_channel_paid_social,
    Referral: m.insights_ga4_channel_referral,
    Email: m.insights_ga4_channel_email,
    'AI Assistant': m.insights_ga4_channel_ai_assistant,
    Display: m.insights_ga4_channel_display,
    'Organic Video': m.insights_ga4_channel_organic_video,
    'Paid Video': m.insights_ga4_channel_paid_video,
    'Organic Shopping': m.insights_ga4_channel_organic_shopping,
    'Paid Shopping': m.insights_ga4_channel_paid_shopping,
    Affiliates: m.insights_ga4_channel_affiliates,
    Unassigned: m.insights_ga4_channel_unassigned,
  };
  const hasData = $derived(report.daily.some((day) => day.sessions !== null));
  const labels = $derived(report.daily.map((day) => day.day));
  const totals = $derived([
    { key: 'sessions', label: m.insights_ga4_sessions(), value: number(report.totals.sessions) },
    {
      key: 'engagement',
      label: m.insights_ga4_engagement_rate(),
      value: percent(report.totals.engagementRate),
    },
    { key: 'views', label: m.insights_ga4_views(), value: number(report.totals.views) },
    {
      key: 'key-events',
      label: m.insights_ga4_key_events(),
      value: number(report.totals.keyEvents),
    },
    {
      key: 'users',
      label: m.insights_ga4_average_users(),
      value:
        report.totals.averageUsers === null ? '–' : number(Math.round(report.totals.averageUsers)),
    },
  ]);

  type Row = { key: string; label: string; mono?: boolean } & SessionMetrics;
  const lists = $derived<{ key: string; heading: string; rows: Row[] }[]>([
    {
      key: 'channels',
      heading: m.insights_ga4_channels(),
      rows: report.channels.map((row) => ({
        ...row,
        key: row.channel,
        label: channels[row.channel]?.() ?? row.channel,
      })),
    },
    {
      key: 'landing-pages',
      heading: m.insights_ga4_landing_pages(),
      rows: report.landingPages.map((row) => ({
        ...row,
        key: row.page,
        label: row.page,
        mono: true,
      })),
    },
  ]);
  const th = 'py-1.5 pr-3 font-normal whitespace-nowrap';
  const td = 'py-1.5 pr-3 text-right tabular-nums';
  const last = 'py-1.5 text-right tabular-nums';
</script>

<div class="grid grid-cols-1 gap-6" data-ga4="traffic">
  {#if !hasData}
    <Ga4Note standing={report.standing} empty {settings} />
  {:else}
    <dl class="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5" data-testid="ga4-totals">
      {#each totals as total (total.key)}
        <div class="rounded-md border px-3 py-2" data-total={total.key}>
          <dt class="text-muted-foreground text-xs">{total.label}</dt>
          <dd class="text-xl font-semibold tabular-nums">{total.value}</dd>
        </div>
      {/each}
    </dl>
    <Ga4Note standing={report.standing} empty={false} {settings} />

    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      <section class="grid min-w-0 grid-cols-1 content-start gap-2">
        <h3 class="text-sm font-medium">{m.insights_ga4_sessions_chart()}</h3>
        <LineChart
          title={m.insights_ga4_sessions_chart()}
          {labels}
          tick={shortDay}
          labelHeading={m.insights_ga4_day()}
          series={[
            { name: m.insights_ga4_sessions(), values: report.daily.map((d) => d.sessions) },
          ]}
          empty={m.insights_ga4_no_data()}
        />
      </section>
      <section class="grid min-w-0 grid-cols-1 content-start gap-2">
        <h3 class="text-sm font-medium">{m.insights_ga4_key_events_chart()}</h3>
        <LineChart
          title={m.insights_ga4_key_events_chart()}
          {labels}
          tick={shortDay}
          labelHeading={m.insights_ga4_day()}
          series={[
            { name: m.insights_ga4_key_events(), values: report.daily.map((d) => d.keyEvents) },
          ]}
          empty={m.insights_ga4_no_data()}
        />
      </section>
    </div>

    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      {#each lists as list (list.key)}
        <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-ga4-list={list.key}>
          <h3 class="font-medium">{list.heading}</h3>
          {#if list.rows.length > 0}
            <div class="overflow-x-auto">
              <table class="w-full text-left text-sm">
                <thead>
                  <tr class="text-muted-foreground border-b">
                    <th scope="col" class="{th} w-full">{list.heading}</th>
                    <th scope="col" class="{th} text-right">{m.insights_ga4_sessions()}</th>
                    <th scope="col" class="{th} text-right">
                      {m.insights_ga4_engaged_sessions()}
                    </th>
                    <th scope="col" class="py-1.5 text-right font-normal whitespace-nowrap">
                      {m.insights_ga4_key_events()}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {#each list.rows as row (row.key)}
                    <tr class="border-b last:border-0">
                      <td
                        class="max-w-0 truncate py-1.5 pr-3 {row.mono ? 'font-mono text-xs' : ''}"
                        title={row.label}
                        dir="auto"
                      >
                        {row.label}
                      </td>
                      <td class={td}>{number(row.sessions)}</td>
                      <td class={td}>{number(row.engagedSessions)}</td>
                      <td class={last}>{number(row.keyEvents)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p class="text-muted-foreground text-sm">{m.insights_ga4_list_empty()}</p>
          {/if}
        </section>
      {/each}

      <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-ga4-list="posts">
        <h3 class="font-medium">{m.insights_ga4_popular_posts()}</h3>
        {#if report.posts.length > 0}
          <div class="overflow-x-auto">
            <table class="w-full text-left text-sm">
              <thead>
                <tr class="text-muted-foreground border-b">
                  <th scope="col" class="{th} w-full">{m.insights_ga4_post()}</th>
                  <th scope="col" class="py-1.5 text-right font-normal whitespace-nowrap">
                    {m.insights_ga4_views()}
                  </th>
                </tr>
              </thead>
              <tbody>
                {#each report.posts as post (`${post.postId}/${post.locale}`)}
                  <tr class="border-b last:border-0">
                    <td class="max-w-0 truncate py-1.5 pr-3" title={post.path} dir="auto">
                      {#if editable}
                        <a
                          href={postHref(post.postId, post.locale)}
                          class="underline underline-offset-4"
                        >
                          {post.title}
                        </a>
                      {:else}
                        {post.title}
                      {/if}
                      <span class="text-muted-foreground text-xs">({post.locale})</span>
                    </td>
                    <td class={last}>{number(post.views)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p class="text-muted-foreground text-sm">{m.insights_ga4_posts_empty()}</p>
        {/if}
      </section>

      <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-ga4-list="events">
        <h3 class="font-medium">{m.insights_ga4_events()}</h3>
        {#if report.events.length > 0}
          <div class="overflow-x-auto">
            <table class="w-full text-left text-sm">
              <thead>
                <tr class="text-muted-foreground border-b">
                  <th scope="col" class="{th} w-full">{m.insights_ga4_event()}</th>
                  <th scope="col" class="py-1.5 text-right font-normal whitespace-nowrap">
                    {m.insights_ga4_key_events()}
                  </th>
                </tr>
              </thead>
              <tbody>
                {#each report.events as event (event.event)}
                  <tr class="border-b last:border-0">
                    <td class="max-w-0 truncate py-1.5 pr-3 font-mono text-xs" title={event.event}>
                      {event.event}
                    </td>
                    <td class={last}>{number(event.keyEvents)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p class="text-muted-foreground text-sm">{m.insights_ga4_events_empty()}</p>
        {/if}
      </section>
    </div>
    <p class="text-muted-foreground text-xs">
      {m.insights_ga4_conversion_note({ count: String(GA4_LIMITS.listed) })}
    </p>
  {/if}
</div>
