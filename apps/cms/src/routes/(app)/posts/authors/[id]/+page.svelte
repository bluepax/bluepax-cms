<script lang="ts">
  import BackLink from '#lib/components/back-link.svelte';
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn, postErrorText, type PostFormResult } from '#lib/posts.ts';
  import PostsNav from '../../posts-nav.svelte';
  import AuthorForm from './author-form.svelte';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const result = $derived(form as PostFormResult | null);
  const dir = $derived(data.languages.find((l) => l.code === data.locale)?.dir ?? 'ltr');
  const names = $derived(
    Object.fromEntries(data.author.translations.map((t) => [t.locale, t.name])),
  );
  const heading = $derived(labelIn(names, data.locale, data.primary));
  const has = (code: string) => data.author.translations.some((t) => t.locale === code);
  const otherSlug = $derived(
    data.author.translations.find((t) => t.locale === data.primary)?.slug ??
      data.author.translations[0]?.slug ??
      '',
  );

  resultToast(
    () => form,
    () => {
      if (result?.error) {
        return { error: true, text: postErrorText(result.error, result.details) };
      }
      return result?.saved === 'save'
        ? { error: false, text: result.created ? m.posts_translation_added() : m.saved() }
        : null;
    },
  );
</script>

<svelte:head>
  <title>{heading} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 page-title">{m.nav_posts()}</h1>
<PostsNav current="/posts/authors" />

<div class="mb-4">
  <BackLink href="/posts/authors" label={m.posts_authors()} />
  <h2 class="mt-2 flex items-center gap-2 text-xl font-semibold">
    <span {dir}>{heading}</span>
    {#if data.author.primary}
      <span class="bg-muted rounded px-2 py-0.5 text-xs font-medium">
        {m.posts_author_primary()}
      </span>
    {/if}
  </h2>
  <p class="text-muted-foreground text-sm">
    {m.posts_post_count_text({ count: data.author.posts })}
  </p>
</div>

<nav class="mb-6 tabs" aria-label={m.pages_languages()}>
  {#each data.languages as language (language.code)}
    <a
      href="?locale={encodeURIComponent(language.code)}"
      class="tab"
      aria-current={data.locale === language.code ? 'page' : undefined}
    >
      <span class="font-mono">{language.code}</span>
      {#if !has(language.code)}
        <span class="text-muted-foreground rounded border border-dashed px-1.5 py-0.5 text-xs">
          {m.pages_status_missing()}
        </span>
      {/if}
    </a>
  {/each}
</nav>

{#key `${data.locale}:${new Date(data.author.updatedAt).getTime()}`}
  <AuthorForm
    author={data.author}
    translation={data.translation}
    locale={data.locale}
    {dir}
    {otherSlug}
    others={data.author.translations.filter((t) => t.locale !== data.locale)}
    media={data.media}
    accounts={data.accounts}
    frontendBaseUrl={data.frontendBaseUrl}
    routes={data.routes}
    {form}
  />
{/key}
