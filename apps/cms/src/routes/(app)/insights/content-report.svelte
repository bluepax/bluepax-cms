<script lang="ts">
  // What a content panel shows (docs/adr/0056): when the content was last scanned, the button
  // that scans again, the number of problems over the chosen range, and the problems of the
  // latest scan by category. The content audit and content readiness share one scan.
  import { enhance } from '$app/forms';
  import { invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import { untrack } from 'svelte';
  import { shortDay } from '#lib/charts.ts';
  import LineChart from '#lib/components/charts/line-chart.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { CONTENT_LIMITS } from '#lib/insights.ts';
  import { rememberOpen } from '#lib/open-details.svelte.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type { ContentReport, IssueView } from '#lib/server/modules/insights/content-scans.ts';
  import { formatDate } from '#lib/ui.ts';

  interface Props {
    report: ContentReport;
    panel: 'audit' | 'readiness';
    /** What the scan action answered, if it was just used. */
    scan?: 'started' | 'running';
  }
  let { report, panel, scan }: Props = $props();

  const open = rememberOpen(`content-${untrack(() => panel)}`);

  /** How often the page asks whether the scan is still running. */
  const REFRESH_MS = 2_000;
  // Only the scan's state is asked for meanwhile; the page itself — every panel's queries — is
  // read again once, when the scan has ended (docs/adr/0062).
  $effect(() => {
    if (!report.running) return;
    let asking = false;
    const timer = setInterval(async () => {
      if (asking) return;
      asking = true;
      try {
        const answer = await fetch('/insights/scan-state', {
          headers: { accept: 'application/json' },
        });
        const state = answer.ok ? ((await answer.json()) as { running?: boolean }) : null;
        if (state && state.running === false) await invalidate('app:insights-content');
        // Signed out, or the module went off meanwhile: the page says so when read again.
        else if (!answer.ok && answer.status !== 0 && answer.status < 500) {
          clearInterval(timer);
          await invalidate('app:insights-content');
        }
      } catch {
        // The network: asked again at the next turn.
      } finally {
        asking = false;
      }
    }, REFRESH_MS);
    return () => clearInterval(timer);
  });

  const messages = m as unknown as Record<
    string,
    ((params?: Record<string, string>) => string) | undefined
  >;
  const text = (category: string, kind: 'title' | 'about') =>
    messages[`insights_issue_${category.replaceAll('-', '_')}_${kind}`]?.() ?? category;
  const kinds: Record<string, () => string> = {
    page: m.dashboard_kind_page,
    post: m.dashboard_kind_post,
    catalog_item: m.dashboard_kind_catalog_item,
  };
  const fields: Record<string, () => string> = {
    author: m.insights_schema_author,
    image: m.insights_schema_image,
    model: m.insights_schema_model,
  };

  const list = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  const names = (value: unknown, key: string) =>
    list(value)
      .map((entry) => String(entry[key] ?? ''))
      .join(m.list_separator());

  /** What exactly is wrong with one entry, in words; several lines for links. */
  function details(category: string, issue: IssueView): string[] {
    const d = issue.detail;
    switch (category) {
      case 'missing-translation':
        return [
          m.insights_issue_detail_from({
            languages: (d.from as string[] | undefined)?.join(m.list_separator()) ?? '',
          }),
        ];
      case 'long-title':
        return [
          m.insights_issue_detail_width({
            width: String(d.width),
            limit: String(CONTENT_LIMITS.titleWidth),
          }),
        ];
      case 'duplicate-title':
        return [
          m.insights_issue_detail_same({
            count: String(d.count),
            titles: names(d.others, 'title'),
          }),
        ];
      case 'missing-alt':
        return [
          m.insights_issue_detail_images({
            count: String(d.count),
            names: names(d.images, 'name'),
          }),
        ];
      case 'thin-content':
        return [
          m.insights_issue_detail_size({
            words: String(d.words),
            characters: String(d.characters),
          }),
        ];
      case 'broken-links':
      case 'redirected-links': {
        const links = list(d.links);
        const lines = links.map((link) =>
          category === 'redirected-links'
            ? m.insights_issue_detail_link_301({ url: String(link.url), to: String(link.to) })
            : link.status === 410
              ? m.insights_issue_detail_link_410({ url: String(link.url) })
              : m.insights_issue_detail_link_404({ url: String(link.url) }),
        );
        const more = Number(d.count ?? links.length) - links.length;
        if (more > 0) lines.push(m.insights_issue_detail_links_more({ count: String(more) }));
        return lines;
      }
      case 'incomplete-schema':
        return [
          m.insights_issue_detail_missing({
            fields: ((d.missing as string[] | undefined) ?? [])
              .map((field) => fields[field]?.() ?? field)
              .join(m.list_separator()),
          }),
        ];
      case 'stale':
        return [m.insights_issue_detail_stale({ date: formatDate(String(d.at)) })];
      default:
        return [];
    }
  }

  const days = $derived(report.trend.map((day) => day.day));
  const counted = $derived(report.trend.some((day) => day.count !== null));
  // The chosen range stays in the address after the action.
  const action = $derived(`?/scan${page.url.search ? `&${page.url.search.slice(1)}` : ''}`);
</script>

<div class="grid grid-cols-1 gap-4" data-content={panel}>
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="grid min-w-0 grid-cols-1 gap-1 text-sm">
      {#if report.scan}
        <p data-testid="scan-summary">
          {m.insights_content_last({
            time: formatDate(report.scan.finishedAt),
            scanned: String(report.scan.scanned),
            total: String(report.total),
          })}
        </p>
      {:else}
        <p data-testid="scan-summary">{m.insights_content_never()}</p>
      {/if}
      {#if report.running}
        <p class="text-muted-foreground" role="status" data-scan="running">
          {m.insights_content_running()}
        </p>
      {:else if scan === 'running'}
        <p class="text-muted-foreground" role="status">{m.insights_content_scan_busy()}</p>
      {:else if report.failed}
        <p class="text-destructive" role="status" data-scan="failed">
          {m.insights_content_failed()}
        </p>
      {/if}
    </div>
    <form method="POST" {action} {@attach enhance()}>
      <Button type="submit" variant="outline" size="sm" disabled={report.running}>
        {report.scan ? m.insights_content_scan() : m.insights_content_scan_first()}
      </Button>
    </form>
  </div>

  {#if report.scan}
    <LineChart
      title={panel === 'audit'
        ? m.insights_content_trend_audit()
        : m.insights_content_trend_readiness()}
      labels={days}
      tick={shortDay}
      labelHeading={m.insights_day()}
      series={[
        {
          name: m.insights_content_problems(),
          values: counted ? report.trend.map((day) => day.count) : [],
        },
      ]}
      empty={m.insights_content_trend_empty()}
    />

    <ul class="grid grid-cols-1 divide-y rounded-md border text-sm">
      {#each report.categories as category (category.category)}
        <li class="min-w-0" data-category={category.category} data-count={category.count}>
          {#if category.count === 0}
            <div class="flex items-baseline justify-between gap-3 px-3 py-2">
              <span>{text(category.category, 'title')}</span>
              <span class="text-muted-foreground text-xs">{m.insights_content_none()}</span>
            </div>
          {:else}
            <details bind:open={open[category.category]}>
              <summary
                class="flex cursor-pointer items-baseline justify-between gap-3 px-3 py-2 font-medium"
              >
                <span>{text(category.category, 'title')}</span>
                <span class="tabular-nums">{category.count}</span>
              </summary>
              <div class="grid grid-cols-1 gap-2 border-t px-3 py-2">
                <p class="text-muted-foreground text-xs">{text(category.category, 'about')}</p>
                <ul class="grid grid-cols-1 divide-y">
                  {#each category.issues as issue (issue.id)}
                    <li class="min-w-0 py-1.5">
                      {#if issue.href}
                        <a
                          href={issue.href}
                          class="link line-clamp-2"
                          dir={issue.dir}
                          title={issue.title}
                        >
                          {issue.title || m.dashboard_untitled()}
                        </a>
                      {:else}
                        <span class="line-clamp-2" dir={issue.dir}>
                          {issue.title || m.dashboard_untitled()}
                        </span>
                      {/if}
                      <span class="text-muted-foreground block text-xs">
                        {kinds[issue.kind]?.() ?? issue.kind} · {issue.locale}
                      </span>
                      {#each details(category.category, issue) as line, n (n)}
                        <span class="text-muted-foreground block text-xs break-words">{line}</span>
                      {/each}
                    </li>
                  {/each}
                </ul>
                {#if category.count > category.issues.length}
                  <p class="text-muted-foreground text-xs">
                    {m.insights_content_more({
                      count: String(category.count - category.issues.length),
                    })}
                  </p>
                {/if}
              </div>
            </details>
          {/if}
        </li>
      {/each}
    </ul>
    <p class="text-muted-foreground text-xs">{m.insights_content_only_live()}</p>
  {/if}
</div>
