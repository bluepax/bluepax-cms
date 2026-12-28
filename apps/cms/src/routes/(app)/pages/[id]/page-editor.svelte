<script lang="ts">
  import { pagePath, type RouteTemplates } from '@bluepax/presets/routes';
  import { enhance } from '$app/forms';
  import { beforeNavigate } from '$app/navigation';
  import type { SubmitFunction } from '$app/forms';
  import type { PickedMedia } from '#lib/components/media-dialog.svelte';
  import type { PickedItem } from '#lib/components/item-picker.svelte';
  import type { PickedPost } from '#lib/components/post-picker.svelte';
  import PreviewLink from '#lib/components/preview-link.svelte';
  import ScheduleControl from '#lib/components/schedule-control.svelte';
  import ScheduleNotice from '#lib/components/schedule-notice.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn, pageErrorText, statusClass, statusText, type Status } from '#lib/pages.ts';
  import { scheduleBadge, scheduleClass, type ScheduleDetails } from '#lib/schedules.ts';
  import { formatDate } from '#lib/ui.ts';
  import SeoPanel, { type SchemaBase, type SeoState } from '#lib/components/seo-panel.svelte';
  import BlockEditor, {
    type CatalogOptions,
    type EditedBlock,
    type NetworkOptions,
  } from './block-editor.svelte';

  // The editor of one language: title, blocks and the SEO panel in one form. The status
  // buttons save the form too, so nothing typed is lost. A published language keeps its live
  // version: saving stores the edits in its working copy, which is published or discarded
  // later (docs/adr/0020).
  interface Translation {
    pageId: string;
    locale: string;
    title: string;
    slug: string;
    status: Status;
    publishedAt: Date | null;
    unpublishedAt: Date | null;
    updatedAt: Date;
    updatedBy: string | null;
    seo: SeoState;
    blocks: EditedBlock[];
    workingCopy: { status: 'draft' | 'in_review'; updatedAt: Date } | null;
    liveUpdatedAt: Date;
    schedule: ScheduleDetails | null;
  }

  let {
    translation,
    media: initialMedia,
    dir,
    isHome,
    offered,
    templates,
    hiddenFeatures,
    reserved,
    frontendBaseUrl,
    routes,
    site,
    primary,
    postCategories,
    network,
    posts: initialPosts,
    catalog,
    businessTypes,
    items: initialItems,
    can,
    canDeleteTranslation,
    timeZone,
    now,
    form,
  }: {
    translation: Translation;
    media: Record<string, PickedMedia>;
    dir: 'ltr' | 'rtl';
    isHome: boolean;
    offered: string[];
    templates: Record<string, unknown>;
    hiddenFeatures: Record<string, string[]>;
    reserved: string[];
    frontendBaseUrl: string;
    routes: RouteTemplates;
    site: { name: string; publisher: { type: string; name: string } };
    primary: string;
    postCategories: { id: string; names: Record<string, string> }[];
    network: NetworkOptions;
    posts: Record<string, PickedPost>;
    catalog: CatalogOptions | null;
    businessTypes: { key: string; name: Record<string, string>; enabled: boolean }[];
    items: Record<string, PickedItem>;
    can: { publish: boolean; delete: boolean };
    canDeleteTranslation: boolean;
    /** The site's time zone, for scheduled publications. */
    timeZone: string;
    /** When the page was loaded (ISO 8601). */
    now: string;
    form: unknown;
  } = $props();

  // Local copies: the parent re-creates this component after every save (keyed by updatedAt).
  // svelte-ignore state_referenced_locally
  let title = $state(translation.title);
  // svelte-ignore state_referenced_locally
  let slug = $state(translation.slug);
  // svelte-ignore state_referenced_locally
  let seo = $state(structuredClone(translation.seo));
  // svelte-ignore state_referenced_locally
  let blocks = $state(structuredClone(translation.blocks));
  // svelte-ignore state_referenced_locally
  let media = $state({ ...initialMedia });
  // svelte-ignore state_referenced_locally
  let posts = $state({ ...initialPosts });
  // svelte-ignore state_referenced_locally
  let items = $state({ ...initialItems });
  let dirty = $state(false);
  let submitting = $state(false);

  const invalid = $derived(failedIn(form));
  const status = $derived(translation.status);
  const copy = $derived(translation.workingCopy?.status ?? null);
  // What the buttons may do: through the working copy when there is one (status.ts canAct).
  // Edits not saved yet count, since every button saves the form first.
  const canSubmit = $derived(
    copy
      ? copy === 'draft'
      : status === 'draft' || status === 'unpublished' || (status === 'published' && dirty),
  );
  const canWithdraw = $derived(copy ? copy === 'in_review' : status === 'in_review');
  const canPublish = $derived(status !== 'published' || copy !== null || dirty);
  const markDirty = () => (dirty = true);
  // The address from the route templates: the home page has its own template.
  const path = $derived(pagePath(translation.locale, slug, isHome, routes));
  const schema = (shown: SchemaBase) => ({
    '@type': 'WebPage',
    ...shown,
    publisher: {
      '@type': site.publisher.type === 'person' ? 'Person' : 'Organization',
      name: site.publisher.name || site.name,
    },
  });
  /** Action URL that keeps the language in the address after the form is handled. */
  const act = (name: string) => `?/${name}&locale=${encodeURIComponent(translation.locale)}`;

  beforeNavigate((navigation) => {
    if (dirty && !submitting && !confirm(m.pages_unsaved())) navigation.cancel();
  });

  const submit: SubmitFunction = ({ submitter, cancel }) => {
    const message = submitter?.getAttribute('data-confirm');
    if (message && !confirm(message)) {
      cancel();
      return;
    }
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
  class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]"
