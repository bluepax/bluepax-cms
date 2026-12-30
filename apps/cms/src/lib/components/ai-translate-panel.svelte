<script lang="ts">
  // "用 AI 翻译" on the editors of posts, pages and catalog items (docs/spec/README.md
  // chapter 14, "翻译", "图片说明建议", "可能已过时"; docs/adr/0078): asks for translations of
  // the language shown into others — or, where the language shown does not exist yet, into it
  // from one that does — and shows where they stand. Under it, the image descriptions a
  // translation suggested, and the note of a translation that may be out of date.
  import { enhance } from '$app/forms';
  import { invalidate } from '$app/navigation';
  import {
    contentHref,
    translationBusy,
    translationErrorText,
    type AiContent,
    type AiTranslationKind,
  } from '#lib/ai-content.ts';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate, selectClass } from '#lib/ui.ts';
  import AiTranslationStatus from './ai-translation-status.svelte';

  let {
    ai,
    type,
    id,
    locale,
    exists,
    languages,
    versions,
    stale,
    canEdit = true,
    dir = 'ltr',
  }: {
    ai: AiContent;
    type: AiTranslationKind;
    id: string;
    /** The language the editor shows. */
    locale: string;
    /** Whether the content has that language. */
    exists: boolean;
    languages: readonly { code: string }[];
    /** The languages the content has, with their titles. */
    versions: readonly { locale: string; title: string }[];
    /** The language shown is an AI translation that may be out of date. */
    stale: { from: string; since: Date } | null;
    canEdit?: boolean;
    dir?: 'ltr' | 'rtl';
  } = $props();

  // The address keeps the language: without it the page would fall back to the primary one.
  const act = (name: string) => `?/${name}&locale=${encodeURIComponent(locale)}`;
  const has = (code: string) => versions.some((v) => v.locale === code);
  const others = $derived(languages.filter((l) => l.code !== locale));
  const busyTo = (code: string) =>
    ai.records.some((record) => record.to === code && translationBusy(record));
  let chosen = $state<string[]>([]);
  // A language that got a translation on its way meanwhile is no longer chosen.
  const targets = $derived(chosen.filter((code) => !busyTo(code)));
  const replaced = $derived(exists ? targets.filter(has) : []);
  const busy = $derived(ai.records.some(translationBusy));
  let sending = $state(false);

  $effect(() => {
    if (!busy) return;
    const timer = setInterval(() => void invalidate('ai:translations'), 3000);
    return () => clearInterval(timer);
  });

  const sent = () => {
    sending = true;
    return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
      await update({ reset: false });
      sending = false;
      chosen = [];
    };
  };
</script>

