<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { arrivalToast, resultToast } from '#lib/toasts.svelte.ts';
  import { formatDate, keepValues } from '#lib/ui.ts';
  import { seoErrorText } from '../seo-text.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  type Result = {
    failed?: string;
    saved?: string;
    error?: string;
    changed?: number;
    updated?: number;
    failedFiles?: number;
  } | null;
  const result = $derived(form as Result);
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const purpose = (key: string) => messages[`seo_crawler_purpose_${key}`]?.() ?? key;
  const rangesError = (code: string) => messages[`seo_crawler_ranges_error_${code}`]?.() ?? code;

  resultToast(
    () => form,
    () => {
      if (result?.failed) return { error: true, text: seoErrorText(result.error) };
      if (result?.saved === 'refresh') {
        return {
          error: false,
          text: m.seo_crawlers_refreshed({
            updated: String(result.updated ?? 0),
            failed: String(result.failedFiles ?? 0),
          }),
        };
      }
      return result?.saved === 'save' ? { error: false, text: m.saved() } : null;
    },
  );
  arrivalToast(() => {
    if (page.url.searchParams.has('saved')) return { error: false, text: m.seo_crawler_saved() };
    return page.url.searchParams.has('deleted')
      ? { error: false, text: m.seo_crawler_deleted() }
      : null;
  });
</script>

<svelte:head>
  <title>{m.seo_crawlers()} · {m.app_name()}</title>
</svelte:head>

