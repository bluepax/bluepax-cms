<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues, textareaClass } from '#lib/ui.ts';
  import Notice from '../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const tracking = $derived(data.tracking);
  const bad = $derived(failedFields(form, 'tracking'));
  const failure = $derived(form && 'failed' in form ? form : null);
  const badHosts = $derived(failure?.badHosts ?? []);
  const tooManyHosts = $derived(failure?.invalid?.includes('cspDomains') ?? false);
  // After a save the warnings of that save; otherwise those of the stored settings.
  const warnings = $derived((form && 'warnings' in form ? form.warnings : null) ?? data.warnings);

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const eventLabel = (label: string, key: string) => messages[label]?.() ?? key;
  // Shown without the scheme, as an admin types them.
  const hosts = $derived(tracking.cspDomains.map((source) => source.replace('https://', '')));
</script>

<svelte:head>
  <title>{m.nav_tracking()} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-2 text-2xl font-semibold">{m.nav_tracking()}</h1>
<p class="text-muted-foreground mb-6 max-w-3xl text-sm">{m.tracking_hint()}</p>

<Notice {form} />

{#each warnings as warning (warning)}
  <Alert.Root class="mb-6 max-w-3xl" role="status">
    <Alert.Description>
      {warning === 'head_repeats_container'
        ? m.tracking_warning_head({ id: tracking.gtmContainerId })
        : m.tracking_warning_body({ id: tracking.gtmContainerId })}
    </Alert.Description>
  </Alert.Root>
{/each}

<form method="POST" action="?/save" {@attach enhance(keepValues)} class="grid max-w-3xl gap-6">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.tracking_gtm()}</Card.Title>
      <Card.Description>{m.tracking_gtm_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-2">
      <Label for="gtmContainerId" class="sr-only">{m.tracking_gtm()}</Label>
      <Input
        id="gtmContainerId"
        name="gtmContainerId"
        value={tracking.gtmContainerId}
        placeholder="GTM-XXXXXXX"
        class="max-w-xs font-mono"
        maxlength={32}
        autocomplete="off"
        spellcheck="false"
        aria-invalid={bad('gtmContainerId')}
      />
      {#if bad('gtmContainerId')}
        <p class="text-destructive text-sm" role="alert">{m.tracking_gtm_invalid()}</p>
      {/if}
      <p class="text-muted-foreground text-sm" data-testid="gtm-region-note">
        {m.tracking_gtm_region_note()}
      </p>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.tracking_code()}</Card.Title>
      <Card.Description>{m.tracking_code_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <div class="grid gap-2">
        <Label for="headCode">{m.tracking_head_code()}</Label>
        <textarea
          id="headCode"
          name="headCode"
          class="{textareaClass} min-h-40 font-mono text-xs"
          spellcheck="false"
          autocomplete="off"
          aria-invalid={bad('headCode')}
          value={tracking.headCode}></textarea>
        <p class="text-muted-foreground text-xs">{m.tracking_head_code_hint()}</p>
        {#if bad('headCode')}
          <p class="text-destructive text-sm" role="alert">{m.tracking_code_invalid()}</p>
        {/if}
      </div>
      <div class="grid gap-2">
        <Label for="bodyCode">{m.tracking_body_code()}</Label>
        <textarea
          id="bodyCode"
          name="bodyCode"
          class="{textareaClass} min-h-40 font-mono text-xs"
          spellcheck="false"
          autocomplete="off"
          aria-invalid={bad('bodyCode')}
          value={tracking.bodyCode}></textarea>
        <p class="text-muted-foreground text-xs">{m.tracking_body_code_hint()}</p>
        {#if bad('bodyCode')}
          <p class="text-destructive text-sm" role="alert">{m.tracking_code_invalid()}</p>
        {/if}
      </div>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.tracking_events()}</Card.Title>
      <Card.Description>{m.tracking_events_hint()}</Card.Description>
    </Card.Header>
    <Card.Content>
      <fieldset class="grid gap-2 sm:grid-cols-2">
        <legend class="sr-only">{m.tracking_events()}</legend>
        {#each data.events as event (event.key)}
          <label class="flex items-center gap-2 text-sm">
            <input type="checkbox" name="events" value={event.key} checked={event.enabled} />
            <span>{eventLabel(event.label, event.key)}</span>
            <code class="text-muted-foreground text-xs">{event.key}</code>
          </label>
        {/each}
      </fieldset>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.tracking_csp()}</Card.Title>
      <Card.Description>{m.tracking_csp_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-2">
      <Label for="cspDomains" class="sr-only">{m.tracking_csp()}</Label>
      <textarea
        id="cspDomains"
        name="cspDomains"
        class="{textareaClass} min-h-28 font-mono text-xs"
        spellcheck="false"
        autocomplete="off"
        placeholder="www.google-analytics.com&#10;*.clarity.ms"
        aria-invalid={bad('cspDomains')}
        value={hosts.join('\n')}></textarea>
      <p class="text-muted-foreground text-xs">{m.tracking_csp_gtm()}</p>
      {#if badHosts.length > 0}
        <p class="text-destructive text-sm" role="alert">
          {m.tracking_csp_invalid({ lines: badHosts.join(', ') })}
        </p>
      {/if}
      {#if tooManyHosts}
        <p class="text-destructive text-sm" role="alert">{m.tracking_csp_too_many()}</p>
      {/if}
    </Card.Content>
  </Card.Root>

  <div><Button type="submit">{m.save()}</Button></div>
</form>
