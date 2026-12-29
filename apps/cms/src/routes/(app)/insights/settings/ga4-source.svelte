<script lang="ts">
  // GA4 on the dashboards' settings (chapter 14, "看板"; docs/adr/0059): the property ID is
  // typed in, the connection test asks Google for it with the shared authorization (docs/adr/0064), and a
  // test that passes starts the sync.
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { Ga4Settings } from '#lib/server/modules/insights/ga4.ts';
  import { formatDate, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';

  let {
    ga4,
    connected,
    granted,
    errorText,
  }: {
    ga4: Ga4Settings;
    /** Whether a Google account is authorized, and whether it granted the Analytics scope. */
    connected: boolean;
    granted: boolean;
    errorText: (code: string) => string;
  } = $props();

  const sync = $derived(ga4.sync);

  // A test that fails is an answer too: the page has to read the stored reason again, which
  // SvelteKit does by itself only after a success.
  const afterTest: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'failure') await invalidateAll();
    };

  function confirmProperty(event: MouseEvent) {
    const input = document.getElementById('ga4Property') as HTMLInputElement | null;
    if (ga4.propertyId && input && input.value.trim() !== ga4.propertyId) {
      confirmSubmit(event, m.insights_ga4_property_confirm());
    }
  }
  function confirmBackfill(event: MouseEvent) {
    confirmSubmit(event, m.insights_sync_backfill_confirm());
  }
  function confirmRemove(event: MouseEvent) {
    confirmSubmit(event, m.insights_ga4_remove_confirm());
  }
</script>

<Card.Root data-testid="insights-ga4">
  <Card.Header>
    <Card.Title>Google Analytics 4</Card.Title>
    <Card.Description>{m.insights_ga4_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4 text-sm">
    {#if !connected}
      <p class="text-muted-foreground" data-testid="ga4-needs-key">{m.insights_ga4_needs_key()}</p>
    {:else if !granted}
      <p class="text-destructive" data-testid="ga4-scope-missing">
        {m.insights_google_error_scope_missing()}
      </p>
    {:else}
      <form method="POST" action="?/ga4Property" {@attach enhance(keepValues)} class="grid gap-3">
        <Label for="ga4Property">{m.insights_ga4_property()}</Label>
        <Input
          id="ga4Property"
          name="property"
          inputmode="numeric"
          autocomplete="off"
          required
          class="max-w-xs font-mono"
          placeholder="123456789"
          value={ga4.propertyId ?? ''}
        />
        <p class="text-muted-foreground text-xs">{m.insights_ga4_property_hint()}</p>
        <div>
          <Button type="submit" onclick={confirmProperty}>{m.insights_ga4_property_save()}</Button>
        </div>
      </form>

      {#if ga4.propertyId}
        <form method="POST" action="?/ga4Test" {@attach enhance(afterTest)} class="grid gap-2">
          <div><Button type="submit" variant="outline">{m.insights_ga4_test()}</Button></div>
          <p class="text-muted-foreground text-xs" data-testid="ga4-test-state">
            {#if ga4.testError}
              {m.insights_ga4_test_failed({ reason: errorText(`google_ga4_${ga4.testError}`) })}
            {:else if ga4.testedAt}
              {m.insights_ga4_tested_at({ at: formatDate(ga4.testedAt) })}
            {:else}
              {m.insights_ga4_untested()}
            {/if}
          </p>
        </form>

        {#if ga4.testedAt}
          <div class="grid gap-2 border-t pt-4" data-testid="ga4-sync-state">
            <h3 class="font-medium">{m.insights_gsc_sync()}</h3>
            <dl class="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr]">
              <dt class="text-muted-foreground">{m.insights_ga4_property()}</dt>
              <dd class="font-mono text-xs">{ga4.propertyId}</dd>
              {#if ga4.timeZone}
                <dt class="text-muted-foreground">{m.insights_ga4_time_zone()}</dt>
                <dd>{ga4.timeZone}</dd>
              {/if}
              <dt class="text-muted-foreground">{m.insights_gsc_sync_last()}</dt>
              <dd data-testid="ga4-last-success">
                {sync?.lastSuccessAt ? formatDate(sync.lastSuccessAt) : m.insights_gsc_sync_never()}
              </dd>
              {#if sync?.details.dataThrough}
                <dt class="text-muted-foreground">{m.insights_gsc_sync_through()}</dt>
                <dd>{sync.details.dataThrough}</dd>
              {/if}
              {#if sync?.error}
                <dt class="text-muted-foreground">{m.insights_gsc_sync_error()}</dt>
                <dd class="text-destructive" data-testid="ga4-sync-error">
                  {errorText(`google_ga4_${sync.error}`)}
                  {#if sync.lastAttemptAt}({formatDate(sync.lastAttemptAt)}){/if}
                </dd>
              {/if}
            </dl>
            {#if sync && sync.status !== 'idle'}
              <p class="text-muted-foreground" role="status" data-testid="ga4-sync-running">
                {m.insights_gsc_sync_running()}
              </p>
            {/if}
            <div class="flex flex-wrap gap-2">
              <form method="POST" action="?/ga4Sync" {@attach enhance(keepValues)}>
                <Button type="submit" variant="outline">{m.insights_gsc_sync_now()}</Button>
              </form>
              <form method="POST" action="?/ga4Backfill" {@attach enhance(keepValues)}>
                <Button
                  type="submit"
                  variant="outline"
                  onclick={confirmBackfill}
                  data-testid="ga4-backfill"
                >
                  {m.insights_sync_backfill()}
                </Button>
              </form>
            </div>
            <p class="text-muted-foreground text-xs">
              {m.insights_ga4_sync_hint()}
              {m.insights_sync_backfill_hint()}
            </p>
          </div>
        {/if}

        <form method="POST" action="?/ga4Remove" {@attach enhance()}>
          <Button type="submit" variant="outline" onclick={confirmRemove}>
            {m.insights_ga4_remove()}
          </Button>
        </form>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>
