<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { seoErrorText } from '../../seo-text.ts';
  import RedirectForm from '../redirect-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));
</script>

<svelte:head>
  <title>{m.seo_redirect_new()} · {m.app_name()}</title>
</svelte:head>

<a href="/seo/redirects" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.seo_redirects()}
</a>
{#if result?.failed}
  <Alert.Root variant="destructive" class="mb-4 max-w-2xl" role="alert">
    <Alert.Description>{seoErrorText(result.error)}</Alert.Description>
  </Alert.Root>
{/if}

<form method="POST" action="?/save" {@attach enhance(keepValues)} class="max-w-2xl">
  <Card.Root>
    <Card.Header><Card.Title>{m.seo_redirect_new()}</Card.Title></Card.Header>
    <Card.Content class="grid gap-4">
      <RedirectForm values={{ from: data.from, to: '', status: '301' }} invalid={bad} />
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
