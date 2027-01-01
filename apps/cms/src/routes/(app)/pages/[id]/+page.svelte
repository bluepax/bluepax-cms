<script lang="ts">
  import { enhance } from '$app/forms';
  import HouseIcon from '@lucide/svelte/icons/house';
  import ResultDetails from '#lib/components/result-details.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import {
    failedIn,
    pageErrorText,
    statusClass,
    statusText,
    type PageFormResult,
  } from '#lib/pages.ts';
  import ScheduleMark from '#lib/components/schedule-mark.svelte';
  import { scheduleTime } from '#lib/schedules.ts';
  import { arrivalToast, resultToast } from '#lib/toasts.svelte.ts';
  import { keepValuesInPlace, selectClass } from '#lib/ui.ts';
  import RevisionHistory from '#lib/components/revision-history.svelte';
  import TranslationFields from '#lib/components/translation-fields.svelte';
  import AiTranslatePanel from '#lib/components/ai-translate-panel.svelte';
  import { aiResultMessage } from '#lib/ai-content.ts';
  import AiReviewPanel from '#lib/components/ai-review-panel.svelte';
  import { ungroundedClaims } from '#lib/ai-grounding.ts';
  import PageEditor from './page-editor.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const result = $derived(form as PageFormResult | null);
  const version = (code: string) => data.page.translations.find((t) => t.locale === code);
  const dir = $derived(data.languages.find((l) => l.code === data.locale)?.dir ?? 'ltr');
  const heading = $derived(
    data.translation?.title ??
      version(data.primary)?.title ??
      data.page.translations[0]?.title ??
      m.nav_pages(),
  );
  const savedText: Record<string, () => string> = {
    save: m.saved,
    submit: m.pages_submitted,
    withdraw: m.pages_withdrawn,
    publish: m.pages_published,
    unpublish: m.pages_unpublished,
    home: m.pages_home_set,
    discard: m.pages_discarded,
    schedule: () =>
      m.schedule_saved({
        time: scheduleTime(
          (result as { scheduledAt?: Date } | null)?.scheduledAt ?? new Date(),
          data.timeZone,
        ),
      }),
    unschedule: m.schedule_cancelled,
  };
  /** A save that went into the working copy says that the live version did not change. */
  const savedMessage = (saved: string) =>
    saved === 'save' && (result as { workingCopy?: boolean } | null)?.workingCopy
      ? m.pages_saved_copy()
      : savedText[saved]!();

  /** The menu items that keep the page from being deleted or taken offline. */
  const usedIn = $derived(result?.error === 'in_navigation' ? (result.details?.items ?? []) : []);
  const failure = $derived(result?.error ? pageErrorText(result.error, result.details) : '');

  resultToast(
    () => form,
    () => {
      const ai = aiResultMessage(form);
      if (ai) return ai;
      if (result?.error) {
        const blocks =
          result.error === 'invalid' && result.invalid?.some((f) => f.startsWith('blocks.'));
        return {
          error: true,
          text: blocks ? [failure, m.blocks_invalid_hint()] : failure,
          details: usedIn.length > 0,
        };
      }
      return result?.saved && savedText[result.saved]
        ? { error: false, text: savedMessage(result.saved) }
        : null;
    },
  );
  arrivalToast(() => (data.rolledBack ? { error: false, text: m.revisions_rolled_back() } : null));

  // Figures and standard numbers of an AI draft that the source it was translated from does
  // not have (chapter 14, "译文的核实提示"): listed above the editor and marked in its rich
  // text, until the review is confirmed.
  let verified = $derived(data.ai.check?.verified ?? []);
  const flag = $derived.by(() => {
    const check = data.ai.check;
    const t = data.translation;
    if (!check || !t || t.source !== 'ai' || t.aiReview !== null) return undefined;
    const done = verified;
    return (text: string) =>
      ungroundedClaims(text, check.index).filter((claim) => !done.includes(claim.key));
  });
</script>

<svelte:head>
  <title>{heading} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4">
  <a
    href="/pages?locale={encodeURIComponent(data.locale)}"
    class="text-muted-foreground text-sm hover:underline"
  >
    ← {m.nav_pages()}
  </a>
  <h1 class="mt-2 flex items-center gap-2 page-title">
    {#if data.page.isHome}
      <HouseIcon class="size-5" aria-hidden="true" />
    {/if}
    <span {dir}>{heading}</span>
    {#if data.page.isHome}
      <span class="bg-muted rounded px-2 py-0.5 text-xs font-medium">{m.pages_home()}</span>
    {/if}
  </h1>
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
    <a href="/settings/navigation" class="link">{m.settings_navigation()}</a>
  </ResultDetails>
{/if}

{#if data.translation}
  <AiReviewPanel
    type="page"
    locale={data.translation.locale}
    {dir}
    source={data.translation.source}
    aiReview={data.translation.aiReview}
    version={data.translation.updatedAt}
    content={data.translation}
    check={data.ai.check}
    canPublish={data.can.publish}
    bind:verified
  />
  {#key `${data.translation.locale}:${new Date(data.translation.updatedAt).getTime()}`}
    <PageEditor
      translation={data.translation}
      media={data.media}
      {dir}
      isHome={data.page.isHome}
      offered={data.blocks}
      templates={data.templates}
      hiddenFeatures={data.hiddenFeatures}
      reserved={data.reserved}
      frontendBaseUrl={data.frontendBaseUrl}
      routes={data.routes}
      site={data.site}
      primary={data.primary}
      postCategories={data.postCategories}
      network={data.network}
      posts={data.posts}
      catalog={data.catalog}
      businessTypes={data.businessTypes}
      items={data.items}
      can={data.can}
      canDeleteTranslation={data.page.translations.length > 1}
      timeZone={data.timeZone}
      now={data.now}
      {form}
      {flag}
    />
  {/key}
  <div class="mt-6 max-w-5xl">
    <AiTranslatePanel
      ai={data.ai}
      type="page"
      id={data.page.id}
      locale={data.locale}
      exists={true}
      languages={data.languages}
      versions={data.page.translations.map((t) => ({ locale: t.locale, title: t.title }))}
      stale={data.translation.stale}
      {dir}
    />
  </div>
  <div class="mt-6">
    <RevisionHistory
      base="/pages/{data.page.id}"
      locale={data.translation.locale}
      revisions={data.revisions}
      live={data.translation.status === 'published'}
      version={new Date(data.translation.updatedAt).toISOString()}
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
        <Card.Description>{m.pages_add_translation_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <TranslationFields
          {dir}
          lang={data.locale}
          reserved={data.reserved}
          invalid={failedIn(form)}
        />
        {#if data.page.translations.length > 0}
          <div class="grid gap-2">
            <Label for="copyFrom">{m.pages_copy_from()}</Label>
            <select id="copyFrom" name="copyFrom" class={selectClass}>
              <option value="">{m.pages_copy_none()}</option>
              {#each data.page.translations as t (t.locale)}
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
      type="page"
      id={data.page.id}
      locale={data.locale}
      exists={false}
      languages={data.languages}
      versions={data.page.translations.map((t) => ({ locale: t.locale, title: t.title }))}
      stale={null}
      {dir}
    />
  </div>
{/if}
