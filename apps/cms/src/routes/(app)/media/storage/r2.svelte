<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import CircleMinusIcon from '@lucide/svelte/icons/circle-minus';
  import CircleXIcon from '@lucide/svelte/icons/circle-x';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { MediaOrigin } from '@bluepax/presets';
  import type { MirrorState } from '#lib/server/modules/media/mirror.ts';
  import type { R2TestStep, R2View } from '#lib/server/modules/media/r2.ts';
  import { failedFields, formatDateIn, selectClass } from '#lib/ui.ts';
  import { cn } from '#lib/utils.js';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { r2ErrorText } from './r2-errors.ts';

  // R2 connection of chapter 10 ("接入 R2", docs/adr/0027): save, test, remove; and switching the
  // mirror on and off (docs/adr/0029). While it is on, the bucket is fixed and the settings stay;
  // while R2 is the media origin, so is the public domain (docs/adr/0030).
  let {
    r2,
    mirror,
    origin,
    endpoint,
    timeZone,
    form,
  }: {
    r2: R2View | null;
    mirror: MirrorState;
    /** The media origin (docs/adr/0030): while it is R2, the public domain is fixed. */
    origin: MediaOrigin;
    endpoint: string | null;
    timeZone: string;
    form: unknown;
  } = $props();

  const domainLocked = $derived(origin === 'r2');
  const confirmDisable = (event: MouseEvent) => {
    if (domainLocked) confirmSubmit(event, m.media_mirror_disable_confirm_origin());
  };

  const bad = $derived(failedFields(form, 'r2Save'));
  /** Fields fixed while mirroring is on look fixed, too. */
  const lockedClass = 'bg-muted text-muted-foreground opacity-100 cursor-not-allowed';
  const test = $derived(r2?.lastTest?.revision === r2?.revision ? r2?.lastTest : null);
  const badge = $derived.by(() => {
    if (!r2) return { text: m.media_r2_not_set(), variant: 'neutral' as const };
    if (!r2.lastTest) return { text: m.media_r2_untested(), variant: 'neutral' as const };
    if (!test) return { text: m.media_r2_changed(), variant: 'warning' as const };
    if (test.status === 'passed') return { text: m.media_r2_passed(), variant: 'success' as const };
    if (test.status === 'warning') {
      return { text: m.media_r2_warning(), variant: 'warning' as const };
    }
    return { text: m.media_r2_failed(), variant: 'destructive' as const };
  });

  // Keep the entered values after saving, but never the Secret.
  let secret = $state('');
  const submit: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'success') secret = '';
    };

  const stepNames = {
    write: m.media_r2_step_write,
    read: m.media_r2_step_read,
    public: m.media_r2_step_public,
    delete: m.media_r2_step_delete,
  };
  const statusNames = {
    ok: m.media_r2_status_ok,
    warning: m.media_r2_status_warning,
    failed: m.media_r2_status_failed,
    skipped: m.media_r2_status_skipped,
  };
  function reason(step: R2TestStep): string | null {
    return step.code ? r2ErrorText(step.code) : null;
  }
</script>

