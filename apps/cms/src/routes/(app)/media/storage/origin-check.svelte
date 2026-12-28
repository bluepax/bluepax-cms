<script lang="ts">
  import { enhance } from '$app/forms';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type {
    StorageCheckDigest,
    StorageCheckSummary,
  } from '#lib/server/modules/media/origin-check.ts';
  import { formatDateIn, keepValues, textareaClass } from '#lib/ui.ts';
  import {
    checkErrorText,
    checkStateText,
    endText,
    fetchErrorText,
    problemText,
    sourceText,
  } from './check-texts.ts';

  // "前台源站检查" of chapter 10 (docs/adr/0031): which pages are read, an optional list of pages,
  // the progress of a running check, the latest finished one (where the frontend's media come
  // from and the addresses with problems) and the earlier ones.
  let {
    check,
    currentOrigin,
    form,
    timeZone,
  }: {
    check: {
      latest: StorageCheckSummary | null;
      history: StorageCheckSummary[];
      report: StorageCheckDigest | null;
      allowPrivate: boolean;
      frontendBaseUrl: string;
      maxUrls: number;
    };
    currentOrigin: 'local' | 'r2';
    form: unknown;
    timeZone: string;
  } = $props();

  const latest = $derived(check.latest);
  const running = $derived(latest?.status === 'queued' || latest?.status === 'running');
  const percent = $derived(latest?.total ? Math.floor((latest.checked / latest.total) * 100) : 0);
  const report = $derived(check.report);
  const counts = $derived(report?.counts ?? null);
  const outdated = $derived(!!report?.basis && report.basis.origin !== currentOrigin);
  /** What the last start of a check was refused for, with the lines at fault. */
  const refused = $derived.by(() => {
    const result = form as {
      failed?: string;
      error?: string;
      details?: { invalid?: string[]; foreign?: string[]; tooMany?: number };
    } | null;
    return result?.failed === 'checkStart' && result.error === 'check_urls'
      ? (result.details ?? {})
      : null;
  });
  const problems = (summary: StorageCheckSummary) =>
    summary.counts
      ? summary.counts.mismatch + summary.counts.unreachable + summary.counts.stale
      : 0;
</script>