>
  <input type="hidden" name="locale" value={translation.locale} />
  <input type="hidden" name="version" value={new Date(translation.updatedAt).toISOString()} />
  <input type="hidden" name="blocks" value={JSON.stringify($state.snapshot(blocks))} />

  <div class="grid content-start gap-6">
    <div class="bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
      <div class="flex flex-wrap items-center gap-3 text-sm">
        <span class="rounded px-2 py-0.5 text-xs font-medium {statusClass(status)}">
          {statusText(status)}
        </span>
        {#if translation.publishedAt}
          <span class="text-muted-foreground text-xs">
            {m.pages_published_at({ time: formatDate(translation.publishedAt) })}
          </span>
        {/if}
        {#if status === 'unpublished' && translation.unpublishedAt}
          <span class="text-muted-foreground text-xs">
            {m.pages_unpublished_at({ time: formatDate(translation.unpublishedAt) })}
          </span>
        {/if}
        <span class="text-muted-foreground text-xs">
          {m.pages_updated_by({
            time: formatDate(translation.updatedAt),
            name: translation.updatedBy ?? '—',
          })}
        </span>
        {#if copy}
          <span
            class="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-200"
          >
            {copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
          </span>
        {/if}
        {#if translation.schedule}
          <span
            class="rounded px-2 py-0.5 text-xs font-medium {scheduleClass(translation.schedule)}"
          >
            {scheduleBadge(translation.schedule, timeZone)}
          </span>
        {/if}
        {#if dirty}<span class="text-xs text-amber-700 dark:text-amber-400">
            {m.pages_unsaved_badge()}
          </span>{/if}
      </div>
      <div class="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="outline" disabled={submitting}>{m.save()}</Button>
        <PreviewLink type="page" id={translation.pageId} locale={translation.locale} />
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
            variant="outline"
            formaction={act('withdraw')}
            disabled={submitting}
          >
            {m.pages_withdraw()}
          </Button>
        {/if}
        {#if can.publish && canPublish}
          <Button type="submit" size="sm" formaction={act('publish')} disabled={submitting}>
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
          />
        {/if}
        {#if copy}
          <Button
            type="submit"
            size="sm"
            variant="outline"
            formaction={act('discard')}
            formnovalidate
            data-confirm={m.pages_discard_confirm()}
            disabled={submitting}
          >
            {m.pages_discard()}
          </Button>
        {/if}
        {#if can.publish && status === 'published'}
          <Button
            type="submit"
            size="sm"
            variant="outline"
            formaction={act('unpublish')}
            data-confirm={m.pages_unpublish_confirm()}
            disabled={submitting}
          >
            {m.pages_unpublish()}
          </Button>
        {/if}
      </div>
    </div>
    {#if copy && status === 'published'}
      <p class="text-muted-foreground -mt-4 text-xs">
        {m.pages_copy_hint({ time: formatDate(translation.liveUpdatedAt) })}
      </p>
    {:else if copy}
      <p class="text-muted-foreground -mt-4 text-xs">{m.pages_copy_offline_hint()}</p>
    {:else if status === 'published'}
      <p class="text-muted-foreground -mt-4 text-xs">{m.pages_live_hint()}</p>
    {/if}
    {#if translation.schedule}
      <ScheduleNotice
        schedule={translation.schedule}
        {timeZone}
        errorText={(code, details) => pageErrorText(code, details)}
      />
    {/if}

    <label class="grid gap-1">
      <span class="text-sm font-medium">{m.pages_title()}</span>
      <Input
        name="title"
        {dir}
        lang={translation.locale}
        required
        maxlength={200}
        class="h-11 text-lg"
        bind:value={title}
        aria-invalid={invalid('title')}
      />
    </label>

    <div class="grid gap-2">
      <h2 class="text-lg font-semibold">{m.blocks_title()}</h2>
      <BlockEditor
        bind:blocks
        bind:media
        bind:posts
        bind:items
        {catalog}
        {businessTypes}
        {primary}
        {postCategories}
        {network}
        {offered}
        {templates}
        {hiddenFeatures}
        {dir}
        lang={translation.locale}
        {invalid}
        onchange={markDirty}
      />
    </div>

    <div class="flex flex-wrap gap-2 border-t pt-4">
      {#if can.publish && !isHome}
        <Button
          type="submit"
          size="sm"
          variant="outline"
          formaction={act('home')}
          formnovalidate
          disabled={submitting}
        >
          {m.pages_make_home()}
        </Button>
      {/if}
      {#if can.delete && canDeleteTranslation}
        <Button
          type="submit"
          size="sm"
          variant="outline"
          formaction={act('deleteTranslation')}
          formnovalidate
          data-confirm={m.pages_delete_translation_confirm({ locale: translation.locale })}
          disabled={submitting}
        >
          {m.pages_delete_translation({ locale: translation.locale })}
        </Button>
      {/if}
      {#if can.delete}
        <Button
          type="submit"
          size="sm"
          variant="destructive"
          formaction={act('deletePage')}
          formnovalidate
          data-confirm={m.pages_delete_confirm()}
          disabled={submitting}
        >
          {m.pages_delete()}
        </Button>
      {/if}
    </div>
  </div>

  <aside class="lg:sticky lg:top-6 lg:max-h-[calc(100svh-3rem)] lg:self-start lg:overflow-y-auto">
    <div class="bg-card rounded-lg border p-4">
      <h2 class="mb-4 text-base font-semibold">{m.seo_panel()}</h2>
      <SeoPanel
        bind:seo
        bind:slug
        {title}
        locale={translation.locale}
        {dir}
        {path}
        {frontendBaseUrl}
        {schema}
        slugNote={isHome ? m.pages_slug_home_hint({ path }) : ''}
        bind:media
        {reserved}
        {invalid}
        onchange={markDirty}
      />
    </div>
  </aside>
</form>
