<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import TranslationFields from '#lib/components/translation-fields.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn } from '#lib/pages.ts';
  import { postErrorText, type PostFormResult } from '#lib/posts.ts';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { keepValuesInPlace, selectClass } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  // svelte-ignore state_referenced_locally
  let locale = $state(data.locale);
  const result = $derived(form as PostFormResult | null);
  const dir = $derived(data.languages.find((l) => l.code === locale)?.dir ?? 'ltr');

  resultToast(
    () => form,
    () =>
      result?.error ? { error: true, text: postErrorText(result.error, result.details) } : null,
  );
</script>

<svelte:head>
  <title>{m.posts_new()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-6">
  <BackLink href="/posts" label={m.nav_posts()} />
  <h1 class="mt-2 page-title">{m.posts_new()}</h1>
</div>

<form method="POST" action="?/create" {@attach enhance(keepValuesInPlace)} class="max-w-2xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.posts_new()}</Card.Title>
      <Card.Description>{m.posts_new_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <div class="grid gap-2">
        <Label for="locale">{m.pages_language()}</Label>
        <select id="locale" name="locale" class={selectClass} bind:value={locale}>
          {#each data.languages as language (language.code)}
            <option value={language.code}>{language.code}</option>
          {/each}
        </select>
      </div>
      <TranslationFields {dir} lang={locale} reserved={data.reserved} invalid={failedIn(form)} />
      <div><Button type="submit">{m.pages_create()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
