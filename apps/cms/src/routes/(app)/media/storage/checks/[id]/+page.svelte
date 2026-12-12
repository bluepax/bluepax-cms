<script lang="ts">
  import { invalidate } from '$app/navigation';
  import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDateIn } from '#lib/ui.ts';
  import {
    checkErrorText,
    checkStateText,
    endText,
    fetchErrorText,
    problemText,
    sourceText,
  } from '../../check-texts.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const check = $derived(data.check);
  const result = $derived(check.result);
  const running = $derived(check.status === 'queued' || check.status === 'running');

  /** How often a queued or running check is reloaded. */
  const REFRESH_MS = 3_000;
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => void invalidate('app:storage-check'), REFRESH_MS);
    return () => clearInterval(timer);
  });

  const time = (value: Date | null) => formatDateIn(value, data.timeZone);
</script>

<svelte:head>
  <title>{m.media_check_report_title()} · {m.app_name()}</title>
</svelte:head>

<a
  href="/media/storage"
  class="text-muted-foreground hover:text-foreground mb-4 inline-flex items-center gap-1 text-sm"
>
  <ArrowLeftIcon class="size-4" />
  {m.media_storage()}
</a>
<h1 class="mb-2 flex items-center gap-2 text-2xl font-semibold">
  {m.media_check_report_title()}
  <Badge
    variant={check.status === 'failed'
      ? 'destructive'
      : check.status === 'done'
        ? 'secondary'
        : 'outline'}
    data-testid="report-state"
  >
    {checkStateText(check.status)}
  </Badge>
</h1>
<p class="text-muted-foreground mb-6 text-sm">
  {time(check.createdAt)} ·
  {check.source === 'api' ? m.media_check_source_api() : m.media_check_source_admin()} ·
  {check.urls
    ? m.media_check_custom_pages({ count: String(check.urls.length) })
    : m.media_check_default_pages()}
</p>