{#if stale || ai.translate || ai.alts.length > 0}
  <Card.Root data-testid="ai-translate">
    <Card.Header>
      <Card.Title>{m.ai_translate_title()}</Card.Title>
      {#if ai.translate}
        <Card.Description>{m.ai_translate_hint()}</Card.Description>
      {/if}
    </Card.Header>
    <Card.Content class="grid grid-cols-1 gap-4 text-sm">
      {#if stale}
        <div
          class="border-warning/40 bg-warning/10 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
          role="status"
          data-testid="ai-translate-stale"
        >
          <p class="min-w-0 flex-1">
            {m.ai_translate_stale_notice({ from: stale.from, time: formatDate(stale.since) })}
          </p>
          <div class="flex shrink-0 flex-wrap items-center gap-2">
            {#if ai.translate}
              <form method="POST" action={act('translate')} {@attach enhance(sent)}>
                <input type="hidden" name="from" value={stale.from} />
                <input type="hidden" name="to" value={locale} />
                <input type="hidden" name="overwrite" value="1" />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={busyTo(locale) || sending || ai.modelMissing}
                  data-confirm={m.ai_translate_overwrite_confirm({ locales: locale })}
                >
                  {m.ai_translate_again()}
                </Button>
              </form>
            {/if}
            {#if canEdit}
              <form method="POST" action={act('keepTranslation')} {@attach enhance()}>
                <input type="hidden" name="locale" value={locale} />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  data-confirm={m.ai_translate_keep_confirm()}
                >
                  {m.ai_translate_keep()}
                </Button>
              </form>
            {/if}
          </div>
        </div>
      {/if}

      {#if ai.translate}
        {#if ai.modelMissing}
          <p
            class="border-warning/40 bg-warning/10 rounded-md border p-3"
            role="status"
            data-testid="ai-translate-model-missing"
          >
            {m.ai_translate_model_missing()}
            {#if ai.manage}
              <a href="/ai" class="link">{m.ai_translate_model_missing_admin()}</a>
            {:else}
              {m.ai_writing_model_missing_ask()}
            {/if}
          </p>
        {/if}

        {#if exists}
          {#if others.length === 0}
            <p class="text-muted-foreground">{m.ai_translate_one_language()}</p>
          {:else}
            <form
              method="POST"
              action={act('translate')}
              {@attach enhance(sent)}
              class="grid gap-3"
              data-testid="ai-translate-form"
            >
              <input type="hidden" name="from" value={locale} />
              <input type="hidden" name="overwrite" value={replaced.length > 0 ? '1' : ''} />
              <fieldset class="grid gap-2">
                <legend class="mb-1 font-medium">
                  {m.ai_translate_targets({ locale })}
                </legend>
                {#each others as language (language.code)}
                  <label class="flex flex-wrap items-center gap-2">
                    <input
                      type="checkbox"
                      name="to"
                      value={language.code}
                      bind:group={chosen}
                      disabled={busyTo(language.code)}
                      class="size-4"
                    />
                    <span class="font-mono">{language.code}</span>
                    <span class="text-muted-foreground text-xs">
                      {busyTo(language.code)
                        ? m.ai_translate_target_busy()
                        : has(language.code)
                          ? m.ai_translate_target_exists()
                          : m.ai_translate_target_new()}
                    </span>
                  </label>
                {/each}
              </fieldset>
              <div>
                <Button
                  type="submit"
                  variant="outline"
                  disabled={targets.length === 0 || sending || ai.modelMissing}
                  data-confirm={replaced.length > 0
                    ? m.ai_translate_overwrite_confirm({ locales: replaced.join(', ') })
                    : undefined}
                >
                  {m.ai_translate_start()}
                </Button>
              </div>
            </form>
          {/if}
        {:else if versions.length > 0}
          <form
            method="POST"
            action={act('translate')}
            {@attach enhance(sent)}
            class="flex flex-wrap items-end gap-3"
            data-testid="ai-translate-form"
          >
            <input type="hidden" name="to" value={locale} />
            <label class="grid gap-1.5">
              <span class="font-medium">{m.ai_translate_source({ locale })}</span>
              <select name="from" class="{selectClass} w-64 max-w-full">
                {#each versions as v (v.locale)}
                  <option value={v.locale}>{v.locale} · {v.title}</option>
                {/each}
              </select>
            </label>
            <Button
              type="submit"
              variant="outline"
              disabled={busyTo(locale) || sending || ai.modelMissing}
            >
              {m.ai_translate_start()}
            </Button>
          </form>
        {/if}

        {#if ai.records.length > 0}
          <ul class="divide-y rounded-md border" data-testid="ai-translate-records">
            {#each ai.records as record (record.id)}
              <li
                class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 p-3"
                data-testid="ai-translate-record"
                data-to={record.to}
              >
                <div class="grid min-w-0 gap-1">
                  <p class="flex flex-wrap items-center gap-2">
                    <span class="font-mono text-xs">{record.from} → {record.to}</span>
                    <AiTranslationStatus
                      status={record.status}
                      done={record.callsDone}
                      total={record.callsTotal}
                    />
                  </p>
                  {#if record.status === 'failed'}
                    <p class="text-muted-foreground text-xs break-words">
                      {translationErrorText(record.error)}
                    </p>
                  {/if}
                </div>
                <div class="flex shrink-0 flex-wrap items-center gap-2">
                  {#if record.status === 'done' && record.to !== locale}
                    <a href={contentHref(type, id, record.to)} class="link text-xs">
                      {m.ai_translate_open({ locale: record.to })}
                    </a>
                  {/if}
                  {#if translationBusy(record)}
                    <form method="POST" action={act('cancelTranslation')} {@attach enhance()}>
                      <input type="hidden" name="id" value={record.id} />
                      <Button
                        type="submit"
                        size="sm"
                        variant="outline"
                        aria-label={m.ai_translate_cancel_named({ locale: record.to })}
                        data-confirm={m.ai_translate_cancel_confirm()}
                      >
                        {m.ai_translate_cancel()}
                      </Button>
                    </form>
                  {:else if record.status === 'failed' && record.error !== 'source_gone'}
                    <form method="POST" action={act('retryTranslation')} {@attach enhance()}>
                      <input type="hidden" name="id" value={record.id} />
                      <input type="hidden" name="overwrite" value={has(record.to) ? '1' : ''} />
                      <Button
                        type="submit"
                        size="sm"
                        variant="outline"
                        aria-label={m.ai_translate_retry_named({ locale: record.to })}
                        data-confirm={has(record.to)
                          ? m.ai_translate_overwrite_confirm({ locales: record.to })
                          : undefined}
                      >
                        {m.ai_translate_retry()}
                      </Button>
                    </form>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      {/if}

      {#if ai.alts.length > 0}
        <details class="rounded-md border p-3" data-testid="ai-translate-alts" open>
          <summary class="cursor-pointer font-medium">
            {m.ai_translate_alts_title({ count: ai.alts.length })}
          </summary>
          <p class="text-muted-foreground mt-2 text-xs">
            {ai.adopt ? m.ai_translate_alts_hint() : m.ai_translate_alts_hint_wait()}
          </p>
          <ul class="mt-2 divide-y">
            {#each ai.alts as suggestion (suggestion.mediaId)}
              <li class="flex items-start justify-between gap-3 py-2">
                <div class="grid min-w-0 gap-0.5">
                  <p class="text-muted-foreground truncate text-xs">{suggestion.name}</p>
                  <p class="break-words" {dir} lang={locale}>{suggestion.alt}</p>
                </div>
                {#if ai.adopt}
                  <form method="POST" action={act('adoptAlt')} {@attach enhance()} class="shrink-0">
                    <input type="hidden" name="locale" value={locale} />
                    <input type="hidden" name="mediaId" value={suggestion.mediaId} />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      aria-label={m.ai_translate_alt_adopt_named({ name: suggestion.name })}
                    >
                      {m.ai_translate_alt_adopt()}
                    </Button>
                  </form>
                {/if}
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
