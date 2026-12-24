<script lang="ts">
  // The Google service account and Search Console on the dashboards' settings (chapter 14,
  // "看板"; docs/adr/0058). The key is pasted once and never shown again: the page knows the
  // account's address and the last four characters of the key's ID only.
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { GscSettings } from '#lib/server/modules/insights/gsc.ts';
  import { formatDate, keepValues, selectClass, textareaClass } from '#lib/ui.ts';

  let { google, errorText }: { google: GscSettings; errorText: (code: string) => string } =
    $props();

  const sync = $derived(google.sync);
  const levels: Record<string, () => string> = {
    siteOwner: m.insights_gsc_level_owner,
    siteFullUser: m.insights_gsc_level_full,
    siteRestrictedUser: m.insights_gsc_level_restricted,
  };
  let chosen = $derived(google.property ?? '');

  // A test that fails stored its reason: the page has to read it again, which SvelteKit does
  // by itself only after a success (the same as the GA4 card).
  const afterTest: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'failure') await invalidateAll();
    };

  function confirmRemove(event: MouseEvent) {
    if (!confirm(m.insights_google_remove_confirm())) event.preventDefault();
  }
  function confirmBackfill(event: MouseEvent) {
    if (!confirm(m.insights_sync_backfill_confirm())) event.preventDefault();
  }
  function confirmProperty(event: MouseEvent) {
    const select = document.getElementById('gscProperty') as HTMLSelectElement | null;
    if (google.property && select && select.value !== google.property) {
      if (!confirm(m.insights_gsc_property_confirm())) event.preventDefault();
    }
  }
</script>

