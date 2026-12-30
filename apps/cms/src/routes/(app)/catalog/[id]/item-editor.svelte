<script lang="ts">
  import { routePath, type RouteTemplates } from '@bluepax/presets/routes';
  import { onMount } from 'svelte';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { catalogErrorText } from '#lib/catalog.ts';
  import BusinessTypeSelect from '#lib/components/business-type-select.svelte';
  import ItemPicker, { type PickedItem } from '#lib/components/item-picker.svelte';
  import type { PickedMedia } from '#lib/components/media-dialog.svelte';
  import RichTextEditor, { type FlagText } from '#lib/components/rich-text-editor.svelte';
  import ScheduleControl from '#lib/components/schedule-control.svelte';
  import ScheduleNotice from '#lib/components/schedule-notice.svelte';
  import PreviewLink from '#lib/components/preview-link.svelte';
  import SeoPanel, { type SchemaBase, type SeoState } from '#lib/components/seo-panel.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn, statusClass, statusText, type Status } from '#lib/pages.ts';
  import { labelIn } from '#lib/posts.ts';
  import { scheduleBadge, scheduleClass, type ScheduleDetails } from '#lib/schedules.ts';
  import { formatDate, selectClass, textareaClass } from '#lib/ui.ts';
  import { guardUnsaved } from '#lib/confirm.svelte.ts';
  import { typeName } from '../categories/text.ts';
  import MediaList from './media-list.svelte';
  import AiFill from '#lib/components/ai-fill.svelte';
  import SpecInputs, { type SpecField, type SpecValue } from './spec-inputs.svelte';

  // The editor of one catalog item language: name, description, applications, the fields shared
  // by all languages (category, model, brand, gallery, specs, downloads, related items, order)
  // and the SEO panel, in one form. The status buttons save the form too, so nothing typed is
  // lost. A published language keeps its live version: saving stores the edits in its working
  // copy, and shared fields edited while any language is live go into theirs; both go live when
  // a language is published (docs/adr/0020, 0037). The shared fields are only sent after they
  // were changed, so saving one language never overwrites another editor's shared changes.
  interface Translation {
    locale: string;
    name: string;
    slug: string;
    description: unknown;
    applications: string[];
    status: Status;
    publishedAt: Date | null;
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
    categoryId: string;
    model: string;
    brandId: string | null;
    gallery: string[];
    downloads: { mediaId: string; title: Record<string, string> }[];
    relatedIds: string[];
    sortOrder: number;
    defaultBusinessType: string | null;
    specs: Record<string, SpecValue>;
    updatedAt: Date;
    sharedCopy: { status: 'draft' | 'in_review'; updatedAt: Date } | null;
  }
  interface CategoryOption {
    id: string;
    catalogTypeId: string;
    typeKey: string;
    typeEnabled: boolean;
    names: Record<string, string>;
    slugs: Record<string, string>;
  }
  interface TypeOption {
    id: string;
    key: string;
    name: Record<string, string>;
    enabled: boolean;
  }

  const MAX_GALLERY = 30;
  const MAX_DOWNLOADS = 20;
  const MAX_RELATED = 12;

  let {
    item,
    translation,
    media: initialMedia,
    related: initialRelated,
    dir,
    primary,
    types,
    categories,
    specs,
    brands,
    businessTypes,
    frontendBaseUrl,
    routes,
    can,
    canDeleteTranslation,
    otherPublished,
    timeZone,
    now,
    form,
    flag,
  }: {
    /** Marks figures of an AI draft still to check in the rich text. */
    flag?: FlagText | undefined;
    item: Shared;
    translation: Translation;
    media: Record<string, PickedMedia>;
    related: Record<string, PickedItem>;
    dir: 'ltr' | 'rtl';
    primary: string;
    types: TypeOption[];
    categories: CategoryOption[];
    specs: (SpecField & { typeIds: string[]; categoryIds: string[] })[];
    /** Null while the brand dictionary is switched off. */
    brands: { id: string; name: Record<string, string> }[] | null;
    /** Null while the inquiries module is off. */
    businessTypes: { key: string; name: Record<string, string>; enabled: boolean }[] | null;
    frontendBaseUrl: string;
    routes: RouteTemplates;
    can: { publish: boolean; delete: boolean; categories: boolean; manage: boolean };
    canDeleteTranslation: boolean;
    /** Other languages that are live: changes of the shared fields reach them too. */
    otherPublished: string[];
    timeZone: string;
    /** When the page was loaded (ISO 8601). */
    now: string;
    form: unknown;
  } = $props();

  // Local copies: the parent re-creates this component after every save (keyed by updatedAt).
  // svelte-ignore state_referenced_locally
  const locale = translation.locale;
  // svelte-ignore state_referenced_locally
  let name = $state(translation.name);
  // svelte-ignore state_referenced_locally
  let slug = $state(translation.slug);
  // svelte-ignore state_referenced_locally
  let description = $state(structuredClone(translation.description));
  // svelte-ignore state_referenced_locally
  let applications = $state(translation.applications.join('\n'));
  // svelte-ignore state_referenced_locally
  let seo = $state(structuredClone(translation.seo));
  // svelte-ignore state_referenced_locally
  let media = $state({ ...initialMedia });
  // svelte-ignore state_referenced_locally
  let related = $state({ ...initialRelated });
  // svelte-ignore state_referenced_locally
  let categoryId = $state(item.categoryId);
  // svelte-ignore state_referenced_locally
  let model = $state(item.model);
  // svelte-ignore state_referenced_locally
  let brandId = $state(item.brandId ?? '');
  // svelte-ignore state_referenced_locally
  let gallery = $state([...item.gallery]);
  // svelte-ignore state_referenced_locally
  let downloads = $state(item.downloads.map((d) => d.mediaId));
  // svelte-ignore state_referenced_locally
  let downloadTitles = $state<Record<string, Record<string, string>>>(
    Object.fromEntries(item.downloads.map((d) => [d.mediaId, { ...d.title }])),
  );
  // svelte-ignore state_referenced_locally
  let relatedIds = $state([...item.relatedIds]);
  // A number input: the binding gives a number, or null while the field is empty.
  // svelte-ignore state_referenced_locally
  let sortOrder = $state<number | null>(item.sortOrder);
  // svelte-ignore state_referenced_locally
  let defaultBusinessType = $state(item.defaultBusinessType);
  // svelte-ignore state_referenced_locally
  let specValues = $state<Record<string, SpecValue>>(structuredClone(item.specs));
  let dirty = $state(false);
  let sharedDirty = $state(false);
  let submitting = $state(false);

  const invalid = $derived(failedIn(form));
  const status = $derived(translation.status);
  // Unpublished changes this editor shows: the language's working copy and the shared one,
  // in review only when both are (status.ts copyState).
  const parts = $derived(
    [translation.workingCopy, item.sharedCopy].filter((p) => p !== null).map((p) => p.status),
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
    const pending = item.sharedCopy !== null || sharedDirty || asked.length > 0;
    return pending ? [...new Set([...otherPublished, ...asked])] : [];
  });
  // The confirmation is only sent once someone saw the question: in the browser's dialog, or
  // in the message after the server refused a publication without it (without JavaScript).
  let hydrated = $state(false);
  onMount(() => (hydrated = true));
  const markDirty = () => (dirty = true);
  // "Translate with AI" of the text spec values and download titles (chapter 14, "名称的翻译"):
  // from a language that has some, into the empty ones of the language being edited.
  let aiFrom = $state('');
  const aiSources = $derived.by(() => {
    const texts = Object.values(specValues).flatMap((value) =>
      'text' in value ? Object.keys(value.text) : [],
    );
    const titles = Object.values(downloadTitles).flatMap((byLanguage) =>
      Object.entries(byLanguage)
        .filter(([, title]) => title.trim() !== '')
        .map(([code]) => code),
    );
    return [...texts, ...titles]
      .filter((code, i, all) => code !== locale && all.indexOf(code) === i)
      .sort((a, b) => Number(b === primary) - Number(a === primary));
  });

  const markShared = () => {
    dirty = true;
    sharedDirty = true;
  };
  /** Action URL that keeps the language in the address after the form is handled. */
  const act = (action: string) => `?/${action}&locale=${encodeURIComponent(locale)}`;
  const resolve = (id: string) => media[id]?.thumbUrl ?? null;

  const category = $derived(categories.find((c) => c.id === categoryId));
  /** New categories to move to: those of catalog types that are switched on, and its own. */
  const groups = $derived(
    types
      .map((type) => ({
        type,
        categories: categories.filter(
          (c) => c.catalogTypeId === type.id && (c.typeEnabled || c.id === item.categoryId),
        ),
      }))
      .filter((group) => group.categories.length > 0),
  );
  /** Where a copy may go: any category of a catalog type that is switched on. */
  const copyGroups = $derived(
    types
      .filter((type) => type.enabled)
      .map((type) => ({ type, categories: categories.filter((c) => c.catalogTypeId === type.id) }))
      .filter((group) => group.categories.length > 0),
  );
  const applying = $derived(
    category
      ? specs.filter(
          (spec) =>
            spec.typeIds.includes(category.catalogTypeId) || spec.categoryIds.includes(category.id),
        )
      : [],
  );
  const shared = $derived({
    categoryId,
    model,
    brandId: brandId || null,
    gallery,
    downloads: downloads.map((mediaId) => ({ mediaId, title: downloadTitles[mediaId] ?? {} })),
    relatedIds,
    sortOrder: sortOrder ?? 0,
    defaultBusinessType,
    specs: specValues,
  });

  // The item's address by the route template (docs/adr/0039). It has none while its category
  // has no version in this language: the template's placeholder stands in for the slug.
  const path = $derived(
    routePath(routes.catalogItem, {
      locale,
      type: category?.typeKey ?? '{type}',
      category: category?.slugs[locale] ?? '{category}',
      slug,
    }),
  );
  const schema = (shown: SchemaBase) => ({ '@type': 'Thing', ...shown, name });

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
  <input type="hidden" name="sharedVersion" value={new Date(item.updatedAt).toISOString()} />
  <input type="hidden" name="description" value={JSON.stringify(description)} />
  {#if sharedDirty}
    <input type="hidden" name="shared" value={JSON.stringify(shared)} />
  {/if}
  {#if sharedReach.length > 0 && (hydrated || asked.length > 0)}
    <input type="hidden" name="confirmShared" value={sharedReach.join(',')} />
  {/if}

  <div class="action-bar flex flex-wrap items-center justify-between gap-x-4 gap-y-2 lg:col-span-2">
    <div class="flex flex-wrap items-center gap-3 text-sm">
      <span class={statusClass(status)}>
        {statusText(status)}
      </span>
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
      <PreviewLink type="catalogItem" id={item.id} {locale} />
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
            ? m.catalog_item_shared_confirm({ locales: sharedReach.join(m.list_separator()) })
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
            ? m.catalog_item_schedule_shared_confirm({
                locales: sharedReach.join(m.list_separator()),
              })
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
          data-confirm={item.sharedCopy
            ? m.catalog_item_discard_confirm()
            : m.pages_discard_confirm()}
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
      <p class="text-muted-foreground -mt-4 text-xs">{m.catalog_item_live_hint()}</p>
    {/if}
    {#if translation.schedule}
      <ScheduleNotice
        schedule={translation.schedule}
        {timeZone}
        errorText={(code, details) => catalogErrorText(code, details)}
      />
    {/if}

    <label class="grid gap-1">
      <span class="text-sm font-medium">{m.catalog_items_name()}</span>
      <Input
        name="name"
        {dir}
        lang={locale}
        required
        maxlength={200}
        class="h-11 text-lg"
        bind:value={name}
        aria-invalid={invalid('name')}
      />
    </label>

    <RichTextEditor
      id="item-description"
      label={m.catalog_item_description()}
      {dir}
      lang={locale}
      {resolve}
      value={$state.snapshot(description) as never}
      invalid={invalid('description')}
      bind:items={related}
      cards
      {flag}
      flagTitle={m.ai_check_translation_mark()}
      onchange={(doc) => {
        description = doc;
        markDirty();
      }}
      onmedia={(picked) => (media[picked.id] = picked)}
    />

    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.catalog_item_applications()}</span>
      <textarea
        name="applications"
        class="{textareaClass} min-h-24"
        {dir}
        lang={locale}
        bind:value={applications}
        aria-invalid={invalid('applications')}></textarea>
      <span class="text-muted-foreground text-xs">{m.catalog_item_applications_hint()}</span>
    </label>

    <!-- The inputs below have no names: the shared fields are submitted together as JSON. -->
    <section
      class="bg-card grid gap-5 rounded-lg border p-4"
      aria-labelledby="shared-title"
      data-ai-scope
      oninput={markShared}
      onchange={markShared}
    >
      <div>
        <h2 id="shared-title" class="text-base font-semibold">{m.posts_shared()}</h2>
        <p class="text-muted-foreground text-xs">{m.catalog_item_shared_hint()}</p>
        {#if item.sharedCopy}
          <p class="mt-1 text-xs text-warning-text">{m.posts_shared_pending()}</p>
        {/if}
      </div>

      <div class="grid gap-4 md:grid-cols-2">
        <label class="grid gap-1 text-sm md:col-span-2">
          <span class="font-medium">{m.catalog_items_category()}</span>
          <select
            id="item-category"
            class={selectClass}
            bind:value={categoryId}
            aria-invalid={invalid('categoryId')}
          >
            {#each groups as group (group.type.id)}
              <optgroup
                label="{typeName(group.type, primary)}{group.type.enabled
                  ? ''
                  : ` (${m.catalog_item_type_off()})`}"
              >
                {#each group.categories as option (option.id)}
                  <option value={option.id}>{labelIn(option.names, locale, primary)}</option>
                {/each}
              </optgroup>
            {/each}
          </select>
          {#if category && category.names[locale] === undefined}
            <span class="text-xs text-warning-text" data-category-language>
              {m.catalog_item_category_no_language({ locale })}
            </span>
          {/if}
          <span class="text-muted-foreground text-xs">
            {m.catalog_item_category_hint()}
            {#if can.categories}
              <a href="/catalog/categories" class="link">{m.catalog_nav_categories()}</a>
            {/if}
          </span>
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">{m.catalog_items_model()}</span>
          <Input
            id="item-model"
            maxlength={100}
            class="font-mono"
            bind:value={model}
            aria-invalid={invalid('model')}
          />
          <span class="text-muted-foreground text-xs">{m.catalog_item_model_hint()}</span>
        </label>
        {#if brands}
          <label class="grid gap-1 text-sm">
            <span class="font-medium">{m.catalog_item_brand()}</span>
            <select
              id="item-brand"
              class={selectClass}
              bind:value={brandId}
              aria-invalid={invalid('brandId')}
            >
              <option value="">{m.catalog_item_brand_none()}</option>
              {#each brands as brand (brand.id)}
                <option value={brand.id}>{labelIn(brand.name, locale, primary)}</option>
              {/each}
            </select>
          </label>
        {/if}
        <label class="grid gap-1 text-sm">
          <span class="font-medium">{m.settings_sort_order()}</span>
          <Input
            id="item-sort-order"
            type="number"
            step="1"
            class="w-32"
            bind:value={sortOrder}
            aria-invalid={invalid('sortOrder')}
          />
          <span class="text-muted-foreground text-xs">{m.posts_sort_order_hint()}</span>
        </label>
        {#if businessTypes && (businessTypes.length > 0 || defaultBusinessType)}
          <BusinessTypeSelect
            id="item-business-type"
            bind:value={defaultBusinessType}
            types={businessTypes}
            {primary}
            hint={m.catalog_item_business_type_hint()}
            invalid={invalid('defaultBusinessType')}
          />
        {/if}
      </div>

      <AiFill
        kind="catalog_item"
        sources={aiSources}
        bind:from={aiFrom}
        hint={m.ai_fill_hint_item()}
      />

      <div class="grid gap-2">
        <h3 class="text-sm font-medium">{m.catalog_item_specs()}</h3>
        {#if applying.length === 0}
          <p class="text-muted-foreground text-sm">{m.catalog_item_specs_none()}</p>
        {:else}
          <SpecInputs
            specs={applying}
            values={specValues}
            {locale}
            {primary}
            {dir}
            {aiFrom}
            {invalid}
            onchange={(values) => {
              specValues = values;
              markShared();
            }}
          />
        {/if}
        {#if can.manage}
          <p class="text-muted-foreground text-xs">
            <a href="/catalog/specs" class="link">{m.catalog_item_specs_manage()}</a>
          </p>
        {/if}
      </div>

      <MediaList
        id="item-gallery"
        label={m.catalog_item_gallery()}
        hint={m.catalog_item_gallery_hint({ max: MAX_GALLERY })}
        addLabel={m.catalog_item_gallery_add()}
        emptyText={m.catalog_item_gallery_empty()}
        kind="image"
        value={gallery}
        bind:media
        max={MAX_GALLERY}
        invalid={invalid('gallery')}
        onchange={(ids) => {
          gallery = ids;
          markShared();
        }}
      />

      <MediaList
        id="item-downloads"
        label={m.catalog_item_downloads()}
        hint={m.catalog_item_downloads_hint({ max: MAX_DOWNLOADS })}
        addLabel={m.catalog_item_downloads_add()}
        emptyText={m.catalog_item_downloads_empty()}
        value={downloads}
        bind:media
        max={MAX_DOWNLOADS}
        invalid={invalid('downloads')}
        onchange={(ids) => {
          downloads = ids;
          markShared();
        }}
      >
        {#snippet extra(mediaId)}
          <Input
            class="h-8 w-full sm:w-56"
            {dir}
            lang={locale}
            maxlength={200}
            placeholder={m.catalog_item_download_title({ locale })}
            aria-label={m.catalog_item_download_title({ locale })}
            data-ai-fill="download"
            data-ai-source={aiFrom ? (downloadTitles[mediaId]?.[aiFrom] ?? '') : undefined}
            value={downloadTitles[mediaId]?.[locale] ?? ''}
            oninput={(event) => {
              downloadTitles[mediaId] = {
                ...downloadTitles[mediaId],
                [locale]: event.currentTarget.value,
              };
            }}
          />
        {/snippet}
      </MediaList>

      <ItemPicker
        id="item-related"
        label={m.catalog_item_related()}
        hint={m.catalog_item_related_hint({ max: MAX_RELATED })}
        value={relatedIds}
        bind:known={related}
        {locale}
        exceptId={item.id}
        max={MAX_RELATED}
        invalid={invalid('relatedIds')}
        onchange={(ids) => {
          relatedIds = ids;
          markShared();
        }}
      />
    </section>

    <div class="grid gap-4 border-t pt-4">
      {#if copyGroups.length > 0}
        <details>
          <summary class="cursor-pointer text-sm font-medium">{m.catalog_item_copy()}</summary>
          <div class="mt-2 grid max-w-xl gap-2">
            <p class="text-muted-foreground text-xs">{m.catalog_item_copy_hint()}</p>
            <div class="flex flex-wrap items-center gap-2">
              <!-- Where the copy goes is no edit of this item: choosing it must not count as an
                   unsaved change, which would disable the button next to it. -->
              <select
                name="copyCategoryId"
                class="{selectClass} w-64"
                aria-label={m.catalog_item_copy_target()}
                value={item.categoryId}
                oninput={(event) => event.stopPropagation()}
                onchange={(event) => event.stopPropagation()}
              >
                {#each copyGroups as group (group.type.id)}
                  <optgroup label={typeName(group.type, primary)}>
                    {#each group.categories as option (option.id)}
                      <option value={option.id}>{labelIn(option.names, locale, primary)}</option>
                    {/each}
                  </optgroup>
                {/each}
              </select>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                formaction={act('copy')}
                formnovalidate
                disabled={submitting || dirty}
              >
                {m.catalog_item_copy_submit()}
              </Button>
            </div>
          </div>
        </details>
      {/if}
      {#if can.delete}
        <div class="flex flex-wrap gap-2">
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
            formaction={act('deleteItem')}
            formnovalidate
            data-confirm={m.catalog_item_delete_confirm()}
            disabled={submitting}
          >
            {m.catalog_item_delete()}
          </Button>
        </div>
      {/if}
    </div>
  </div>

  <aside class="lg:sticky lg:top-20 lg:max-h-[calc(100svh-6rem)] lg:self-start lg:overflow-y-auto">
    <div class="bg-card rounded-lg border p-4">
      <h2 class="mb-4 text-base font-semibold">{m.seo_panel()}</h2>
      <SeoPanel
        bind:seo
        bind:slug
        title={name}
        {locale}
        {dir}
        {path}
        {frontendBaseUrl}
        {schema}
        bind:media
        reserved={[]}
        {invalid}
        onchange={markDirty}
      />
    </div>
  </aside>
</form>
