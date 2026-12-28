<script lang="ts">
  // The authorization of a Google account and Search Console on the dashboards' settings
  // (chapter 14, "看板"; docs/adr/0058, 0064). The client secret is entered once and never
  // shown again, and the refresh token never reaches the page at all: it knows the client ID,
  // the last four characters of the secret and the address of the account that agreed.
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { GoogleAuthSettings } from '#lib/server/modules/insights/google-auth.ts';
  import type { GscSettings } from '#lib/server/modules/insights/gsc.ts';
  import { formatDate, keepValues, selectClass } from '#lib/ui.ts';

  let {
    auth,
    google,
    errorText,
  }: { auth: GoogleAuthSettings; google: GscSettings; errorText: (code: string) => string } =
    $props();

  const sync = $derived(google.sync);
  const grant = $derived(auth.grant);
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

  // "Sign in with Google" answers with a redirect to Google, which is another site: the
  // browser has to go there itself.
  const toGoogle: SubmitFunction =
    () =>
    async ({ update, result }) => {
      if (result.type === 'redirect') window.location.assign(result.location);
      else await update({ reset: false });
    };

  function confirmClient(event: MouseEvent) {
    if (grant && !confirm(m.insights_google_client_replace_confirm())) event.preventDefault();
  }
  function confirmClientRemove(event: MouseEvent) {
    if (!confirm(m.insights_google_client_remove_confirm())) event.preventDefault();
  }
  function confirmDisconnect(event: MouseEvent) {
    if (!confirm(m.insights_google_disconnect_confirm())) event.preventDefault();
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

<Card.Root data-testid="insights-google" id="insights-google">
  <Card.Header>
    <Card.Title>{m.insights_google()}</Card.Title>
    <Card.Description>{m.insights_google_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4 text-sm">
    <div class="grid gap-1">
      <span class="text-muted-foreground">{m.insights_google_callback()}</span>
      <code class="bg-muted rounded-md px-2 py-1 text-xs break-all" data-testid="google-callback">
        {auth.callback}
      </code>
      <p class="text-muted-foreground text-xs">{m.insights_google_callback_hint()}</p>
      {#if !auth.callbackUsable}
        <p class="text-destructive text-xs" data-testid="google-callback-unusable">
          {m.insights_google_callback_unusable()}
        </p>
      {/if}
    </div>

    {#if auth.client}
      <dl class="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr]" data-google-client>
        <dt class="text-muted-foreground">{m.insights_google_client_id()}</dt>
        <dd class="font-mono text-xs break-all" data-testid="google-client-id">
          {auth.client.clientId}
        </dd>
        <dt class="text-muted-foreground">{m.insights_google_client_secret()}</dt>
        <dd class="font-mono text-xs" data-testid="google-client-secret">
          …{auth.client.secretTail}
        </dd>
        <dt class="text-muted-foreground">{m.insights_google_saved_at()}</dt>
        <dd>{formatDate(auth.client.savedAt)}</dd>
      </dl>

      <div class="grid gap-3 border-t pt-4" data-testid="google-grant">
        {#if grant}
          <dl class="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr]">
            <dt class="text-muted-foreground">{m.insights_google_account()}</dt>
            <dd class="font-mono text-xs break-all" data-testid="google-email">
              {grant.email || m.insights_google_account_unknown()}
            </dd>
            <dt class="text-muted-foreground">{m.insights_google_connected_by()}</dt>
            <dd data-testid="google-connected-by">
              {m.insights_google_connected_by_value({
                name: grant.connectedByName,
                at: formatDate(grant.connectedAt),
              })}
            </dd>
            <dt class="text-muted-foreground">{m.insights_google_permissions()}</dt>
            <dd>
              <ul class="grid gap-1" data-testid="google-scopes">
                {#each [['Search Console', grant.searchConsole], ['Google Analytics', grant.analytics]] as const as [name, granted] (name)}
                  <li class={granted ? '' : 'text-destructive'} data-granted={granted}>
                    {name} —
                    {granted
                      ? m.insights_google_scope_granted()
                      : m.insights_google_scope_missing()}
                  </li>
                {/each}
              </ul>
            </dd>
          </dl>
          {#if grant.lostAt}
            <p class="text-destructive" role="status" data-testid="google-lost">
              {m.insights_google_lost({ at: formatDate(grant.lostAt) })}
              {#if grant.likelyTesting}{m.insights_google_lost_testing()}{/if}
            </p>
          {/if}
        {/if}
        <div class="flex flex-wrap gap-2">
          <form method="POST" action="?/googleConnect" {@attach enhance(toGoogle)}>
            <Button type="submit" variant={grant && !grant.lostAt ? 'outline' : 'default'}>
              {grant ? m.insights_google_reconnect() : m.insights_google_connect()}
            </Button>
          </form>
          {#if grant}
            <form method="POST" action="?/googleDisconnect" {@attach enhance()}>
              <Button type="submit" variant="outline" onclick={confirmDisconnect}>
                {m.insights_google_disconnect()}
              </Button>
            </form>
          {/if}
        </div>
        <p class="text-muted-foreground text-xs">
          {grant ? m.insights_google_reconnect_hint() : m.insights_google_connect_hint()}
        </p>
      </div>
    {/if}

    <form
      method="POST"
      action="?/googleClientSave"
      {@attach enhance()}
      class="grid gap-3 {auth.client ? 'border-t pt-4' : ''}"
    >
      {#if auth.client}<h3 class="font-medium">{m.insights_google_client_replace()}</h3>{/if}
      <Label for="googleClientId">{m.insights_google_client_id()}</Label>
      <Input
        id="googleClientId"
        name="clientId"
        required
        spellcheck="false"
        autocomplete="off"
        class="max-w-lg font-mono text-xs"
        placeholder="1234567890-abc….apps.googleusercontent.com"
      />
      <Label for="googleClientSecret">{m.insights_google_client_secret()}</Label>
      <Input
        id="googleClientSecret"
        name="clientSecret"
        type="password"
        required
        autocomplete="off"
        class="max-w-lg font-mono text-xs"
      />
      <p class="text-muted-foreground text-xs">{m.insights_google_client_hint()}</p>
      <div class="flex flex-wrap gap-2">
        <Button type="submit" variant={auth.client ? 'outline' : 'default'} onclick={confirmClient}>
          {m.insights_google_client_save()}
        </Button>
      </div>
    </form>
    {#if auth.client}
      <form method="POST" action="?/googleClientRemove" {@attach enhance()}>
        <Button type="submit" variant="outline" onclick={confirmClientRemove}>
          {m.insights_google_client_remove()}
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
    {#if !grant}
      <p class="text-muted-foreground" data-testid="gsc-needs-key">{m.insights_gsc_needs_key()}</p>
    {:else if !grant.searchConsole}
      <p class="text-destructive" data-testid="gsc-scope-missing">
        {m.insights_google_error_scope_missing()}
      </p>
    {:else}
      <form method="POST" action="?/gscTest" {@attach enhance(afterTest)} class="grid gap-2">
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
          <form
            method="POST"
            action="?/gscProperty"
            {@attach enhance(keepValues)}
            class="grid gap-3"
          >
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
            <form method="POST" action="?/gscSync" {@attach enhance(keepValues)}>
              <Button type="submit" variant="outline" disabled={!google.testedAt}>
                {m.insights_gsc_sync_now()}
              </Button>
            </form>
            <form method="POST" action="?/gscBackfill" {@attach enhance(keepValues)}>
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
