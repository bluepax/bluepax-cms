<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import CircleMinusIcon from '@lucide/svelte/icons/circle-minus';
  import CircleXIcon from '@lucide/svelte/icons/circle-x';
  import CloudUploadIcon from '@lucide/svelte/icons/cloud-upload';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { OffsiteState, OffsiteTestStep } from '#lib/server/offsite.ts';
  import { failedFields, formatDateIn, selectClass } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { r2ErrorText } from '../../media/storage/r2-errors.ts';

  // The off-site backup of chapter 23 (docs/adr/0032): the private bucket's credentials, the
  // connection test, switching it on and off, and syncing now. Unlike the media bucket nothing is
  // fixed while it is on: a changed bucket is filled by the next sync.
  let {
    offsite,
    backupsEnabled,
    endpoint,
    timeZone,
    form,
  }: {
    offsite: OffsiteState;
    /** The switch of the daily backup: off, nothing is synced. */
    backupsEnabled: boolean;
    endpoint: string | null;
    timeZone: string;
    form: unknown;
  } = $props();

  const s = $derived(offsite.settings);
  const bad = $derived(failedFields(form, 'offsiteSave'));
  const test = $derived(s?.lastTest?.revision === s?.revision ? s?.lastTest : null);
  const paused = $derived(!!s?.enabled && !s.tested);
  const badge = $derived.by(() => {
    if (!s) return { text: m.backups_offsite_not_set(), variant: 'neutral' as const };
    if (paused) return { text: m.backups_offsite_paused(), variant: 'destructive' as const };
    if (s.enabled) return { text: m.backups_offsite_on(), variant: 'success' as const };
    return { text: m.backups_offsite_off(), variant: 'neutral' as const };
  });

  // Filled by "使用媒体 R2 的 Account ID"; kept after saving, unlike the Secret.
  let accountId = $derived(s?.accountId ?? '');
  let jurisdiction = $derived<string>(s?.jurisdiction ?? 'default');
  function useMediaAccount() {
    if (!offsite.mediaAccount) return;
    accountId = offsite.mediaAccount.accountId;
    jurisdiction = offsite.mediaAccount.jurisdiction;
  }

  let secret = $state('');
  const submit: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'success') secret = '';
    };

  const confirmDisable = (event: MouseEvent) => {
    confirmSubmit(event, m.backups_offsite_disable_confirm());
  };

  const stepNames = {
    write: m.media_r2_step_write,
    read: m.media_r2_step_read,
    list: m.backups_offsite_step_list,
    delete: m.media_r2_step_delete,
  };
  const statusNames = {
    ok: m.media_r2_status_ok,
    failed: m.media_r2_status_failed,
    skipped: m.media_r2_status_skipped,
  };
  const reason = (step: OffsiteTestStep) => (step.code ? r2ErrorText(step.code) : null);
</script>

