<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { failedFields, keepValuesInPlace } from '#lib/ui.ts';
  import { seoErrorText } from '../../seo-text.ts';
  import RedirectForm from '../redirect-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));

  resultToast(
    () => form,
    () => (result?.failed ? { error: true, text: seoErrorText(result.error) } : null),
  );
</script>

<svelte:head>
  <title>{m.seo_redirect_new()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/seo/redirects" label={m.seo_redirects()} class="mb-4" />

<form method="POST" action="?/save" {@attach enhance(keepValuesInPlace)} class="max-w-2xl">
  <Card.Root>
    <Card.Header><Card.Title>{m.seo_redirect_new()}</Card.Title></Card.Header>
    <Card.Content class="grid gap-4">
      <RedirectForm values={{ from: data.from, to: '', status: '301' }} invalid={bad} />
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
