<script lang="ts">
  import { enhance } from '$app/forms';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { formatBytes } from '#lib/media.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type {
    MirrorFailure,
    MirrorState,
    MirrorStats,
  } from '#lib/server/modules/media/mirror.ts';
  import type { Verifications } from '#lib/server/modules/media/verification.ts';
  import { formatDateIn } from '#lib/ui.ts';
  import { r2ErrorText } from './r2-errors.ts';
  import { verifyErrorText } from './verify-texts.ts';

  // "存储状态" of chapter 10 (docs/adr/0029, 0030): the mode, files and space per location, what is
  // still to sync or failed, the backfill, the failed items with a retry and the full verification.
  let {
    mirror,
    verification,
    failuresShown,
    timeZone,
  }: {
    mirror: MirrorState & { stats: MirrorStats; failures: MirrorFailure[] };
    verification: Verifications;
    failuresShown: number;
    timeZone: string;
  } = $props();

  /** Keys the result lists of unsynced and unknown objects (the first ones only). */
  const LISTED_KEYS = 50;
  const latest = $derived(verification.latest);
  const running = $derived(latest?.status === 'queued' || latest?.status === 'running');
  const finished = $derived(verification.finished);
  const result = $derived(finished?.status === 'done' ? finished.result : null);
  const verifyPercent = $derived(
    latest?.total ? Math.floor((latest.checked / latest.total) * 100) : 0,
  );
  const localProblem = {
    missing: m.media_verify_local_missing,
    corrupt: m.media_verify_local_corrupt,
  };
  const r2Problem = { missing: m.media_verify_r2_missing, mismatch: m.media_verify_r2_mismatch };

  const stats = $derived(mirror.stats);
  const backfill = $derived(stats.backfill);
  // R2 is listed once mirroring was ever used, so files left there after switching off show.
  const showR2 = $derived(mirror.enabled || stats.mirrored.objects + stats.pending > 0);
  const percent = $derived(
    backfill && backfill.total > 0 ? Math.floor((backfill.synced / backfill.total) * 100) : 100,
  );
</script>

