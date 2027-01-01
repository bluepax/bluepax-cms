<script lang="ts">
  import { enhance } from '$app/forms';
  import TranslationFields from '#lib/components/translation-fields.svelte';
  import ResultDetails from '#lib/components/result-details.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn, statusClass, statusText } from '#lib/pages.ts';
  import { postErrorText, type PostFormResult } from '#lib/posts.ts';
  import { arrivalToast, resultToast } from '#lib/toasts.svelte.ts';
  import { keepValuesInPlace, selectClass } from '#lib/ui.ts';
  import RevisionHistory from '#lib/components/revision-history.svelte';
  import ScheduleMark from '#lib/components/schedule-mark.svelte';
  import { scheduleTime } from '#lib/schedules.ts';
  import AiTranslatePanel from '#lib/components/ai-translate-panel.svelte';
  import { aiResultMessage } from '#lib/ai-content.ts';
  import PostEditor from './post-editor.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const result = $derived(form as PostFormResult | null);
  const version = (code: string) => data.post.translations.find((t) => t.locale === code);
  const dir = $derived(data.languages.find((l) => l.code === data.locale)?.dir ?? 'ltr');
  const heading = $derived(
    data.translation?.title ??
      version(data.primary)?.title ??
      data.post.translations[0]?.title ??
      m.nav_posts(),
  );
  const savedText: Record<string, () => string> = {
    save: m.saved,
    submit: m.pages_submitted,
    withdraw: m.pages_withdrawn,
    publish: m.pages_published,
    unpublish: m.pages_unpublished,
    discard: m.pages_discarded,
    schedule: () =>
      m.schedule_saved({
        time: scheduleTime(
          (result as { scheduledAt?: Date } | null)?.scheduledAt ?? new Date(),
          data.timeZone,
        ),
      }),
    unschedule: m.schedule_cancelled,
    review: m.posts_ai_reviewed_done,
  };
  /** A save that went into the working copy says that the live version did not change. */
  const savedMessage = (saved: string) =>
    saved === 'save' && result?.workingCopy ? m.pages_saved_copy() : savedText[saved]!();

  /** What still uses the post and keeps it from being deleted. */
  const usedIn = $derived(result?.error === 'in_use' ? (result.details?.items ?? []) : []);
  const failure = $derived(result?.error ? postErrorText(result.error, result.details) : '');

  resultToast(
    () => form,
    () => {
      const ai = aiResultMessage(form);
      if (ai) return ai;
      if (result?.error) return { error: true, text: failure, details: usedIn.length > 0 };
      return result?.saved && savedText[result.saved]
        ? { error: false, text: savedMessage(result.saved) }
        : null;
    },
  );
  arrivalToast(() => (data.rolledBack ? { error: false, text: m.revisions_rolled_back() } : null));
</script>

<svelte:head>
  <title>{heading} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4">
  <a
    href="/posts?locale={encodeURIComponent(data.locale)}"
    class="text-muted-foreground text-sm hover:underline"
  >
    ← {m.nav_posts()}
  </a>
  <h1 class="mt-2 page-title"><span {dir}>{heading}</span></h1>
</div>

<nav class="mb-6 tabs" aria-label={m.pages_languages()}>
  {#each data.languages as language (language.code)}
    {const v = $derived(version(language.code))}
    <a
      href="?locale={encodeURIComponent(language.code)}"
      class="tab"
      aria-current={data.locale === language.code ? 'page' : undefined}
    >
      <span class="font-mono">{language.code}</span>
      <span class={statusClass(v?.status ?? null)}>
        {v ? statusText(v.status) : m.pages_status_missing()}
      </span>
      {#if v?.copy}
        <span
          class="bg-warning size-2 rounded-full"
          title={v.copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
        ></span>
        <span class="sr-only">
          {v.copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
        </span>
      {/if}
      {#if v?.schedule}
        <ScheduleMark schedule={v.schedule} timeZone={data.timeZone} />
      {/if}
      {#if v?.ai === 'draft'}
        <span class="status tone-warning">{m.posts_source_ai()}</span>
      {/if}
      {#if v?.stale}
        <span class="status tone-warning">{m.ai_translate_stale_badge()}</span>
      {/if}
    </a>
  {/each}
</nav>

{#if usedIn.length > 0}
  <ResultDetails title={failure} class="mb-6">
    <ul class="list-disc ps-5">
      {#each usedIn as item (item)}<li>{item}</li>{/each}
    </ul>
  </ResultDetails>
{/if}

{#if data.translation}
  {#key `${data.translation.locale}:${new Date(data.translation.updatedAt).getTime()}:${new Date(data.post.updatedAt).getTime()}`}
    <PostEditor
      post={data.post}
      translation={data.translation}
      media={data.media}
      {dir}
      primary={data.primary}
      options={data.options}
      items={data.items}
      aiAlts={data.aiAlts}
      aiCheck={data.aiCheck}
      catalog={data.catalog}
      reserved={data.reserved}
      frontendBaseUrl={data.frontendBaseUrl}
      routes={data.routes}
      site={data.site}
      can={data.can}
      canDeleteTranslation={data.post.translations.length > 1}
      otherPublished={data.post.translations
        .filter((t) => t.status === 'published' && t.locale !== data.locale)
        .map((t) => t.locale)}
      timeZone={data.timeZone}
      now={data.now}
      {form}
    />
  {/key}
  <div class="mt-6 max-w-5xl">
    <AiTranslatePanel
      ai={data.ai}
      type="post"
      id={data.post.id}
      locale={data.locale}
      exists={true}
      languages={data.languages}
      versions={data.post.translations.map((t) => ({ locale: t.locale, title: t.title }))}
      stale={data.translation.stale}
      {dir}
    />
  </div>
  <div class="mt-6">
    <RevisionHistory
      base="/posts/{data.post.id}"
      locale={data.translation.locale}
      revisions={data.revisions}
      live={data.translation.status === 'published'}
      version={new Date(data.translation.updatedAt).toISOString()}
      sharedVersion={new Date(data.post.updatedAt).toISOString()}
      {dir}
    />
  </div>
{:else}
  <form
    method="POST"
    action="?/addTranslation"
    {@attach enhance(keepValuesInPlace)}
    class="max-w-2xl"
  >
    <input type="hidden" name="locale" value={data.locale} />
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.pages_add_translation({ locale: data.locale })}</Card.Title>
        <Card.Description>{m.posts_add_translation_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <TranslationFields
          {dir}
          lang={data.locale}
          reserved={data.reserved}
          invalid={failedIn(form)}
        />
        {#if data.post.translations.length > 0}
          <div class="grid gap-2">
            <Label for="copyFrom">{m.posts_copy_from()}</Label>
            <select id="copyFrom" name="copyFrom" class={selectClass}>
              <option value="">{m.pages_copy_none()}</option>
              {#each data.post.translations as t (t.locale)}
                <option value={t.locale}>{t.locale} · {t.title}</option>
              {/each}
            </select>
          </div>
        {/if}
        <div><Button type="submit">{m.pages_create_translation()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
  <div class="mt-6 max-w-2xl">
    <AiTranslatePanel
      ai={data.ai}
      type="post"
      id={data.post.id}
      locale={data.locale}
      exists={false}
      languages={data.languages}
      versions={data.post.translations.map((t) => ({ locale: t.locale, title: t.title }))}
      stale={null}
      {dir}
    />
  </div>
{/if}
