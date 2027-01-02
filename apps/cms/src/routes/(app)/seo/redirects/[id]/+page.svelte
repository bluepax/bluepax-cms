<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { writtenPath, writtenTarget } from '#lib/redirect-paths.ts';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { failedFields, formatDate, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { seoErrorText, sourceLabel } from '../../seo-text.ts';
  import RedirectForm from '../redirect-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const entry = $derived(data.entry);
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));

  // On the button: `enhance` submits whatever a submit listener does.
  function confirmDelete(event: MouseEvent) {
    confirmSubmit(event, m.seo_redirect_delete_confirm({ from: entry.from }));
  }

  resultToast(
    () => form,
    () => (result?.failed ? { error: true, text: seoErrorText(result.error) } : null),
  );
</script>

<svelte:head>
  <title>{entry.from} · {m.seo_redirects()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/seo/redirects" label={m.seo_redirects()} class="mb-4" />

<div class="grid max-w-2xl gap-6">
  <form method="POST" action="?/save" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title class="font-mono">{entry.from}</Card.Title>
        <Card.Description>
          {sourceLabel(entry.source)} · {formatDate(entry.updatedAt)}{entry.updatedBy
            ? ` · ${entry.updatedBy}`
            : ''}
        </Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        {#if entry.source === 'auto'}
          <p class="text-muted-foreground text-sm">{m.seo_redirect_auto_hint()}</p>
        {/if}
        {#key entry.id}
          <RedirectForm
            values={{
              from: writtenPath(entry.from),
              to: writtenTarget(entry.to ?? ''),
              status: String(entry.status),
            }}
            invalid={bad}
          />
        {/key}
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  <form method="POST" action="?/delete" {@attach enhance()}>
    <Button type="submit" variant="destructive" onclick={confirmDelete}>
      {m.seo_redirect_delete()}
    </Button>
  </form>
</div>
