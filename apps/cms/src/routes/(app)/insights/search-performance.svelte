<script lang="ts">
  // The search performance panel (chapter 14, "看板"; docs/adr/0058): what Google Search
  // Console counted in the chosen range, from the local copy the daily sync fills.
  import { plainNumber, shortDay } from '#lib/charts.ts';
  import LineChart from '#lib/components/charts/line-chart.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import type {
    SearchMetrics,
    SearchPerformance,
  } from '#lib/server/modules/insights/gsc-report.ts';
  import { selectClass } from '#lib/ui.ts';
  import GscNote from './gsc-note.svelte';

  let {
    report,
    days,
    defaultCountry,
    settings,
  }: {
    report: SearchPerformance;
    days: number;
    /** The dashboards' default country, offered even without rows. */
    defaultCountry: string;
    settings: string | null;
  } = $props();

  const locale = $derived(getLocale() === 'zh' ? 'zh-CN' : 'en');
  const regions = $derived(new Intl.DisplayNames(locale, { type: 'region' }));
  const languages = $derived(new Intl.DisplayNames(locale, { type: 'language' }));
  const countryName = (code: string) => {
    if (code === 'ZZ') return m.insights_gsc_country_unknown();
    try {
      return regions.of(code) ?? code;
    } catch {
      return code;
    }
  };
  const languageName = (code: string | null) => {
    if (code === null) return m.insights_gsc_language_other();
    try {
      return `${languages.of(code) ?? code} (${code})`;
    } catch {
      return code;
    }
  };
  const devices: Record<string, () => string> = {
    desktop: m.insights_gsc_device_desktop,
    mobile: m.insights_gsc_device_mobile,
    tablet: m.insights_gsc_device_tablet,
  };
  const options = $derived(
    [...new Set([defaultCountry, report.country, ...report.countries])]
      .filter((code) => code !== '')
      .map((code) => ({ code, name: countryName(code) }))
      .sort((a, b) => a.name.localeCompare(b.name, locale)),
  );
  const number = (value: number) => plainNumber(value, locale);
  const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
  const position = (value: number | null) => (value === null ? '–' : value.toFixed(1));
  const path = (page: string) => {
    try {
      const url = new URL(page);
      return `${url.pathname}${url.search}`;
    } catch {
      return page;
    }
  };
  const hasData = $derived(report.daily.some((day) => day.clicks !== null));
  const labels = $derived(report.daily.map((day) => day.day));

  type Row = { key: string; label: string; title?: string; mono?: boolean } & SearchMetrics;
  const lists = $derived<{ key: string; heading: string; rows: Row[] | null }[]>([
    {
      key: 'queries',
      heading: m.insights_gsc_queries(),
      rows: report.queries?.map((row) => ({ ...row, key: row.query, label: row.query })) ?? null,
    },
    {
      key: 'pages',
      heading: m.insights_gsc_pages(),
      rows:
        report.pages?.map((row) => ({
          ...row,
          key: row.page,
          label: path(row.page),
          title: row.page,
          mono: true,
        })) ?? null,
    },
    {
      key: 'countries',
      heading: m.insights_gsc_countries(),
      rows: report.byCountry.map((row) => ({
        ...row,
        key: row.country,
        label: countryName(row.country),
      })),
    },
    {
      key: 'devices',
      heading: m.insights_gsc_devices(),
      rows: report.devices.map((row) => ({
        ...row,
        key: row.device,
        label: devices[row.device]?.() ?? row.device,
      })),
    },
    {
      key: 'languages',
      heading: m.insights_gsc_languages(),
      rows:
        report.languages?.map((row) => ({
          ...row,
          key: row.locale ?? '',
          label: languageName(row.locale),
        })) ?? null,
    },
  ]);
  const th = 'py-1.5 pr-3 text-xs font-medium whitespace-nowrap';
  const td = 'py-1.5 pr-3 text-right tabular-nums';
</script>