<div class="grid gap-6">
  {#if check.status === 'failed'}
    <p class="text-destructive text-sm" data-testid="report-failed">
      {checkErrorText(check.error)}
    </p>
  {:else if running}
    <p class="text-muted-foreground text-sm" data-testid="report-running">
      {#if check.status === 'queued'}
        {m.media_check_queued()}
      {:else if check.phase !== 'addresses'}
        {m.media_check_reading()}
      {:else}
        {m.media_check_progress({
          checked: String(check.checked),
          total: String(check.total ?? 0),
        })}
      {/if}
    </p>
  {/if}

  {#if result}
    <Card.Root class="max-w-3xl">
      <Card.Header>
        <Card.Title>{m.media_check_basis()}</Card.Title>
      </Card.Header>
      <Card.Content>
        <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="report-basis">
          <dt class="text-muted-foreground">{m.media_check_basis_origin()}</dt>
          <dd data-testid="report-origin">{endText(result.basis.origin)}</dd>
          <dt class="text-muted-foreground">{m.media_check_basis_local()}</dt>
          <dd class="font-mono break-all" dir="ltr">{result.basis.localBaseUrl}/</dd>
          <dt class="text-muted-foreground">{m.media_check_basis_r2()}</dt>
          <dd class="font-mono break-all" dir="ltr">
            {result.basis.r2BaseUrl ? `${result.basis.r2BaseUrl}/` : m.media_check_not_set()}
          </dd>
          <dt class="text-muted-foreground">{m.media_check_basis_private()}</dt>
          <dd>{result.basis.allowPrivate ? m.media_check_yes() : m.media_check_no()}</dd>
          <dt class="text-muted-foreground">{m.media_check_addresses()}</dt>
          <dd class="tabular-nums">{result.counts.addresses}</dd>
          <dt class="text-muted-foreground">{m.media_check_local()}</dt>
          <dd class="tabular-nums">{result.counts.local}</dd>
          <dt class="text-muted-foreground">{m.media_check_proxied()}</dt>
          <dd class="tabular-nums">{result.counts.proxied}</dd>
          <dt class="text-muted-foreground">{m.media_check_r2()}</dt>
          <dd class="tabular-nums">{result.counts.r2}</dd>
          <dt class="text-muted-foreground">{m.media_check_other()}</dt>
          <dd class="tabular-nums">{result.counts.other - result.counts.proxied}</dd>
          <dt class="text-muted-foreground">{m.media_check_mismatch()}</dt>
          <dd class="tabular-nums">{result.counts.mismatch}</dd>
          <dt class="text-muted-foreground">{m.media_check_unreachable()}</dt>
          <dd class="tabular-nums">{result.counts.unreachable}</dd>
          <dt class="text-muted-foreground">{m.media_check_stale()}</dt>
          <dd class="tabular-nums">{result.counts.stale}</dd>
          <dt class="text-muted-foreground">{m.media_check_skipped()}</dt>
          <dd class="tabular-nums">{result.counts.skipped}</dd>
        </dl>
      </Card.Content>
    </Card.Root>

    <Card.Root>
      <Card.Header>
        <Card.Title>{m.media_check_pages_title()}</Card.Title>
      </Card.Header>
      <Card.Content class="overflow-x-auto">
        <table class="w-full text-left text-sm" data-testid="report-pages">
          <thead class="text-muted-foreground">
            <tr>
              <th class="py-1 pr-3 font-normal">{m.media_check_col_page()}</th>
              <th class="py-1 pr-3 font-normal">{m.media_check_col_outcome()}</th>
              <th class="py-1 text-right font-normal">{m.media_check_col_found()}</th>
            </tr>
          </thead>
          <tbody>
            {#each result.pages as page, i (i)}
              <tr class="border-t align-top">
                <td class="py-1 pr-3 font-mono text-xs break-all" dir="ltr">
                  {page.url}
                  {#if page.finalUrl && page.finalUrl !== page.url}
                    <span class="text-muted-foreground block">
                      {m.media_check_redirected({ url: page.finalUrl })}
                    </span>
                  {/if}
                </td>
                <td class="py-1 pr-3 text-xs">
                  {#if page.error}
                    <span class="text-destructive">{fetchErrorText(page.error)}</span>
                  {:else}
                    {m.media_check_http({ status: String(page.status) })}
                    {#if page.truncated}
                      · {m.media_check_truncated()}
                    {/if}
                  {/if}
                </td>
                <td class="py-1 text-right tabular-nums">{page.addresses}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </Card.Content>
    </Card.Root>

    <Card.Root>
      <Card.Header>
        <Card.Title>{m.media_check_addresses_title()}</Card.Title>
        <Card.Description>{m.media_check_addresses_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="overflow-x-auto">
        {#if result.addresses.length === 0}
          <p class="text-muted-foreground text-sm">{m.media_check_none_found()}</p>
        {:else}
          <table class="w-full text-left text-sm" data-testid="report-addresses">
            <thead class="text-muted-foreground">
              <tr>
                <th class="py-1 pr-3 font-normal">{m.media_check_col_address()}</th>
                <th class="py-1 pr-3 font-normal whitespace-nowrap">{m.media_check_col_where()}</th>
                <th class="py-1 pr-3 font-normal whitespace-nowrap">
                  {m.media_check_col_expected()}
                </th>
                <th class="py-1 pr-3 font-normal whitespace-nowrap">
                  {m.media_check_col_answer()}
                </th>
                <th class="py-1 font-normal whitespace-nowrap">{m.media_check_col_problems()}</th>
              </tr>
            </thead>
            <tbody>
              {#each result.addresses as address (address.url)}
                <tr class="border-t align-top" data-testid="report-address">
                  <td class="py-1 pr-3 text-xs">
                    <span class="font-mono break-all" dir="ltr">{address.url}</span>
                    <span class="text-muted-foreground block">
                      {m.media_check_found_on({ count: String(address.pages.length) })}
                      {#if address.mediaId}
                        ·
                        <a class="underline underline-offset-4" href="/media/{address.mediaId}">
                          {m.media_check_media()}
                        </a>
                      {/if}
                    </span>
                    {#if Object.keys(address.headers).length > 0}
                      <details>
                        <summary class="text-muted-foreground cursor-pointer">
                          {m.media_check_headers()}
                        </summary>
                        <dl class="grid grid-cols-[auto_1fr] gap-x-2 font-mono" dir="ltr">
                          {#each Object.entries(address.headers) as [name, value] (name)}
                            <dt>{name}</dt>
                            <dd class="break-all">{value}</dd>
                          {/each}
                        </dl>
                      </details>
                    {/if}
                  </td>
                  <td
                    class="py-1 pr-3 text-xs whitespace-nowrap"
                    data-testid="report-address-source"
                  >
                    {sourceText(address.source, address.proxied)}
                  </td>
                  <td class="py-1 pr-3 text-xs whitespace-nowrap">
                    {address.expected ? endText(address.expected) : '—'}
                  </td>
                  <td class="min-w-24 py-1 pr-3 text-xs">
                    {#if address.status !== null}
                      {address.method === 'GET' ? 'GET' : 'HEAD'}
                      {m.media_check_http({ status: String(address.status) })}
                    {:else if address.error}
                      {fetchErrorText(address.error)}
                    {:else}
                      —
                    {/if}
                  </td>
                  <td class="py-1 text-xs" data-testid="report-address-problems">
                    <span class="flex flex-wrap gap-1">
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
                    </span>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </Card.Content>
    </Card.Root>
  {/if}
</div>
