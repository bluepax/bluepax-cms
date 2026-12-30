<script lang="ts">
  import { contentPath, type RouteTemplates } from '@bluepax/presets/routes';
  import { onMount } from 'svelte';
  import { deserialize, enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import type { PickedMedia } from '#lib/components/media-dialog.svelte';
  import MediaPicker from '#lib/components/media-picker.svelte';
  import ItemPicker, { type PickedItem } from '#lib/components/item-picker.svelte';
  import OrderedPicker from '#lib/components/ordered-picker.svelte';
  import RichTextEditor from '#lib/components/rich-text-editor.svelte';
  import SeoPanel, { type SchemaBase, type SeoState } from '#lib/components/seo-panel.svelte';
  import PreviewLink from '#lib/components/preview-link.svelte';
  import ScheduleControl from '#lib/components/schedule-control.svelte';
  import ScheduleNotice from '#lib/components/schedule-notice.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import {
    postClaims,
    ungroundedClaims,
    type AiCheckField,
    type GroundingIndex,
  } from '#lib/ai-grounding.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn, statusClass, statusText, type Status } from '#lib/pages.ts';
  import { labelIn, postErrorText } from '#lib/posts.ts';
  import { scheduleBadge, scheduleClass, type ScheduleDetails } from '#lib/schedules.ts';
  import { formatDate, textareaClass } from '#lib/ui.ts';
  import { guardUnsaved } from '#lib/confirm.svelte.ts';
  import { getToasts } from '#lib/toasts.svelte.ts';

  // The editor of one post language: title, excerpt, body, key takeaways, the fields shared by
  // all languages (cover, categories, tags, authors) and the SEO panel, in one form. The status
  // buttons save the form too, so nothing typed is lost. A published language keeps its live
  // version: saving stores the edits in its working copy, and shared fields edited while any
  // language is live go into theirs; both go live when a language is published
  // (docs/adr/0020). The shared fields are only sent after they were changed, so saving one
  // language never overwrites another editor's shared changes.
  interface Translation {
    locale: string;
    title: string;
    slug: string;
    excerpt: string;
    body: unknown;
    keyTakeaways: string[];
    status: Status;
    source: string;
    aiReview: { at: Date; by: string | null } | null;
    publishedAt: Date | null;
    pendingPublishedAt: Date | null;
    modifiedAt: Date | null;
    unpublishedAt: Date | null;
    updatedAt: Date;
    updatedBy: string | null;
    seo: SeoState;
    workingCopy: { status: 'draft' | 'in_review'; updatedAt: Date } | null;
    liveUpdatedAt: Date;
    schedule: ScheduleDetails | null;
  }
  interface Shared {
    id: string;
    cover: string | null;
    categoryIds: string[];
    tagIds: string[];
    authorIds: string[];
    catalogItemIds: string[];
    updatedAt: Date;
    sharedCopy: { status: 'draft' | 'in_review'; updatedAt: Date } | null;
  }
  type Options = { id: string; names: Record<string, string> }[];

  let {
    post,
    translation,
    media: initialMedia,
    dir,
    primary,
    options,
    items: initialItems,
    aiAlts,
    aiCheck,
    catalog,
    reserved,
    frontendBaseUrl,
    routes,
    site,
    can,
    canDeleteTranslation,
    otherPublished,
    timeZone,
    now,
    form,
  }: {
    post: Shared;
    translation: Translation;
    media: Record<string, PickedMedia>;
    dir: 'ltr' | 'rtl';
    primary: string;
    options: { categories: Options; tags: Options; authors: Options };
    /** Catalog items the post relates to or shows as cards, by ID. */
    items: Record<string, PickedItem>;
    /** Image suggestions of the AI draft this language came from; none otherwise. */
    aiAlts: string[];
    /**
     * What the figures and standard numbers of an AI draft are checked against, and those
     * already checked by hand; null when there is nothing to check (docs/adr/0077).
     */
    aiCheck: { kind?: 'draft' | 'translation'; index: GroundingIndex; verified: string[] } | null;
    /** Whether the catalog module is on: related items and cards can be picked. */
    catalog: boolean;
    reserved: string[];
    frontendBaseUrl: string;
    routes: RouteTemplates;
    site: { name: string; publisher: { type: string; name: string } };
    can: { publish: boolean; delete: boolean; taxonomy: boolean; authors: boolean };
    canDeleteTranslation: boolean;
    /** Other languages that are live: changes of the shared fields reach them too. */
    otherPublished: string[];
    /** The site's time zone, for scheduled publications. */
    timeZone: string;
    /** When the page was loaded (ISO 8601). */
    now: string;
    form: unknown;
  } = $props();

  // Local copies: the parent re-creates this component after every save (keyed by updatedAt).
  // svelte-ignore state_referenced_locally
  const locale = translation.locale;
  /** As many catalog items as a post relates to (MAX_CATALOG_ITEMS of the posts module). */
  const MAX_CATALOG_ITEMS = 12;
  // svelte-ignore state_referenced_locally
  let title = $state(translation.title);
  // svelte-ignore state_referenced_locally
  let slug = $state(translation.slug);
  // svelte-ignore state_referenced_locally
  let excerpt = $state(translation.excerpt);
  // svelte-ignore state_referenced_locally
  let body = $state(structuredClone(translation.body));
  // svelte-ignore state_referenced_locally
  let takeaways = $state(translation.keyTakeaways.join('\n'));
  // svelte-ignore state_referenced_locally
  let seo = $state(structuredClone(translation.seo));
  // svelte-ignore state_referenced_locally
  let media = $state({ ...initialMedia });
  // svelte-ignore state_referenced_locally
  let cover = $state(post.cover);
  // svelte-ignore state_referenced_locally
  let categoryIds = $state([...post.categoryIds]);
  // svelte-ignore state_referenced_locally
  let tagIds = $state([...post.tagIds]);
  // svelte-ignore state_referenced_locally
  let authorIds = $state([...post.authorIds]);
  // svelte-ignore state_referenced_locally
  let catalogItemIds = $state([...post.catalogItemIds]);
  // svelte-ignore state_referenced_locally
  let items = $state({ ...initialItems });
  /** The publication date in the browser's time zone, for the datetime-local input. */
  // svelte-ignore state_referenced_locally
  let publishedLocal = $state(
    localInput(translation.pendingPublishedAt ?? translation.publishedAt),
  );
  let dirty = $state(false);
  let sharedDirty = $state(false);
  /** The date is only sent once changed: the input has no seconds, the stored date has. */
  let dateDirty = $state(false);
  let submitting = $state(false);

  const invalid = $derived(failedIn(form));
  const status = $derived(translation.status);
  // AI text waits for its review: until someone who may publish confirms it, the server
  // refuses to publish or schedule it (docs/adr/0076).
  const aiDraft = $derived(translation.source === 'ai' && translation.aiReview === null);
  // Figures and standard numbers of the draft that its grounding does not hold, read from what
  // the form holds right now (chapter 14, "核实提示"): corrected or removed, they are gone;
  // typed in, they appear. Marked in the body and listed under it; nothing of it is saved
  // with the post.
  // svelte-ignore state_referenced_locally
  let verified = $state(aiCheck?.verified ?? []);
  let checking = $state(false);
  const claims = $derived(
    aiCheck && aiDraft
      ? postClaims(
          {
            title,
            excerpt,
            keyTakeaways: takeaways.split('\n'),
            description: seo.metaDescription,
            body,
          },
          aiCheck.index,
        )
      : [],
  );
  // The text was translated: it is checked against its source, not against a brief.
  const translated = $derived(aiCheck?.kind === 'translation');
  const openClaims = $derived(claims.filter((claim) => !verified.includes(claim.key)));
  const checkedClaims = $derived(claims.filter((claim) => verified.includes(claim.key)));
  const flag = $derived.by(() => {
    if (!aiCheck || !aiDraft) return undefined;
    const { index } = aiCheck;
    const done = verified;
    return (text: string) =>
      ungroundedClaims(text, index).filter((claim) => !done.includes(claim.key));
  });
  const fieldLabel: Record<AiCheckField, () => string> = {
    title: m.pages_title,
    excerpt: m.posts_excerpt,
    keyTakeaways: m.posts_takeaways,
    description: m.posts_ai_check_field_description,
    body: m.posts_body,
  };
  const claimNote = (claim: (typeof claims)[number]) =>
    [
      claim.kind === 'standard' ? m.posts_ai_check_kind_standard() : m.posts_ai_check_kind_number(),
      claim.fields.map((name) => fieldLabel[name]()).join(' / '),
      ...(claim.count > 1 ? [m.posts_ai_check_times({ count: claim.count })] : []),
    ].join(' · ');

  const toasts = getToasts();
  /** Notes a claim as checked by hand, or takes the note back; the form is not sent. */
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

  // Unpublished changes this editor shows: the language's working copy and the shared one,
  // in review only when both are (status.ts copyState).
  const parts = $derived(
    [translation.workingCopy, post.sharedCopy].filter((p) => p !== null).map((p) => p.status),
  );
  const copy = $derived(
    parts.length === 0 ? null : parts.every((p) => p === 'in_review') ? 'in_review' : 'draft',
  );
  // Every button saves the form first, so edits not saved yet count.
  const canSubmit = $derived(
    copy
      ? copy === 'draft'
      : status === 'draft' || status === 'unpublished' || (status === 'published' && dirty),
  );
  const canWithdraw = $derived(copy ? copy === 'in_review' : status === 'in_review');
  const canPublish = $derived(status !== 'published' || copy !== null || dirty);
  /** Languages the server asked to confirm after a publication without confirmation. */
  const asked = $derived(
    (form as { details?: { locales?: string[] } } | null)?.details?.locales ?? [],
  );
  /** Languages to confirm when the shared changes would go live there too (chapter 6). */
  const sharedReach = $derived.by(() => {
    const pending = post.sharedCopy !== null || sharedDirty || asked.length > 0;
    return pending ? [...new Set([...otherPublished, ...asked])] : [];
  });
  // The confirmation is only sent once someone saw the question: in the browser's dialog, or
  // in the message after the server refused a publication without it (without JavaScript).
  let hydrated = $state(false);
  onMount(() => (hydrated = true));
  const markDirty = () => (dirty = true);
  const markShared = () => {
    dirty = true;
    sharedDirty = true;
  };
  /** Action URL that keeps the language in the address after the form is handled. */
  const act = (name: string) => `?/${name}&locale=${encodeURIComponent(locale)}`;
  const labelled = (list: Options) =>
    list.map((o) => ({ id: o.id, label: labelIn(o.names, locale, primary) }));
  const resolve = (id: string) => media[id]?.thumbUrl ?? null;

  function localInput(value: Date | string | null): string {
    if (!value) return '';
    const date = new Date(value);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  const publishedIso = $derived(publishedLocal ? new Date(publishedLocal).toISOString() : '');

  // Same rule as the route templates (`/{locale}/blog/{slug}`).
  const path = $derived(contentPath('post', locale, slug, routes));
  const schema = (shown: SchemaBase) => ({
    '@type': 'BlogPosting',
    ...shown,
    headline: title,
    ...(translation.publishedAt && {
      datePublished: new Date(translation.publishedAt).toISOString(),
    }),
    ...(translation.modifiedAt && {
      dateModified: new Date(translation.modifiedAt).toISOString(),
    }),
    author: authorIds.map((id) => ({
      '@type': 'Person',
      name: labelIn(options.authors.find((a) => a.id === id)?.names ?? {}, locale, primary),
    })),
    publisher: {
      '@type': site.publisher.type === 'person' ? 'Person' : 'Organization',
      name: site.publisher.name || site.name,
    },
  });

  guardUnsaved(() => dirty && !submitting);

  const submit: SubmitFunction = () => {
    submitting = true;
    return async ({ result, update }) => {
      await update({ reset: false });
      submitting = false;
      if (result.type === 'success' || result.type === 'redirect') dirty = false;
    };
  };
</script>

<svelte:window
  onbeforeunload={(event) => {
    if (dirty && !submitting) event.preventDefault();
  }}
/>

<form
  method="POST"
  action={act('save')}
  {@attach enhance(submit)}
  oninput={markDirty}
  class="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,1fr)_22rem]"
>
  <input type="hidden" name="locale" value={locale} />
  <input type="hidden" name="version" value={new Date(translation.updatedAt).toISOString()} />
  <input type="hidden" name="sharedVersion" value={new Date(post.updatedAt).toISOString()} />
  <input type="hidden" name="body" value={JSON.stringify(body)} />
  {#if sharedDirty}
    <input
      type="hidden"
      name="shared"
      value={JSON.stringify({ cover, categoryIds, tagIds, authorIds, catalogItemIds })}
    />
  {/if}
  {#if can.publish && dateDirty}
    <input type="hidden" name="publishedAt" value={publishedIso} />
  {/if}
  {#if sharedReach.length > 0 && (hydrated || asked.length > 0)}
    <input type="hidden" name="confirmShared" value={sharedReach.join(',')} />
  {/if}

  <div class="action-bar flex flex-wrap items-center justify-between gap-x-4 gap-y-2 lg:col-span-2">
    <div class="flex flex-wrap items-center gap-3 text-sm">
      <span class={statusClass(status)}>
        {statusText(status)}
      </span>
      {#if aiDraft}
        <span class="status tone-warning">{m.posts_source_ai()}</span>
      {:else if translation.source === 'ai'}
        <span class="status tone-info">{m.posts_ai_reviewed_badge()}</span>
      {/if}
      {#if copy}
        <span class="status tone-warning">
          {copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
        </span>
      {/if}
      {#if translation.schedule}
        <span class={scheduleClass(translation.schedule)}>
          {scheduleBadge(translation.schedule, timeZone)}
        </span>
      {/if}
      {#if dirty}<span class="text-xs text-warning-text">
          {m.pages_unsaved_badge()}
        </span>{/if}
    </div>
    <div class="flex flex-wrap gap-2">
      <Button type="submit" size="sm" variant="outline" disabled={submitting}>{m.save()}</Button>
      <PreviewLink type="post" id={post.id} {locale} />
      {#if canSubmit}
        <Button
          type="submit"
          size="sm"
          variant="outline"
          formaction={act('submit')}
          disabled={submitting}
        >
          {m.pages_submit()}
        </Button>
      {/if}
      {#if canWithdraw}
        <Button
          type="submit"
          size="sm"
          variant="ghost"
          formaction={act('withdraw')}
          disabled={submitting}
        >
          {m.pages_withdraw()}
        </Button>
      {/if}
      {#if can.publish && canPublish}
        <Button
          type="submit"
          size="sm"
          formaction={act('publish')}
          data-confirm={sharedReach.length > 0
            ? m.posts_shared_confirm({ locales: sharedReach.join(m.list_separator()) })
            : undefined}
          disabled={submitting}
        >
          {status === 'published' ? m.pages_publish_changes() : m.pages_publish()}
        </Button>
      {/if}
      {#if can.publish && (canPublish || translation.schedule)}
        <ScheduleControl
          schedule={translation.schedule}
          {timeZone}
          {now}
          canSchedule={canPublish}
          {act}
          {submitting}
          invalid={invalid('scheduleAt')}
          confirm={sharedReach.length > 0
            ? m.posts_schedule_shared_confirm({ locales: sharedReach.join(m.list_separator()) })
            : undefined}
        />
      {/if}
      {#if copy}
        <Button
          type="submit"
          size="sm"
          variant="ghost"
          formaction={act('discard')}
          formnovalidate
          data-confirm={post.sharedCopy ? m.posts_discard_confirm() : m.pages_discard_confirm()}
          disabled={submitting}
        >
          {m.pages_discard()}
        </Button>
      {/if}
      {#if can.publish && status === 'published'}
        <Button
          type="submit"
          size="sm"
          variant="ghost"
          formaction={act('unpublish')}
          data-confirm={m.pages_unpublish_confirm()}
          disabled={submitting}
        >
          {m.pages_unpublish()}
        </Button>
      {/if}
    </div>
  </div>

  <div class="grid grid-cols-1 content-start gap-6">
    <p class="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {#if translation.publishedAt}
        <span>
          {m.posts_published_on({ time: formatDate(translation.publishedAt) })}
        </span>
      {/if}
      {#if translation.modifiedAt}
        <span>
          {m.posts_modified_on({ time: formatDate(translation.modifiedAt) })}
        </span>
      {/if}
      {#if status === 'unpublished' && translation.unpublishedAt}
        <span>
          {m.pages_unpublished_at({ time: formatDate(translation.unpublishedAt) })}
        </span>
      {/if}
      <span>
        {m.pages_updated_by({
          time: formatDate(translation.updatedAt),
          name: translation.updatedBy ?? '—',
        })}
      </span>
    </p>
    {#if copy && status === 'published'}
      <p class="text-muted-foreground -mt-4 text-xs">
        {m.pages_copy_hint({ time: formatDate(translation.liveUpdatedAt) })}
      </p>
    {:else if copy}
      <p class="text-muted-foreground -mt-4 text-xs">{m.pages_copy_offline_hint()}</p>
    {:else if status === 'published'}
      <p class="text-muted-foreground -mt-4 text-xs">{m.posts_live_hint()}</p>
    {/if}
    {#if aiDraft}
      <div
        class="border-warning/40 bg-warning/10 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm"
        role="status"
      >
        <p class="min-w-0 flex-1">
          {can.publish ? m.posts_ai_draft_notice() : m.posts_ai_draft_notice_wait()}
        </p>
        {#if can.publish}
          <Button
            type="submit"
            size="sm"
            variant="outline"
            formaction={act('review')}
            data-confirm={openClaims.length > 0
              ? m.posts_ai_review_confirm_open({ count: openClaims.length })
              : m.posts_ai_review_confirm()}
            disabled={submitting}
          >
            {m.posts_ai_review()}
          </Button>
        {/if}
      </div>
    {:else if translation.aiReview}
      <p class="text-muted-foreground -mt-4 text-xs">
        {m.posts_ai_reviewed_by({
          name: translation.aiReview.by ?? '—',
          time: formatDate(translation.aiReview.at),
        })}
      </p>
    {/if}
    {#if translation.schedule}
      <ScheduleNotice
        schedule={translation.schedule}
        {timeZone}
        errorText={(code, details) => postErrorText(code, details)}
      />
    {/if}

    <label class="grid gap-1">
      <span class="text-sm font-medium">{m.pages_title()}</span>
      <Input
        name="title"
        {dir}
        lang={locale}
        required
        maxlength={200}
        class="h-11 text-lg"
        bind:value={title}
        aria-invalid={invalid('title')}
      />
    </label>

    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.posts_excerpt()}</span>
      <textarea
        name="excerpt"
        class={textareaClass}
        {dir}
        lang={locale}
        maxlength={1000}
        bind:value={excerpt}
        aria-invalid={invalid('excerpt')}></textarea>
      <span class="text-muted-foreground text-xs">{m.posts_excerpt_hint()}</span>
    </label>

    <RichTextEditor
      id="post-body"
      label={m.posts_body()}
      {dir}
      lang={locale}
      {resolve}
      value={$state.snapshot(body) as never}
      invalid={invalid('body')}
      cards={catalog}
      {flag}
      flagTitle={translated ? m.ai_check_translation_mark() : m.posts_ai_check_mark()}
      bind:items
      onchange={(doc) => {
        body = doc;
        markDirty();
      }}
      onmedia={(item) => (media[item.id] = item)}
    />

    {#if aiCheck && aiDraft}
      <section
        class="-mt-3 rounded-md border p-3 text-sm"
        aria-labelledby="ai-check-title"
        data-testid="post-ai-check"
      >
        <h2 id="ai-check-title" class="font-medium">{m.posts_ai_check_title()}</h2>
        {#if openClaims.length === 0}
          <p class="text-muted-foreground mt-1 text-xs" role="status">
            {checkedClaims.length > 0
              ? m.posts_ai_check_all_verified()
              : translated
                ? m.ai_check_translation_none()
                : m.posts_ai_check_none()}
          </p>
        {:else}
          <p class="text-muted-foreground mt-1 text-xs">
            {translated
              ? m.ai_check_translation_hint({ count: openClaims.length })
              : m.posts_ai_check_hint({ count: openClaims.length })}
          </p>
          <ul class="mt-2 divide-y" data-testid="post-ai-check-open">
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
          <details class="mt-2 border-t pt-2" data-testid="post-ai-check-done">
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

    {#if aiAlts.length > 0}
      <details class="-mt-3 rounded-md border p-3 text-sm" data-testid="post-ai-alts">
        <summary class="cursor-pointer font-medium">{m.posts_ai_alts_title()}</summary>
        <p class="text-muted-foreground mt-2 text-xs">{m.posts_ai_alts_hint()}</p>
        <ul class="mt-2 list-disc ps-5" {dir} lang={locale}>
          {#each aiAlts as suggestion (suggestion)}
            <li>{suggestion}</li>
          {/each}
        </ul>
      </details>
    {/if}

    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.posts_takeaways()}</span>
      <textarea
        name="keyTakeaways"
        class="{textareaClass} min-h-24"
        {dir}
        lang={locale}
        bind:value={takeaways}
        aria-invalid={invalid('keyTakeaways')}></textarea>
      <span class="text-muted-foreground text-xs">{m.posts_takeaways_hint()}</span>
    </label>

    <section class="bg-card grid gap-4 rounded-lg border p-4" aria-labelledby="shared-title">
      <div>
        <h2 id="shared-title" class="text-base font-semibold">{m.posts_shared()}</h2>
        <p class="text-muted-foreground text-xs">{m.posts_shared_hint()}</p>
        {#if post.sharedCopy}
          <p class="mt-1 text-xs text-warning-text">{m.posts_shared_pending()}</p>
        {/if}
      </div>
      <MediaPicker
        id="post-cover"
        label={m.posts_cover()}
        hint={m.posts_cover_hint()}
        kind="image"
        value={cover ? (media[cover] ?? null) : null}
        invalid={invalid('cover')}
        onchange={(item) => {
          if (item) media[item.id] = item;
          cover = item?.id ?? null;
          markShared();
        }}
      />
      <div class="grid gap-4 md:grid-cols-2">
        <OrderedPicker
          id="post-categories"
          label={m.posts_categories()}
          hint={m.posts_categories_hint()}
          options={labelled(options.categories)}
          bind:value={categoryIds}
          max={10}
          {dir}
          invalid={invalid('categoryIds')}
          onchange={markShared}
        />
        <OrderedPicker
          id="post-authors"
          label={m.posts_authors()}
          hint={m.posts_authors_hint()}
          options={labelled(options.authors)}
          bind:value={authorIds}
          max={10}
          {dir}
          invalid={invalid('authorIds')}
          onchange={markShared}
        />
      </div>
      <OrderedPicker
        id="post-tags"
        label={m.posts_tags()}
        options={labelled(options.tags)}
        bind:value={tagIds}
        max={50}
        ordered={false}
        {dir}
        invalid={invalid('tagIds')}
        onchange={markShared}
      />
      {#if catalog}
        <ItemPicker
          id="post-items"
          label={m.posts_catalog_items()}
          hint={m.posts_catalog_items_hint({ max: MAX_CATALOG_ITEMS })}
          empty={m.blocks_catalog_items_empty()}
          value={catalogItemIds}
          bind:known={items}
          {locale}
          max={MAX_CATALOG_ITEMS}
          invalid={invalid('catalogItemIds')}
          onchange={(ids) => {
            catalogItemIds = ids;
            markShared();
          }}
        />
      {/if}
      {#if can.taxonomy || can.authors}
        <p class="text-muted-foreground text-xs">
          {#if can.taxonomy}
            <a href="/posts/categories" class="link">{m.posts_manage_categories()}</a> ·
            <a href="/posts/tags" class="link">{m.posts_manage_tags()}</a>
          {/if}
          {#if can.taxonomy && can.authors}·{/if}
          {#if can.authors}
            <a href="/posts/authors" class="link">{m.posts_manage_authors()}</a>
          {/if}
        </p>
      {/if}
    </section>

    {#if can.publish}
      <label class="grid max-w-xs gap-1 text-sm">
        <span class="font-medium">{m.posts_published_date()}</span>
        <Input
          type="datetime-local"
          bind:value={publishedLocal}
          oninput={() => (dateDirty = true)}
          aria-invalid={invalid('publishedAt')}
        />
        <span class="text-muted-foreground text-xs">
          {m.posts_published_date_hint()}
          {#if translation.pendingPublishedAt}{m.posts_published_date_pending()}{/if}
        </span>
      </label>
    {/if}

    {#if can.delete}
      <div class="flex flex-wrap gap-2 border-t pt-4">
        {#if canDeleteTranslation}
          <Button
            type="submit"
            size="sm"
            variant="outline"
            formaction={act('deleteTranslation')}
            formnovalidate
            data-confirm={m.posts_delete_translation_confirm({ locale })}
            disabled={submitting}
          >
            {m.pages_delete_translation({ locale })}
          </Button>
        {/if}
        <Button
          type="submit"
          size="sm"
          variant="destructive"
          formaction={act('deletePost')}
          formnovalidate
          data-confirm={m.posts_delete_confirm()}
          disabled={submitting}
        >
          {m.posts_delete()}
        </Button>
      </div>
    {/if}
  </div>

  <aside class="lg:sticky lg:top-20 lg:max-h-[calc(100svh-6rem)] lg:self-start lg:overflow-y-auto">
    <div class="bg-card rounded-lg border p-4">
      <h2 class="mb-4 text-base font-semibold">{m.seo_panel()}</h2>
      <SeoPanel
        bind:seo
        bind:slug
        {title}
        {locale}
        {dir}
        {path}
        {frontendBaseUrl}
        {schema}
        bind:media
        {reserved}
        {invalid}
        onchange={markDirty}
      />
    </div>
  </aside>
</form>