<Card.Root data-testid="storage-status">
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      {m.media_storage_status()}
      {#if mirror.paused}
        <Badge variant="destructive" data-testid="storage-mode">
          {m.media_storage_mirror_paused()}
        </Badge>
      {:else if mirror.enabled}
        <Badge variant="success" data-testid="storage-mode">{m.media_storage_mirror()}</Badge>
      {:else}
        <Badge variant="neutral" data-testid="storage-mode">{m.media_storage_local_only()}</Badge>
      {/if}
    </Card.Title>
    <Card.Description>{m.media_storage_status_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4 text-sm">
    <table class="w-full max-w-md text-left">
      <thead class="text-muted-foreground">
        <tr>
          <th class="py-1 text-xs font-medium">{m.media_storage_where()}</th>
          <th class="py-1 text-right text-xs font-medium">{m.media_storage_objects()}</th>
          <th class="py-1 text-right text-xs font-medium">{m.media_storage_bytes()}</th>
        </tr>
      </thead>
      <tbody>
        <tr data-testid="storage-local">
          <td class="py-1">{m.media_storage_local()}</td>
          <td class="py-1 text-right tabular-nums">{stats.local.objects}</td>
          <td class="py-1 text-right tabular-nums">{formatBytes(stats.local.bytes)}</td>
        </tr>
        {#if showR2}
          <tr data-testid="storage-r2">
            <td class="py-1">{m.media_storage_r2()}</td>
            <td class="py-1 text-right tabular-nums">{stats.mirrored.objects}</td>
            <td class="py-1 text-right tabular-nums">{formatBytes(stats.mirrored.bytes)}</td>
          </tr>
        {/if}
      </tbody>
    </table>

    {#if showR2 || stats.failed > 0}
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt class="text-muted-foreground">{m.media_storage_pending()}</dt>
        <dd class="tabular-nums" data-testid="storage-pending">{stats.pending}</dd>
        <dt class="text-muted-foreground">{m.media_storage_failed()}</dt>
        <dd class="tabular-nums" data-testid="storage-failed">{stats.failed}</dd>
      </dl>
    {/if}

    {#if backfill}
      <div class="grid max-w-md gap-1" data-testid="storage-backfill">
        <div class="flex justify-between gap-2">
          <span class="text-muted-foreground">{m.media_storage_backfill()}</span>
          <span class="tabular-nums">
            {m.media_storage_backfill_count({
              synced: String(backfill.synced),
              total: String(backfill.total),
            })}
          </span>
        </div>
        <div
          class="bg-muted h-2 overflow-hidden rounded-full"
          role="progressbar"
          aria-label={m.media_storage_backfill()}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div class="bg-primary h-full" style:width="{percent}%"></div>
        </div>
        {#if backfill.completedAt}
          <p class="text-muted-foreground text-xs">
            {m.media_storage_backfill_done({ time: formatDateIn(backfill.completedAt, timeZone) })}
          </p>
        {/if}
      </div>
    {/if}

    {#if stats.lastSyncedAt}
      <p class="text-muted-foreground text-xs">
        {m.media_storage_last_sync({ time: formatDateIn(stats.lastSyncedAt, timeZone) })}
      </p>
    {/if}

    {#if mirror.failures.length > 0}
      <section class="grid gap-2" aria-labelledby="failures-title">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="failures-title" class="text-sm font-medium">{m.media_storage_failures()}</h3>
            <p class="text-muted-foreground text-xs">{m.media_storage_retry_hint()}</p>
          </div>
          <form method="POST" action="?/mirrorRetry" {@attach enhance()}>
            <Button type="submit" variant="outline">{m.media_storage_retry()}</Button>
          </form>
        </div>
        <ul class="divide-y" data-testid="storage-failures">
          {#each mirror.failures as failure (`${failure.kind}:${failure.key}`)}
            <li class="grid gap-0.5 py-2">
              {#if failure.mediaId}
                <a
                  class="font-medium underline-offset-4 hover:underline"
                  href="/media/{failure.mediaId}"
                >
                  {failure.mediaName}
                </a>
              {:else}
                <span class="font-medium">
                  {m.media_storage_failure_delete({ key: failure.key })}
                </span>
              {/if}
              <span class="text-muted-foreground text-xs break-all">
                {failure.error ? r2ErrorText(failure.error) : ''}
                · {m.media_storage_failure_attempts({ count: String(failure.attempts) })}
                · {formatDateIn(failure.at, timeZone)}
              </span>
            </li>
          {/each}
        </ul>
        {#if stats.failed > mirror.failures.length}
          <p class="text-muted-foreground text-xs">
            {m.media_storage_failures_more({ count: String(failuresShown) })}
          </p>
        {/if}
      </section>
    {/if}

    {#if mirror.enabled || finished}
      <section class="grid gap-2" aria-labelledby="verify-title" data-testid="verify">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="verify-title" class="text-sm font-medium">{m.media_verify()}</h3>
            <p class="text-muted-foreground text-xs">{m.media_verify_hint()}</p>
          </div>
          <form method="POST" action="?/verifyStart" {@attach enhance()}>
            <Button type="submit" variant="outline" disabled={!mirror.active || running}>
              {m.media_verify_start()}
            </Button>
          </form>
        </div>
        {#if !mirror.active}
          <p class="text-muted-foreground text-xs">{m.media_verify_needs_mirror()}</p>
        {/if}

        {#if latest && running}
          <div class="grid max-w-md gap-1" data-testid="verify-progress">
            <span class="text-muted-foreground">
              {#if latest.status === 'queued'}
                {m.media_verify_queued()}
              {:else if latest.phase === 'listing'}
                {m.media_verify_listing()}
              {:else}
                {m.media_verify_progress({
                  checked: String(latest.checked),
                  total: String(latest.total ?? 0),
                })}
              {/if}
            </span>
            <div
              class="bg-muted h-2 overflow-hidden rounded-full"
              role="progressbar"
              aria-label={m.media_verify()}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={verifyPercent}
            >
              <div class="bg-primary h-full" style:width="{verifyPercent}%"></div>
            </div>
          </div>
        {:else if latest?.status === 'interrupted'}
          <p class="text-warning-text">{m.media_verify_interrupted()}</p>
        {/if}

        {#if finished?.finishedAt}
          <div class="grid gap-2" data-testid="verify-result">
            <p class="text-muted-foreground text-xs">
              {m.media_verify_last({ time: formatDateIn(finished.finishedAt, timeZone) })}
            </p>
            {#if result}
              <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt class="text-muted-foreground">{m.media_verify_checked()}</dt>
                <dd class="tabular-nums" data-testid="verify-checked">{result.checked}</dd>
                <dt class="text-muted-foreground">{m.media_verify_ok()}</dt>
                <dd class="tabular-nums" data-testid="verify-ok">{result.ok}</dd>
                <dt class="text-muted-foreground">{m.media_verify_reuploaded()}</dt>
                <dd class="tabular-nums" data-testid="verify-reuploaded">
                  {result.reuploaded.length}
                </dd>
                <dt class="text-muted-foreground">{m.media_verify_fetched()}</dt>
                <dd class="tabular-nums" data-testid="verify-fetched">{result.fetched.length}</dd>
                <dt class="text-muted-foreground">{m.media_verify_not_synced()}</dt>
                <dd class="tabular-nums" data-testid="verify-not-synced">
                  {result.notSynced.count}
                </dd>
                <dt class="text-muted-foreground">{m.media_verify_unrecoverable()}</dt>
                <dd class="tabular-nums" data-testid="verify-unrecoverable">
                  {result.unrecoverable.length}
                </dd>
                <dt class="text-muted-foreground">{m.media_verify_orphans()}</dt>
                <dd class="tabular-nums" data-testid="verify-orphans">{result.orphans.count}</dd>
              </dl>
              {#if result.unrecoverable.length > 0}
                <div class="grid gap-1">
                  <p class="text-destructive text-xs">{m.media_verify_unrecoverable_hint()}</p>
                  <ul class="divide-y" data-testid="verify-unrecoverable-list">
                    {#each result.unrecoverable as problem (problem.key)}
                      <li class="grid gap-0.5 py-2">
                        <a
                          class="font-medium break-all underline-offset-4 hover:underline"
                          href="/media/{problem.mediaId}"
                        >
                          {problem.key}
                        </a>
                        <span class="text-muted-foreground text-xs">
                          {[
                            problem.local ? localProblem[problem.local]() : null,
                            problem.r2 ? r2Problem[problem.r2]() : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </li>
                    {/each}
                  </ul>
                </div>
              {/if}
              {#if result.orphans.count > 0}
                <details class="text-xs">
                  <summary class="cursor-pointer">{m.media_verify_orphans()}</summary>
                  <p class="text-muted-foreground mt-1">
                    {m.media_verify_orphans_hint()}
                    {#if result.orphans.count > result.orphans.keys.length}
                      {m.media_verify_keys_hint({ count: String(LISTED_KEYS) })}
                    {/if}
                  </p>
                  <ul
                    class="mt-1 grid gap-0.5 font-mono break-all"
                    data-testid="verify-orphan-keys"
                  >
                    {#each result.orphans.keys as key (key)}
                      <li>{key}</li>
                    {/each}
                  </ul>
                </details>
              {/if}
            {:else}
              <p class="text-destructive text-xs" data-testid="verify-failed">
                {verifyErrorText(finished.error)}
              </p>
            {/if}
          </div>
        {:else if !running}
          <p class="text-muted-foreground text-xs">{m.media_verify_none()}</p>
        {/if}
      </section>
    {/if}
  </Card.Content>
</Card.Root>
