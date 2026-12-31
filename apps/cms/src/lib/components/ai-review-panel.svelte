<script lang="ts">
  // The review of AI text on the editors of pages and catalog items (docs/spec/README.md
  // chapter 14, "审核", "译文的核实提示"; docs/adr/0078): the notice of an AI draft with
  // "已审核" for who may publish, and the figures and standard numbers of the saved text that
  // the source it was translated from does not have. The post editor has its own, older form
  // of the same.
  import { deserialize, enhance } from '$app/forms';
  import type { AiCheck, AiTranslationKind } from '#lib/ai-content.ts';
  import { fieldClaims } from '#lib/ai-grounding.ts';
  import { checkedTexts, type SlotField } from '#lib/ai-translation.ts';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { getToasts } from '#lib/toasts.svelte.ts';
  import { formatDate } from '#lib/ui.ts';

  let {
    type,
    locale,
    dir = 'ltr',
    source,
    aiReview,
    version,
    content,
    check,
    canPublish,
    verified = $bindable([]),
  }: {
    type: AiTranslationKind;
    locale: string;
    dir?: 'ltr' | 'rtl';
    source: string;
    aiReview: { at: Date; by: string | null } | null;
    /** The version of the language shown: what "已审核" confirms (docs/adr/0081, B1). */
    version: Date | string;
    /** The saved content of the language, as the editor shows it. */
    content: unknown;
    check: AiCheck | null;
    canPublish: boolean;
    /** Keys of the claims checked by hand; the editor's marks follow it. */
    verified?: string[];
  } = $props();

  // The address keeps the language: without it the page would fall back to the primary one.
  const act = (name: string) => `?/${name}&locale=${encodeURIComponent(locale)}`;
  const aiDraft = $derived(source === 'ai' && aiReview === null);
  const claims = $derived(
    check && aiDraft
      ? fieldClaims<SlotField>(
          checkedTexts(type, content).map(({ field, text }) => [field, text] as const),
          check.index,
        )
      : [],
  );
  const openClaims = $derived(claims.filter((claim) => !verified.includes(claim.key)));
  const checkedClaims = $derived(claims.filter((claim) => verified.includes(claim.key)));
  const fieldLabel: Record<SlotField, () => string> = {
    title: () => (type === 'catalog_item' ? m.catalog_items_name() : m.pages_title()),
    excerpt: m.posts_excerpt,
    keyTakeaways: m.posts_takeaways,
    body: () => (type === 'catalog_item' ? m.catalog_item_description() : m.posts_body()),
    blocks: m.ai_review_field_blocks,
    applications: m.catalog_item_applications,
    seo: m.ai_review_field_seo,
  };
  const claimNote = (claim: (typeof claims)[number]) =>
    [
      claim.kind === 'standard' ? m.posts_ai_check_kind_standard() : m.posts_ai_check_kind_number(),
      claim.fields.map((name) => fieldLabel[name]()).join(' / '),
      ...(claim.count > 1 ? [m.posts_ai_check_times({ count: claim.count })] : []),
    ].join(' · ');

  const toasts = getToasts();
  let checking = $state(false);
  /** Notes a claim as checked by hand, or takes the note back. */
  async function verify(key: string, on: boolean) {
    checking = true;
    try {
      const data = new FormData();
      data.set('locale', locale);
      data.set('claim', key);
      data.set('verified', String(on));
      const response = await fetch(act('verify'), {
        method: 'POST',
        body: data,
        headers: { 'x-sveltekit-action': 'true' },
      });
      const result = deserialize(await response.text());
      const kept = result.type === 'success' ? result.data?.verified : null;
      if (!Array.isArray(kept)) throw new Error('refused');
      verified = kept as string[];
    } catch {
      toasts.show({ error: true, text: m.posts_ai_check_failed() });
    } finally {
      checking = false;
    }
  }
</script>

{#if aiDraft}
  <div class="mb-6 grid max-w-5xl grid-cols-1 gap-3" data-testid="ai-review">
    <div
      class="border-warning/40 bg-warning/10 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm"
      role="status"
    >
      <p class="min-w-0 flex-1">
        {canPublish ? m.ai_review_notice() : m.ai_review_notice_wait()}
      </p>
      {#if canPublish}
        <form method="POST" action={act('review')} {@attach enhance()}>
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="version" value={new Date(version).toISOString()} />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            data-confirm={openClaims.length > 0
              ? m.ai_review_confirm_open({ count: openClaims.length })
              : m.ai_review_confirm()}
          >
            {m.posts_ai_review()}
          </Button>
        </form>
      {/if}
    </div>

    {#if check}
      <section
        class="rounded-md border p-3 text-sm"
        aria-labelledby="ai-check-title"
        data-testid="ai-check"
      >
        <h2 id="ai-check-title" class="font-medium">{m.posts_ai_check_title()}</h2>
        {#if openClaims.length === 0}
          <p class="text-muted-foreground mt-1 text-xs" role="status">
            {checkedClaims.length > 0
              ? m.posts_ai_check_all_verified()
              : m.ai_check_translation_none()}
          </p>
        {:else}
          <p class="text-muted-foreground mt-1 text-xs">
            {m.ai_check_translation_hint({ count: openClaims.length })}
          </p>
          <ul class="mt-2 divide-y" data-testid="ai-check-open">
            {#each openClaims as claim (claim.key)}
              <li class="flex items-start justify-between gap-3 py-2">
                <div class="grid min-w-0 gap-0.5">
                  <p class="flex flex-wrap items-baseline gap-x-2">
                    <mark class="flagged px-0.5 font-medium" {dir} lang={locale}>{claim.text}</mark>
                    <span class="text-muted-foreground text-xs">{claimNote(claim)}</span>
                  </p>
                  <p class="text-muted-foreground text-xs break-words" {dir} lang={locale}>
                    {claim.context}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  class="shrink-0"
                  disabled={checking}
                  onclick={() => verify(claim.key, true)}
                >
                  {m.posts_ai_check_verify()}
                </Button>
              </li>
            {/each}
          </ul>
        {/if}
        {#if checkedClaims.length > 0}
          <details class="mt-2 border-t pt-2" data-testid="ai-check-done">
            <summary class="text-muted-foreground cursor-pointer text-xs">
              {m.posts_ai_check_verified_title({ count: checkedClaims.length })}
            </summary>
            <ul class="mt-1 divide-y">
              {#each checkedClaims as claim (claim.key)}
                <li class="flex items-center justify-between gap-3 py-1.5">
                  <p class="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span class="font-medium" {dir} lang={locale}>{claim.text}</span>
                    <span class="text-muted-foreground text-xs">{claimNote(claim)}</span>
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    class="shrink-0"
                    disabled={checking}
                    onclick={() => verify(claim.key, false)}
                  >
                    {m.posts_ai_check_undo()}
                  </Button>
                </li>
              {/each}
            </ul>
          </details>
        {/if}
      </section>
    {/if}
  </div>
{:else if aiReview}
  <p class="text-muted-foreground mb-4 text-xs" data-testid="ai-reviewed">
    {m.ai_review_done_by({ name: aiReview.by ?? '—', time: formatDate(aiReview.at) })}
  </p>
{/if}