<Card.Root data-testid="insights-google">
  <Card.Header>
    <Card.Title>{m.insights_google()}</Card.Title>
    <Card.Description>{m.insights_google_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4 text-sm">
    {#if google.account}
      <dl class="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr]" data-google-account>
        <dt class="text-muted-foreground">{m.insights_google_email()}</dt>
        <dd class="font-mono text-xs break-all" data-testid="google-email">
          {google.account.clientEmail}
        </dd>
        <dt class="text-muted-foreground">{m.insights_google_key_id()}</dt>
        <dd class="font-mono text-xs" data-testid="google-key-id">…{google.account.keyIdTail}</dd>
        <dt class="text-muted-foreground">{m.insights_google_saved_at()}</dt>
        <dd>{formatDate(google.account.savedAt)}</dd>
      </dl>
      <p class="text-muted-foreground text-xs">{m.insights_google_email_hint()}</p>
    {/if}
    <form method="POST" action="?/googleSave" use:enhance class="grid gap-3">
      <Label for="googleKey">
        {google.account ? m.insights_google_key_replace() : m.insights_google_key()}
      </Label>
      <textarea
        id="googleKey"
        name="key"
        rows="5"
        required
        spellcheck="false"
        autocomplete="off"
        class="{textareaClass} font-mono text-xs"
        placeholder={'{ "type": "service_account", … }'}></textarea>
      <p class="text-muted-foreground text-xs">{m.insights_google_key_hint()}</p>
      <div class="flex flex-wrap gap-2">
        <Button type="submit">{m.insights_google_save()}</Button>
      </div>
    </form>
    {#if google.account}
      <form method="POST" action="?/googleRemove" use:enhance>
        <Button type="submit" variant="outline" onclick={confirmRemove}>
          {m.insights_google_remove()}
        </Button>
      </form>
    {/if}
  </Card.Content>
</Card.Root>

<Card.Root data-testid="insights-gsc">
  <Card.Header>
    <Card.Title>Google Search Console</Card.Title>
    <Card.Description>{m.insights_gsc_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4 text-sm">
    {#if !google.account}
      <p class="text-muted-foreground" data-testid="gsc-needs-key">{m.insights_gsc_needs_key()}</p>
    {:else}
      <form method="POST" action="?/gscTest" use:enhance={afterTest} class="grid gap-2">
        <div><Button type="submit" variant="outline">{m.insights_gsc_test()}</Button></div>
        <p class="text-muted-foreground text-xs" data-testid="gsc-test-state">
          {#if google.testError}
            {m.insights_gsc_test_failed({ reason: errorText(`google_${google.testError}`) })}
          {:else if google.testedAt}
            {m.insights_gsc_tested_at({ at: formatDate(google.testedAt) })}
          {:else}
            {m.insights_gsc_untested()}
          {/if}
        </p>
      </form>

      {#if google.testedAt}
        {#if google.properties.length === 0}
          <p data-testid="gsc-no-properties">{m.insights_gsc_no_properties()}</p>
        {:else}
          <form method="POST" action="?/gscProperty" use:enhance={keepValues} class="grid gap-3">
            <Label for="gscProperty">{m.insights_gsc_property()}</Label>
            <select id="gscProperty" name="property" class="{selectClass} max-w-lg" required>
              {#if !google.property}
                <option value="" selected disabled>{m.insights_gsc_property_choose()}</option>
              {/if}
              {#each google.properties as site (site.siteUrl)}
                <option value={site.siteUrl} selected={chosen === site.siteUrl}>
                  {site.siteUrl}
                  {levels[site.permissionLevel] ? `(${levels[site.permissionLevel]!()})` : ''}
                </option>
              {/each}
            </select>
            <p class="text-muted-foreground text-xs">{m.insights_gsc_property_hint()}</p>
            <div>
              <Button type="submit" onclick={confirmProperty}>
                {m.insights_gsc_property_save()}
              </Button>
            </div>
          </form>
        {/if}
      {/if}

      {#if google.property}
        <div class="grid gap-2 border-t pt-4" data-testid="gsc-sync-state">
          <h3 class="font-medium">{m.insights_gsc_sync()}</h3>
          <dl class="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr]">
            <dt class="text-muted-foreground">{m.insights_gsc_property()}</dt>
            <dd class="font-mono text-xs break-all">{google.property}</dd>
            <dt class="text-muted-foreground">{m.insights_gsc_sync_last()}</dt>
            <dd data-testid="gsc-last-success">
              {sync?.lastSuccessAt ? formatDate(sync.lastSuccessAt) : m.insights_gsc_sync_never()}
            </dd>
            {#if sync?.details.dataThrough}
              <dt class="text-muted-foreground">{m.insights_gsc_sync_through()}</dt>
              <dd>{sync.details.dataThrough}</dd>
            {/if}
            {#if sync?.error}
              <dt class="text-muted-foreground">{m.insights_gsc_sync_error()}</dt>
              <dd class="text-destructive" data-testid="gsc-sync-error">
                {errorText(`google_${sync.error}`)}
                {#if sync.lastAttemptAt}({formatDate(sync.lastAttemptAt)}){/if}
              </dd>
            {/if}
          </dl>
          {#if sync && sync.status !== 'idle'}
            <p class="text-muted-foreground" role="status" data-testid="gsc-sync-running">
              {m.insights_gsc_sync_running()}
            </p>
          {/if}
          <div class="flex flex-wrap gap-2">
            <form method="POST" action="?/gscSync" use:enhance={keepValues}>
              <Button type="submit" variant="outline" disabled={!google.testedAt}>
                {m.insights_gsc_sync_now()}
              </Button>
            </form>
            <form method="POST" action="?/gscBackfill" use:enhance={keepValues}>
              <Button
                type="submit"
                variant="outline"
                disabled={!google.testedAt}
                onclick={confirmBackfill}
                data-testid="gsc-backfill"
              >
                {m.insights_sync_backfill()}
              </Button>
            </form>
          </div>
          <p class="text-muted-foreground text-xs">
            {m.insights_gsc_sync_hint()}
            {m.insights_sync_backfill_hint()}
          </p>
        </div>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>