<Card.Root data-testid="offsite">
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      {m.backups_offsite_title()}
      <Badge variant={badge.variant} data-testid="offsite-state">{badge.text}</Badge>
    </Card.Title>
    <Card.Description>{m.backups_offsite_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-6">
    {#if endpoint}
      <Alert.Root>
        <Alert.Description>{m.media_r2_dev_endpoint({ endpoint })}</Alert.Description>
      </Alert.Root>
    {/if}

    <dl class="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
      <dt class="text-muted-foreground">{m.backups_offsite_key_id()}</dt>
      <dd>
        <code class="font-mono" dir="ltr" data-testid="offsite-key-id">{offsite.keyId}</code>
        <p class="text-muted-foreground text-xs">{m.backups_offsite_key_id_hint()}</p>
      </dd>
    </dl>

    {#if s}
      <section class="grid gap-3" aria-labelledby="offsite-test-title">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="offsite-test-title" class="text-sm font-medium">
              {m.backups_offsite_test()}
            </h3>
            <p class="text-muted-foreground text-xs">{m.backups_offsite_test_hint()}</p>
          </div>
          <form method="POST" action="?/offsiteTest" {@attach enhance(submit)}>
            <Button type="submit" variant="outline">{m.backups_offsite_test()}</Button>
          </form>
        </div>
        {#if test}
          <p class="text-muted-foreground text-xs">
            {m.media_r2_last_test({ time: formatDateIn(test.at, timeZone) })}
          </p>
          <ul class="grid gap-2 text-sm" data-testid="offsite-steps">
            {#each test.steps as step (step.step)}
              {const why = $derived(reason(step))}
              <li class="flex gap-2">
                {#if step.status === 'ok'}
                  <CircleCheckIcon class="mt-0.5 size-4 shrink-0 text-success" />
                {:else if step.status === 'failed'}
                  <CircleXIcon class="text-destructive mt-0.5 size-4 shrink-0" />
                {:else}
                  <CircleMinusIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" />
                {/if}
                <div>
                  <span>{stepNames[step.step]()}</span>
                  <span class="text-muted-foreground">· {statusNames[step.status]()}</span>
                  {#if why}<p class="text-muted-foreground text-xs">{why}</p>{/if}
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="grid gap-3" aria-labelledby="offsite-switch-title">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="offsite-switch-title" class="text-sm font-medium">
              {m.backups_offsite_switch()}
            </h3>
            <p class="text-muted-foreground text-xs">{m.backups_offsite_switch_hint()}</p>
          </div>
          <div class="flex flex-wrap gap-2">
            {#if s.enabled}
              <form method="POST" action="?/offsiteSync" {@attach enhance()}>
                <Button type="submit" variant="outline" disabled={!s.tested || !backupsEnabled}>
                  <CloudUploadIcon class="size-4" />
                  {m.backups_offsite_sync()}
                </Button>
              </form>
              <form method="POST" action="?/offsiteDisable" {@attach enhance()}>
                <Button type="submit" variant="outline" onclick={confirmDisable}>
                  {m.backups_offsite_disable()}
                </Button>
              </form>
            {:else}
              <form method="POST" action="?/offsiteEnable" {@attach enhance()}>
                <Button type="submit" disabled={!s.tested}>{m.backups_offsite_enable()}</Button>
              </form>
            {/if}
          </div>
        </div>
        {#if paused}
          <Alert.Root variant="destructive">
            <Alert.Description>{m.backups_offsite_paused_hint()}</Alert.Description>
          </Alert.Root>
        {:else if !s.enabled && !s.tested}
          <p class="text-muted-foreground text-xs">{m.backups_offsite_needs_test()}</p>
        {/if}
        {#if s.enabled && !backupsEnabled}
          <p class="text-sm text-warning-text">
            {m.backups_offsite_backups_off()}
          </p>
        {/if}
        {#if s.enabled || offsite.syncedAt}
          <p class="text-muted-foreground text-sm" data-testid="offsite-last-sync">
            {offsite.syncedAt
              ? m.backups_offsite_last_sync({
                  time: formatDateIn(offsite.syncedAt, timeZone),
                  count: String(offsite.remote.length),
                })
              : m.backups_offsite_never_synced()}
          </p>
        {/if}
      </section>
    {/if}

    <form method="POST" action="?/offsiteSave" {@attach enhance(submit)} class="grid gap-4">
      <div class="grid gap-4 sm:grid-cols-[2fr_1fr]">
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="offsite-account">{m.media_r2_account_id()}</Label>
          <Input
            id="offsite-account"
            name="accountId"
            required
            autocomplete="off"
            spellcheck="false"
            bind:value={accountId}
            aria-invalid={bad('accountId')}
            aria-describedby="offsite-account-hint"
          />
          <p id="offsite-account-hint" class="text-muted-foreground text-xs">
            {m.media_r2_account_id_hint()}
          </p>
          {#if offsite.mediaAccount}
            <div>
              <Button type="button" variant="link" class="h-auto p-0" onclick={useMediaAccount}>
                {m.backups_offsite_use_media_account()}
              </Button>
            </div>
          {/if}
        </div>
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="offsite-jurisdiction">{m.media_r2_jurisdiction()}</Label>
          <select
            id="offsite-jurisdiction"
            name="jurisdiction"
            class={selectClass}
            bind:value={jurisdiction}
          >
            <option value="default">{m.media_r2_jurisdiction_default()}</option>
            <option value="eu">{m.media_r2_jurisdiction_eu()}</option>
            <option value="fedramp">{m.media_r2_jurisdiction_fedramp()}</option>
          </select>
        </div>
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="offsite-key-id">{m.media_r2_access_key_id()}</Label>
          <Input
            id="offsite-key-id"
            name="accessKeyId"
            required
            autocomplete="off"
            spellcheck="false"
            value={s?.accessKeyId ?? ''}
            aria-invalid={bad('accessKeyId')}
          />
        </div>
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="offsite-secret">{m.media_r2_secret()}</Label>
          <Input
            id="offsite-secret"
            name="secretAccessKey"
            type="password"
            autocomplete="new-password"
            required={!s}
            bind:value={secret}
            aria-invalid={bad('secretAccessKey')}
            aria-describedby="offsite-secret-hint"
          />
          <p id="offsite-secret-hint" class="text-muted-foreground text-xs">
            {s ? m.media_r2_secret_kept() : m.media_r2_secret_hint()}
          </p>
        </div>
      </div>
      <p class="text-muted-foreground -mt-2 text-xs">{m.backups_offsite_token_hint()}</p>
      <div class="grid gap-2 sm:max-w-80">
        <Label for="offsite-bucket">{m.media_r2_bucket()}</Label>
        <Input
          id="offsite-bucket"
          name="bucket"
          required
          autocomplete="off"
          spellcheck="false"
          value={s?.bucket ?? ''}
          aria-invalid={bad('bucket')}
          aria-describedby="offsite-bucket-hint"
        />
        <p id="offsite-bucket-hint" class="text-muted-foreground text-xs">
          {m.backups_offsite_bucket_hint()}
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button type="submit">{m.save()}</Button>
        {#if s && !s.enabled}
          <Button type="submit" variant="outline" formaction="?/offsiteRemove" formnovalidate>
            {m.backups_offsite_remove()}
          </Button>
        {/if}
      </div>
    </form>
  </Card.Content>
</Card.Root>