<Card.Root class="max-w-5xl">
  <Card.Header>
    <Card.Title>{m.seo_crawlers()}</Card.Title>
    <Card.Description>
      {m.seo_crawlers_hint()}
      {#if !data.counting}
        <span class="block" data-testid="crawlers-not-counting">
          {m.seo_crawlers_not_counting()}
        </span>
      {/if}
    </Card.Description>
  </Card.Header>
  <Card.Content class="grid grid-cols-1 gap-4">
    <form
      method="POST"
      action="?/save"
      {@attach enhance(keepValues)}
      class="grid grid-cols-1 gap-4"
    >
      <div class="relative overflow-x-auto">
        <table class="w-full min-w-[44rem] text-left text-sm" data-testid="crawlers">
          <thead>
            <tr class="text-muted-foreground border-b">
              <th scope="col" class="py-2 pr-3 text-xs font-medium whitespace-nowrap">
                {m.seo_crawler_name()}
              </th>
              <th scope="col" class="py-2 pr-3 text-xs font-medium whitespace-nowrap">
                {m.seo_crawler_ua_match()}
              </th>
              <th scope="col" class="py-2 pr-3 text-xs font-medium whitespace-nowrap">
                {m.seo_crawler_verification()}
              </th>
              <th scope="col" class="py-2 pr-3 text-center text-xs font-medium whitespace-nowrap">
                {m.seo_crawler_tracked()}
              </th>
              <th scope="col" class="py-2 text-center text-xs font-medium whitespace-nowrap">
                {m.seo_crawler_blocked()}
              </th>
            </tr>
          </thead>
          <tbody>
            {#each data.crawlers as crawler (crawler.id)}
              <tr class="border-b align-top last:border-0" data-crawler={crawler.token}>
                <td class="py-2 pr-3">
                  {#if crawler.builtin}
                    <span class="font-mono text-xs font-medium">{crawler.token}</span>
                  {:else}
                    <a href="/seo/crawlers/{crawler.id}" class="link font-mono text-xs font-medium">
                      {crawler.token}
                    </a>
                  {/if}
                  <span class="text-muted-foreground block text-xs">
                    {crawler.operator ? `${crawler.operator} · ` : ''}{purpose(crawler.purpose)}
                  </span>
                  {#if !crawler.builtin}
                    <Badge variant="secondary" class="mt-1">{m.seo_crawler_custom()}</Badge>
                  {/if}
                </td>
                <td class="py-2 pr-3">
                  {#if crawler.uaMatch}
                    <span class="font-mono text-xs" dir="ltr">{crawler.uaMatch}</span>
                  {:else}
                    <span class="text-muted-foreground text-xs">{m.seo_crawler_robots_only()}</span>
                  {/if}
                </td>
                <td class="py-2 pr-3 text-xs">
                  {#if crawler.verifyMethod === 'ip-ranges'}
                    <span>{m.seo_crawler_verify_ranges()}</span>
                    <span class="text-muted-foreground block" data-ranges={crawler.rangesFrom}>
                      {#if crawler.rangesFrom === 'official'}
                        {m.seo_crawler_ranges_official({
                          count: String(crawler.rangesCount),
                          at: formatDate(crawler.rangesFetchedAt),
                        })}
                      {:else if crawler.rangesFrom === 'builtin'}
                        {m.seo_crawler_ranges_shipped({
                          count: String(crawler.rangesCount),
                          day: data.shippedOn,
                        })}
                      {:else if crawler.rangesFrom === 'page'}
                        {m.seo_crawler_ranges_page({
                          count: String(crawler.rangesCount),
                          day: crawler.rangesPage?.checkedOn ?? '',
                        })}
                      {:else}
                        {m.seo_crawler_ranges_none()}
                      {/if}
                    </span>
                    {#if crawler.rangesError}
                      <span class="text-destructive block" data-ranges-error={crawler.rangesError}>
                        {m.seo_crawler_ranges_failed({
                          at: formatDate(crawler.rangesCheckedAt),
                          reason: rangesError(crawler.rangesError),
                        })}
                      </span>
                    {/if}
                    <span
                      class="text-muted-foreground block max-w-64 truncate font-mono"
                      dir="ltr"
                      title={crawler.verifySource ?? crawler.rangesPage?.url}
                    >
                      {crawler.verifySource ?? crawler.rangesPage?.url}
                    </span>
                  {:else if crawler.verifyMethod === 'reverse-dns'}
                    <span>{m.seo_crawler_verify_dns()}</span>
                    <span class="text-muted-foreground block font-mono" dir="ltr">
                      {crawler.verifyDomains.join(' ')}
                    </span>
                  {:else}
                    <span class="text-muted-foreground">{m.seo_crawler_verify_none()}</span>
                  {/if}
                </td>
                <td class="py-2 pr-3 text-center">
                  {#if crawler.countable}
                    <input
                      type="checkbox"
                      name="tracked"
                      value={crawler.id}
                      checked={crawler.tracked}
                      aria-label={m.seo_crawler_tracked_of({ name: crawler.token })}
                    />
                  {:else}
                    <span class="text-muted-foreground" aria-hidden="true">—</span>
                  {/if}
                </td>
                <td class="py-2 text-center">
                  {#if crawler.blockable}
                    <input
                      type="checkbox"
                      name="blocked"
                      value={crawler.id}
                      checked={crawler.blocked}
                      aria-label={m.seo_crawler_blocked_of({ name: crawler.token })}
                    />
                  {:else}
                    <span class="text-muted-foreground" aria-hidden="true">—</span>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <p class="text-muted-foreground text-xs">{m.seo_crawlers_ticks_hint()}</p>
      <div><Button type="submit">{m.save()}</Button></div>
    </form>
    <div class="flex flex-wrap items-center gap-3 border-t pt-4">
      {#if data.custom < data.maxCustom}
        <Button href="/seo/crawlers/new" variant="outline">{m.seo_crawler_add()}</Button>
      {/if}
      <form method="POST" action="?/refresh" {@attach enhance()}>
        <Button type="submit" variant="outline">{m.seo_crawlers_refresh()}</Button>
      </form>
      <span class="text-muted-foreground text-xs">
        {m.seo_crawlers_custom_count({
          count: String(data.custom),
          max: String(data.maxCustom),
        })}
      </span>
    </div>
  </Card.Content>
</Card.Root>