<Card.Root data-testid="origin-check">
  <Card.Header>
    <Card.Title>{m.media_check()}</Card.Title>
    <Card.Description>{m.media_check_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4 text-sm">
    <p class="text-muted-foreground text-xs" data-testid="check-private">
      {m.media_check_private({
        state: check.allowPrivate ? m.media_check_private_on() : m.media_check_private_off(),
      })}
      <a class="underline underline-offset-4" href="/integration">{m.nav_api()}</a>
    </p>

    <form method="POST" action="?/checkStart" {@attach enhance(keepValues)} class="grid gap-2">
      <Label for="check-urls">{m.media_check_urls()}</Label>
      <textarea
        id="check-urls"
        name="urls"
        class="{textareaClass} min-h-20 font-mono"
        dir="ltr"
        placeholder={`${check.frontendBaseUrl}/\n/about`}
        aria-invalid={refused ? true : undefined}
        aria-describedby="check-urls-hint"></textarea>
      <p id="check-urls-hint" class="text-muted-foreground text-xs">
        {m.media_check_urls_hint({
          max: String(check.maxUrls),
          base: check.frontendBaseUrl,
        })}
      </p>
      {#if refused}
        <div class="text-destructive grid gap-1 text-xs break-all" data-testid="check-refused">
          {#if refused.tooMany}
            <p>{m.media_check_too_many({ max: String(refused.tooMany) })}</p>
          {/if}
          {#if refused.invalid?.length}
            <p>{m.media_check_invalid_lines({ lines: refused.invalid.join(', ') })}</p>
          {/if}
          {#if refused.foreign?.length}
            <p>{m.media_check_foreign_lines({ lines: refused.foreign.join(', ') })}</p>
          {/if}
        </div>
      {/if}
      <div>
        <Button type="submit" variant="outline" disabled={running}>
          {m.media_check_start()}
        </Button>
      </div>
    </form>

    {#if latest && running}
      <div class="grid max-w-md gap-1" data-testid="check-progress">
        <span class="text-muted-foreground">
          {#if latest.status === 'queued'}
            {m.media_check_queued()}
          {:else if latest.phase !== 'addresses'}
            {m.media_check_reading()}
          {:else}
            {m.media_check_progress({
              checked: String(latest.checked),
              total: String(latest.total ?? 0),
            })}
          {/if}
        </span>
        <div
          class="bg-muted h-2 overflow-hidden rounded-full"
          role="progressbar"
          aria-label={m.media_check()}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div class="bg-primary h-full" style:width="{percent}%"></div>
        </div>
      </div>
    {:else if latest?.error === 'interrupted' && !latest.finishedAt}
      <p class="text-amber-700 dark:text-amber-500">{m.media_check_interrupted()}</p>
    {/if}

    {#if report?.finishedAt}
      <section class="grid gap-3" data-testid="check-result">
        <p class="text-muted-foreground text-xs">
          {m.media_check_last({
            time: formatDateIn(report.finishedAt, timeZone),
            origin: endText(report.basis?.origin ?? currentOrigin),
          })}
          {m.media_check_pages({
            read: String(report.pages - report.failedPages.length),
            total: String(report.pages),
          })}
        </p>
        {#if outdated}
          <p class="text-amber-700 dark:text-amber-500" data-testid="check-outdated">
            {m.media_check_outdated()}
          </p>
        {/if}
        {#if report.status === 'failed'}
          <p class="text-destructive" data-testid="check-failed">
            {checkErrorText(report.error)}
          </p>
        {/if}
        {#if report.failedPages.length > 0}
          <ul class="grid gap-0.5 text-xs break-all" data-testid="check-failed-pages">
            {#each report.failedPages as page (page.url)}
              <li>
                <span class="font-mono" dir="ltr">{page.url}</span>
                <span class="text-destructive">· {fetchErrorText(page.error ?? '')}</span>
              </li>
            {/each}
          </ul>
        {/if}

        {#if counts}
          <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1" data-testid="check-counts">
            <dt class="text-muted-foreground">{m.media_check_addresses()}</dt>
            <dd class="tabular-nums" data-testid="check-count-addresses">{counts.addresses}</dd>
            <dt class="text-muted-foreground">{m.media_check_local()}</dt>
            <dd class="tabular-nums" data-testid="check-count-local">{counts.local}</dd>
            <dt class="text-muted-foreground">{m.media_check_proxied()}</dt>
            <dd class="tabular-nums" data-testid="check-count-proxied">{counts.proxied}</dd>
            <dt class="text-muted-foreground">{m.media_check_r2()}</dt>
            <dd class="tabular-nums" data-testid="check-count-r2">{counts.r2}</dd>
            <dt class="text-muted-foreground">{m.media_check_other()}</dt>
            <dd class="tabular-nums" data-testid="check-count-other">
              {counts.other - counts.proxied}
            </dd>
            <dt class="text-muted-foreground">{m.media_check_mismatch()}</dt>
            <dd class="tabular-nums" data-testid="check-count-mismatch">{counts.mismatch}</dd>
            <dt class="text-muted-foreground">{m.media_check_unreachable()}</dt>
            <dd class="tabular-nums" data-testid="check-count-unreachable">
              {counts.unreachable}
            </dd>
            <dt class="text-muted-foreground">{m.media_check_stale()}</dt>
            <dd class="tabular-nums" data-testid="check-count-stale">{counts.stale}</dd>
            {#if counts.skipped > 0}
              <dt class="text-muted-foreground">{m.media_check_skipped()}</dt>
              <dd class="tabular-nums" data-testid="check-count-skipped">{counts.skipped}</dd>
            {/if}
          </dl>
        {/if}

        {#if report.status === 'done' && report.problemCount === 0}
          <p data-testid="check-clean">{m.media_check_clean()}</p>
        {:else if report.problems.length > 0}
          <div class="grid gap-1">
            <h3 class="text-sm font-medium">{m.media_check_problems()}</h3>
            <ul class="divide-y" data-testid="check-problems">
              {#each report.problems as address (address.url)}
                <li class="grid gap-1 py-2">
                  <span class="font-mono text-xs break-all" dir="ltr">{address.url}</span>
                  <span class="flex flex-wrap items-center gap-1 text-xs">
                    {#each address.problems as problem (problem)}
                      <Badge
                        variant={problem === 'mismatch' ? 'outline' : 'destructive'}
                        class={problem === 'mismatch'
                          ? 'border-amber-500 text-amber-700 dark:text-amber-400'
                          : ''}
                      >
                        {problemText(problem)}
                      </Badge>
                    {/each}
                    <span class="text-muted-foreground">
                      {[
                        sourceText(address.source, address.proxied),
                        address.expected
                          ? m.media_check_expected({ end: endText(address.expected) })
                          : null,
                        address.status !== null
                          ? m.media_check_http({ status: String(address.status) })
                          : address.error
                            ? fetchErrorText(address.error)
                            : null,
                        m.media_check_found_on({ count: String(address.pages.length) }),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </li>
              {/each}
            </ul>
            {#if report.problemCount > report.problems.length}
              <p class="text-muted-foreground text-xs">
                {m.media_check_problems_more({ count: String(report.problems.length) })}
              </p>
            {/if}
          </div>
        {/if}
        <div>
          <a
            class="text-sm underline underline-offset-4"
            href="/media/storage/checks/{report.id}"
            data-testid="check-report-link"
          >
            {m.media_check_report()}
          </a>
        </div>
      </section>
    {:else if !running}
      <p class="text-muted-foreground text-xs" data-testid="check-none">{m.media_check_none()}</p>
    {/if}

    {#if check.history.length > 1}
      <details class="text-xs" data-testid="check-history">
        <summary class="cursor-pointer">{m.media_check_history()}</summary>
        <table class="mt-2 w-full text-left">
          <thead class="text-muted-foreground">
            <tr>
              <th class="py-1 pr-2 font-normal">{m.media_check_col_time()}</th>
              <th class="py-1 pr-2 font-normal">{m.media_check_col_source()}</th>
              <th class="py-1 pr-2 font-normal">{m.media_check_col_state()}</th>
              <th class="py-1 font-normal">{m.media_check_col_result()}</th>
            </tr>
          </thead>
          <tbody>
            {#each check.history as item (item.id)}
              <tr class="border-t">
                <td class="py-1 pr-2">
                  <a
                    class="underline-offset-4 hover:underline"
                    href="/media/storage/checks/{item.id}"
                  >
                    {formatDateIn(item.createdAt, timeZone)}
                  </a>
                </td>
                <td class="py-1 pr-2">
                  {item.source === 'api'
                    ? m.media_check_source_api()
                    : m.media_check_source_admin()}
                </td>
                <td class="py-1 pr-2">{checkStateText(item.status)}</td>
                <td class="py-1">
                  {#if item.counts}
                    {m.media_check_result_summary({
                      pages: String(item.pages),
                      addresses: String(item.counts.addresses),
                      problems: String(problems(item)),
                    })}
                  {:else if item.status === 'failed'}
                    {checkErrorText(item.error)}
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </details>
    {/if}
  </Card.Content>
</Card.Root>