<Card.Root>
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      {m.media_r2()}
      <Badge variant={badge.variant} data-testid="r2-state">{badge.text}</Badge>
    </Card.Title>
    <Card.Description>{m.media_r2_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-6">
    {#if endpoint}
      <Alert.Root>
        <Alert.Description>{m.media_r2_dev_endpoint({ endpoint })}</Alert.Description>
      </Alert.Root>
    {/if}

    {#if r2}
      <section class="grid gap-3" aria-labelledby="r2-test-title">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="r2-test-title" class="text-sm font-medium">{m.media_r2_test()}</h3>
            <p class="text-muted-foreground text-xs">{m.media_r2_test_hint()}</p>
          </div>
          <form method="POST" action="?/r2Test" {@attach enhance(submit)}>
            <Button type="submit" variant="outline">{m.media_r2_test()}</Button>
          </form>
        </div>
        {#if test}
          <p class="text-muted-foreground text-xs">
            {m.media_r2_last_test({ time: formatDateIn(test.at, timeZone) })}
          </p>
          <ul class="grid gap-2 text-sm" data-testid="r2-steps">
            {#each test.steps as step (step.step)}
              {const why = $derived(reason(step))}
              <li class="flex gap-2">
                {#if step.status === 'ok'}
                  <CircleCheckIcon class="mt-0.5 size-4 shrink-0 text-success" />
                {:else if step.status === 'warning'}
                  <CircleAlertIcon class="mt-0.5 size-4 shrink-0 text-warning" />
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

      <section class="grid gap-3" aria-labelledby="mirror-title" data-testid="mirror">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="mirror-title" class="flex items-center gap-2 text-sm font-medium">
              {m.media_mirror()}
              {#if mirror.paused}
                <Badge variant="destructive" data-testid="mirror-state">
                  {m.media_mirror_paused()}
                </Badge>
              {:else if mirror.enabled}
                <Badge variant="success" data-testid="mirror-state">{m.media_mirror_on()}</Badge>
              {:else}
                <Badge variant="neutral" data-testid="mirror-state">{m.media_mirror_off()}</Badge>
              {/if}
            </h3>
            <p class="text-muted-foreground text-xs">{m.media_mirror_hint()}</p>
          </div>
          {#if mirror.enabled}
            <form method="POST" action="?/mirrorDisable" {@attach enhance()}>
              <Button type="submit" variant="outline" onclick={confirmDisable}>
                {m.media_mirror_disable()}
              </Button>
            </form>
          {:else}
            <form method="POST" action="?/mirrorEnable" {@attach enhance()}>
              <Button type="submit" disabled={!r2.tested}>{m.media_mirror_enable()}</Button>
            </form>
          {/if}
        </div>
        {#if mirror.paused}
          <Alert.Root variant="destructive">
            <Alert.Description>{m.media_mirror_paused_hint()}</Alert.Description>
          </Alert.Root>
        {:else if !mirror.enabled && !r2.tested}
          <p class="text-muted-foreground text-xs">{m.media_mirror_needs_test()}</p>
        {/if}
        {#if mirror.enabled}
          <p class="text-muted-foreground text-xs">{m.media_mirror_locked_hint()}</p>
        {/if}
      </section>
    {/if}

    <form method="POST" action="?/r2Save" {@attach enhance(submit)} class="grid gap-4">
      <div class="grid gap-4 sm:grid-cols-[2fr_1fr]">
        <div class="grid gap-2">
          <Label for="r2-account">{m.media_r2_account_id()}</Label>
          <Input
            id="r2-account"
            name="accountId"
            required
            autocomplete="off"
            spellcheck="false"
            value={r2?.accountId ?? ''}
            readonly={mirror.enabled}
            class={mirror.enabled ? lockedClass : undefined}
            aria-invalid={bad('accountId')}
            aria-describedby="r2-account-hint"
          />
          <p id="r2-account-hint" class="text-muted-foreground text-xs">
            {m.media_r2_account_id_hint()}
          </p>
        </div>
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="r2-jurisdiction">{m.media_r2_jurisdiction()}</Label>
          {#if mirror.enabled}
            <!-- A disabled select is not sent: the fixed value goes along hidden. -->
            <input type="hidden" name="jurisdiction" value={r2?.jurisdiction ?? 'default'} />
          {/if}
          <select
            id="r2-jurisdiction"
            name={mirror.enabled ? undefined : 'jurisdiction'}
            class={cn(selectClass, mirror.enabled && lockedClass)}
            value={r2?.jurisdiction ?? 'default'}
            disabled={mirror.enabled}
            aria-describedby="r2-jurisdiction-hint"
          >
            <option value="default">{m.media_r2_jurisdiction_default()}</option>
            <option value="eu">{m.media_r2_jurisdiction_eu()}</option>
            <option value="fedramp">{m.media_r2_jurisdiction_fedramp()}</option>
          </select>
          <p id="r2-jurisdiction-hint" class="text-muted-foreground text-xs">
            {m.media_r2_jurisdiction_hint()}
          </p>
        </div>
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="r2-key-id">{m.media_r2_access_key_id()}</Label>
          <Input
            id="r2-key-id"
            name="accessKeyId"
            required
            autocomplete="off"
            spellcheck="false"
            value={r2?.accessKeyId ?? ''}
            aria-invalid={bad('accessKeyId')}
          />
        </div>
        <div class="grid grid-cols-1 content-start gap-2">
          <Label for="r2-secret">{m.media_r2_secret()}</Label>
          <Input
            id="r2-secret"
            name="secretAccessKey"
            type="password"
            autocomplete="new-password"
            required={!r2}
            bind:value={secret}
            aria-invalid={bad('secretAccessKey')}
            aria-describedby="r2-secret-hint"
          />
          <p id="r2-secret-hint" class="text-muted-foreground text-xs">
            {r2 ? m.media_r2_secret_kept() : m.media_r2_secret_hint()}
          </p>
        </div>
      </div>
      <p class="text-muted-foreground -mt-2 text-xs">{m.media_r2_token_hint()}</p>
      <div class="grid gap-2 sm:max-w-80">
        <Label for="r2-bucket">{m.media_r2_bucket()}</Label>
        <Input
          id="r2-bucket"
          name="bucket"
          required
          autocomplete="off"
          spellcheck="false"
          value={r2?.bucket ?? ''}
          readonly={mirror.enabled}
          class={mirror.enabled ? lockedClass : undefined}
          aria-invalid={bad('bucket')}
        />
      </div>
      <div class="grid gap-2">
        <Label for="r2-public">{m.media_r2_public_url()}</Label>
        <Input
          id="r2-public"
          name="publicBaseUrl"
          type="url"
          required
          placeholder="https://media.example.com"
          value={r2?.publicBaseUrl ?? ''}
          readonly={domainLocked}
          class={domainLocked ? lockedClass : undefined}
          aria-invalid={bad('publicBaseUrl')}
          aria-describedby="r2-public-hint"
        />
        <p id="r2-public-hint" class="text-muted-foreground text-xs">
          {domainLocked ? m.media_r2_public_url_locked() : m.media_r2_public_url_hint()}
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button type="submit">{m.save()}</Button>
        {#if r2 && !mirror.enabled}
          <Button type="submit" variant="outline" formaction="?/r2Remove" formnovalidate>
            {m.media_r2_remove()}
          </Button>
        {/if}
      </div>
    </form>
  </Card.Content>
</Card.Root>
