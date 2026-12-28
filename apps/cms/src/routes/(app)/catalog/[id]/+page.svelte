<script lang="ts">
  import { enhance } from '$app/forms';
  import { catalogErrorText, type CatalogFormResult } from '#lib/catalog.ts';
  import RevisionHistory from '#lib/components/revision-history.svelte';
  import ScheduleMark from '#lib/components/schedule-mark.svelte';
  import TranslationFields from '#lib/components/translation-fields.svelte';
  import CatalogUses from '#lib/components/catalog-uses.svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn, statusClass, statusText } from '#lib/pages.ts';
  import { scheduleTime } from '#lib/schedules.ts';
  import { keepValues, selectClass } from '#lib/ui.ts';
  import ItemEditor from './item-editor.svelte';
  import type { PageProps } from './$types';

  // One catalog item: a tab per content language, the editor of the chosen one and its version
  // history; a language the item does not have yet gets the form that adds it.
  let { data, form }: PageProps = $props();

  const result = $derived(form as CatalogFormResult | null);
  const version = (code: string) => data.item.translations.find((t) => t.locale === code);
  const dir = $derived(data.languages.find((l) => l.code === data.locale)?.dir ?? 'ltr');
  const heading = $derived(
    data.translation?.name ??
      version(data.primary)?.name ??
      data.item.translations[0]?.name ??
      m.nav_catalog(),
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
        time: scheduleTime(result?.scheduledAt ?? new Date(), data.timeZone),
      }),
    unschedule: m.schedule_cancelled,
  };
  /** A save that went into the working copy says that the live version did not change. */
  const savedMessage = (saved: string) =>
    saved === 'save' && result?.workingCopy ? m.pages_saved_copy() : savedText[saved]!();
</script>

<svelte:head>
  <title>{heading} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4">
  <a
    href="/catalog?locale={encodeURIComponent(data.locale)}"
    class="text-muted-foreground text-sm hover:underline"
  >
    ← {m.nav_catalog()}
  </a>
  <h1 class="mt-2 text-2xl font-semibold"><span {dir}>{heading}</span></h1>
</div>

<nav class="mb-6 flex flex-wrap gap-1 border-b" aria-label={m.pages_languages()}>
  {#each data.languages as language (language.code)}
    {const v = $derived(version(language.code))}
    <a
      href="?locale={encodeURIComponent(language.code)}"
      class="-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm {data.locale ===
      language.code
        ? 'border-primary font-medium'
        : 'text-muted-foreground border-transparent'}"
      aria-current={data.locale === language.code ? 'page' : undefined}
    >
      <span class="font-mono">{language.code}</span>
      <span class="rounded px-1.5 py-0.5 text-xs {statusClass(v?.status ?? null)}">
        {v ? statusText(v.status) : m.pages_status_missing()}
      </span>
      {#if v?.copy}
        <span
          class="size-2 rounded-full bg-amber-500"
          title={v.copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
        ></span>
        <span class="sr-only">
          {v.copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
        </span>
      {/if}
      {#if v?.schedule}
        <ScheduleMark schedule={v.schedule} timeZone={data.timeZone} />
      {/if}
    </a>
  {/each}
</nav>

{#if result?.error}
  <Alert.Root variant="destructive" class="mb-6" role="alert">
    <Alert.Title>{catalogErrorText(result.error, result.details)}</Alert.Title>
  </Alert.Root>
{:else if result?.saved && savedText[result.saved]}
  <Alert.Root class="mb-6" role="status">
    <Alert.Description>{savedMessage(result.saved)}</Alert.Description>
  </Alert.Root>
{:else if data.rolledBack}
  <Alert.Root class="mb-6" role="status">
    <Alert.Description>{m.revisions_rolled_back()}</Alert.Description>
  </Alert.Root>
{:else if data.copied}
  <Alert.Root class="mb-6" role="status">
    <Alert.Description>{m.catalog_item_copied()}</Alert.Description>
  </Alert.Root>
{/if}

<CatalogUses uses={data.uses} />

{#if data.translation}
  {#key `${data.item.id}:${data.translation.locale}:${new Date(data.translation.updatedAt).getTime()}:${new Date(data.item.updatedAt).getTime()}`}
    <ItemEditor
      item={data.item}
      translation={data.translation}
      media={data.media}
      related={data.related}
      {dir}
      primary={data.primary}
      types={data.types}
      categories={data.categories}
      specs={data.specs}
      brands={data.brands}
      businessTypes={data.businessTypes}
      frontendBaseUrl={data.frontendBaseUrl}
      routes={data.routes}
      can={data.can}
      canDeleteTranslation={data.item.translations.length > 1}
      otherPublished={data.item.translations
        .filter((t) => t.status === 'published' && t.locale !== data.locale)
        .map((t) => t.locale)}
      timeZone={data.timeZone}
      now={data.now}
      {form}
    />
  {/key}
  <div class="mt-6">
    <RevisionHistory
      base="/catalog/{data.item.id}"
      locale={data.translation.locale}
      revisions={data.revisions}
      live={data.translation.status === 'published'}
      version={new Date(data.translation.updatedAt).toISOString()}
      sharedVersion={new Date(data.item.updatedAt).toISOString()}
      {dir}
    />
  </div>
{:else}
  <form method="POST" action="?/addTranslation" {@attach enhance(keepValues)} class="max-w-2xl">
    <input type="hidden" name="locale" value={data.locale} />
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.pages_add_translation({ locale: data.locale })}</Card.Title>
        <Card.Description>{m.catalog_item_add_translation_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <TranslationFields
          {dir}
          lang={data.locale}
          reserved={[]}
          invalid={failedIn(form)}
          name="name"
          label={m.catalog_items_name()}
          initialSlug={data.item.translations[0]?.slug ?? ''}
        />
        {#if data.item.translations.length > 0}
          <div class="grid gap-2">
            <Label for="copyFrom">{m.posts_copy_from()}</Label>
            <select id="copyFrom" name="copyFrom" class={selectClass}>
              <option value="">{m.pages_copy_none()}</option>
              {#each data.item.translations as t (t.locale)}
                <option value={t.locale}>{t.locale} · {t.name}</option>
              {/each}
            </select>
          </div>
        {/if}
        <div><Button type="submit">{m.pages_create_translation()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
{/if}
