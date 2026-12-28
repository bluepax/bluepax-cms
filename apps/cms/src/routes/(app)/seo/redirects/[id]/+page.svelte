<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, formatDate, keepValues } from '#lib/ui.ts';
  import { seoErrorText, sourceLabel } from '../../seo-text.ts';
  import RedirectForm from '../redirect-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const entry = $derived(data.entry);
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));

  // On the button: `enhance` submits whatever a submit listener does.
  function confirmDelete(event: MouseEvent) {
    if (!confirm(m.seo_redirect_delete_confirm({ from: entry.from }))) event.preventDefault();
  }
</script>

<svelte:head>
  <title>{entry.from} · {m.seo_redirects()} · {m.app_name()}</title>
</svelte:head>

<a href="/seo/redirects" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.seo_redirects()}
</a>
{#if result?.failed}
  <Alert.Root variant="destructive" class="mb-4 max-w-2xl" role="alert">
    <Alert.Description>{seoErrorText(result.error)}</Alert.Description>
  </Alert.Root>
{/if}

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
            values={{ from: entry.from, to: entry.to ?? '', status: String(entry.status) }}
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