<div class="grid grid-cols-1 gap-6" data-gsc="search">
  <form method="GET" class="flex flex-wrap items-center gap-2 text-sm" data-sveltekit-reset="false">
    <input type="hidden" name="days" value={days} />
    <label for="gsc-country" class="text-muted-foreground">{m.insights_gsc_country()}</label>
    <select id="gsc-country" name="country" class="{selectClass} w-auto max-w-56">
      <option value="all" selected={report.country === ''}>{m.insights_country_all()}</option>
      {#each options as option (option.code)}
        <option value={option.code} selected={report.country === option.code}>
          {option.name}
        </option>
      {/each}
    </select>
    <Button type="submit" variant="outline" size="sm">{m.insights_gsc_apply()}</Button>
  </form>

  {#if !hasData}
    <GscNote standing={report.standing} empty {settings} />
  {:else}
    <dl class="grid grid-cols-2 gap-4 sm:grid-cols-4" data-testid="gsc-totals">
      {#each [{ key: 'clicks', label: m.insights_gsc_clicks(), value: number(report.totals.clicks) }, { key: 'impressions', label: m.insights_gsc_impressions(), value: number(report.totals.impressions) }, { key: 'ctr', label: m.insights_gsc_ctr(), value: percent(report.totals.ctr) }, { key: 'position', label: m.insights_gsc_position(), value: position(report.totals.position) }] as total (total.key)}
        <div class="rounded-md border px-3 py-2" data-total={total.key}>
          <dt class="text-muted-foreground text-xs">{total.label}</dt>
          <dd class="text-xl font-semibold tabular-nums">{total.value}</dd>
        </div>
      {/each}
    </dl>
    <GscNote standing={report.standing} empty={false} {settings} />

    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      <section class="grid min-w-0 grid-cols-1 content-start gap-2">
        <h3 class="text-sm font-medium">{m.insights_gsc_clicks_chart()}</h3>
        <LineChart
          title={m.insights_gsc_clicks_chart()}
          {labels}
          tick={shortDay}
          labelHeading={m.insights_gsc_day()}
          series={[{ name: m.insights_gsc_clicks(), values: report.daily.map((d) => d.clicks) }]}
          empty={m.insights_gsc_no_data()}
        />
      </section>
      <section class="grid min-w-0 grid-cols-1 content-start gap-2">
        <h3 class="text-sm font-medium">{m.insights_gsc_impressions_chart()}</h3>
        <LineChart
          title={m.insights_gsc_impressions_chart()}
          {labels}
          tick={shortDay}
          labelHeading={m.insights_gsc_day()}
          series={[
            { name: m.insights_gsc_impressions(), values: report.daily.map((d) => d.impressions) },
          ]}
          empty={m.insights_gsc_no_data()}
        />
      </section>
    </div>

    {#if report.queries === null}
      <p class="text-muted-foreground text-sm" data-testid="gsc-scope-note">
        {m.insights_gsc_scope_note()}
      </p>
    {/if}

    <div class="grid grid-cols-1 gap-8 lg:grid-cols-2">
      {#each lists as list (list.key)}
        {#if list.rows !== null}
          <section class="grid min-w-0 grid-cols-1 content-start gap-3" data-gsc-list={list.key}>
            <h3 class="font-medium">{list.heading}</h3>
            {#if list.rows.length > 0}
              <div class="relative overflow-x-auto">
                <table class="w-full text-left text-sm">
                  <thead>
                    <tr class="text-muted-foreground border-b">
                      <th scope="col" class="{th} w-full">{list.heading}</th>
                      <th scope="col" class="{th} text-right">{m.insights_gsc_clicks()}</th>
                      <th scope="col" class="{th} text-right">{m.insights_gsc_impressions()}</th>
                      <th scope="col" class="{th} text-right">{m.insights_gsc_ctr()}</th>
                      <th
                        scope="col"
                        class="py-1.5 text-right text-xs font-medium whitespace-nowrap"
                      >
                        {m.insights_gsc_position()}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each list.rows as row (row.key)}
                      <tr class="border-b last:border-0">
                        <td
                          class="max-w-0 truncate py-1.5 pr-3 {row.mono ? 'font-mono text-xs' : ''}"
                          title={row.title ?? row.label}
                          dir="auto"
                        >
                          {row.label}
                        </td>
                        <td class={td}>{number(row.clicks)}</td>
                        <td class={td}>{number(row.impressions)}</td>
                        <td class={td}>{percent(row.ctr)}</td>
                        <td class="py-1.5 text-right tabular-nums">{position(row.position)}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {:else}
              <p class="text-muted-foreground text-sm">{m.insights_gsc_list_empty()}</p>
            {/if}
          </section>
        {/if}
      {/each}
    </div>
    <p class="text-muted-foreground text-xs">{m.insights_gsc_lists_note()}</p>
  {/if}
</div>
