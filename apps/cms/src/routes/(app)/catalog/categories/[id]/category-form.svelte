<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { enhance } from '$app/forms';
  import type { PickedMedia } from '#lib/components/media-dialog.svelte';
  import MediaPicker from '#lib/components/media-picker.svelte';
  import { routePath, type RouteTemplates } from '@bluepax/presets/routes';
  import SeoPanel, { type SchemaBase, type SeoState } from '#lib/components/seo-panel.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedIn } from '#lib/pages.ts';
  import { keepValues, textareaClass } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { categoryErrorText, type CategoryFormResult } from '../text.ts';

  // The form of one language of a category together with the fields shared by all languages
  // (cover, order, filter switch); saving a language without a version adds it.
  let {
    category,
    version,
    locale,
    dir,
    translation,
    otherSlug,
    others,
    media: initialMedia,
    frontendBaseUrl,
    routes,
    form,
  }: {
    category: {
      type: { key: string };
      cover: string | null;
      sortOrder: number;
      showFilters: boolean;
      translations: unknown[];
    };
    version: string;
    locale: string;
    dir: 'ltr' | 'rtl';
    translation: { name: string; slug: string; description: string; seo: SeoState } | null;
    /** Slug a new language starts from. */
    otherSlug: string;
    /** The other languages' versions: what "Translate with AI" translates from. */
    others: { locale: string; name: string; description: string; seo: SeoState }[];
    media: Record<string, PickedMedia>;
    frontendBaseUrl: string;
    routes: RouteTemplates;
    form: unknown;
  } = $props();

  const emptySeo: SeoState = {
    metaTitle: '',
    metaDescription: '',
    canonical: '',
    robots: { index: true, follow: true },
    ogTitle: '',
    ogDescription: '',
    ogImage: null,
    keywords: [],
    summary: '',
  };
  // Local copies: the parent re-creates this component after every save.
  // svelte-ignore state_referenced_locally
  let name = $state(translation?.name ?? '');
  // svelte-ignore state_referenced_locally
  let slug = $state(translation?.slug ?? otherSlug);
  // svelte-ignore state_referenced_locally
  let seo = $state(structuredClone(translation?.seo ?? emptySeo));
  // svelte-ignore state_referenced_locally
  let media = $state({ ...initialMedia });
  // svelte-ignore state_referenced_locally
  let showFilters = $state(category.showFilters);

  const result = $derived(form as CategoryFormResult | null);
  const invalid = $derived(failedIn(form));

  // "Translate with AI" fills the empty inputs from the saved texts of the language chosen.
  let aiFrom = $state('');
  const aiSource = $derived(others.find((t) => t.locale === aiFrom) ?? null);
  const act = (action: string) => `?/${action}&locale=${encodeURIComponent(locale)}`;
  const schema = (shown: SchemaBase) => ({ '@type': 'CollectionPage', ...shown });
  /** {@attach enhance()} ignores a cancelled `onsubmit`, so the button itself asks. */
  const ask = (message: string) => (event: MouseEvent) => {
    confirmSubmit(event, message);
  };
</script>

<form
  method="POST"
  action={act('save')}
  {@attach enhance(keepValues)}
  class="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,1fr)_22rem]"
>
  <input type="hidden" name="locale" value={locale} />
  <input type="hidden" name="version" value={version} />
  <div class="grid grid-cols-1 content-start gap-4">
    {#if !translation}
      <p class="text-muted-foreground text-sm">{m.posts_term_add_language({ locale })}</p>
    {/if}
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.posts_name()}</span>
      <Input
        name="name"
        data-ai-fill="name"
        data-ai-source={aiSource?.name}
        {dir}
        lang={locale}
        required
        maxlength={200}
        bind:value={name}
        aria-invalid={invalid('name')}
      />
    </label>
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.posts_description()}</span>
      <textarea
        name="description"
        data-ai-fill="description"
        data-ai-source={aiSource?.description}
        class={textareaClass}
        {dir}
        lang={locale}
        maxlength={2000}
        value={translation?.description ?? ''}
        aria-invalid={invalid('description')}></textarea>
    </label>
    <AiFill kind="catalog_category" sources={others.map((t) => t.locale)} bind:from={aiFrom} />

    <section class="bg-card grid gap-4 rounded-lg border p-4" aria-labelledby="category-shared">
      <div>
        <h3 id="category-shared" class="text-base font-semibold">{m.posts_shared()}</h3>
        <p class="text-muted-foreground text-xs">{m.catalog_category_type_fixed()}</p>
      </div>
      <MediaPicker
        id="category-cover"
        name="cover"
        label={m.catalog_category_cover()}
        kind="image"
        value={category.cover ? (media[category.cover] ?? null) : null}
        invalid={invalid('cover')}
        error={result?.error === 'media' && invalid('cover')
          ? categoryErrorText(result.error, result.details)
          : null}
        onchange={(item) => {
          if (item) media[item.id] = item;
        }}
      />
      <label class="grid max-w-40 gap-1 text-sm">
        <span class="font-medium">{m.settings_sort_order()}</span>
        <Input
          name="sortOrder"
          type="number"
          step="1"
          value={String(category.sortOrder)}
          aria-invalid={invalid('sortOrder')}
        />
        <span class="text-muted-foreground text-xs">{m.posts_sort_order_hint()}</span>
      </label>
      <label class="flex items-center gap-2 text-sm">
        <input type="checkbox" name="showFilters" bind:checked={showFilters} />
        {m.catalog_category_show_filters()}
      </label>
      <p class="text-muted-foreground -mt-2 text-xs">{m.catalog_category_show_filters_hint()}</p>
    </section>

    <div class="flex flex-wrap gap-2 border-t pt-4">
      <Button type="submit">
        {translation ? m.save() : m.posts_term_add_language_button({ locale })}
      </Button>
      {#if translation && category.translations.length > 1}
        <Button
          type="submit"
          variant="outline"
          formaction={act('deleteTranslation')}
          formnovalidate
          onclick={ask(m.posts_term_delete_translation_confirm({ locale }))}
        >
          {m.pages_delete_translation({ locale })}
        </Button>
      {/if}
      <Button
        type="submit"
        variant="destructive"
        formaction={act('delete')}
        formnovalidate
        onclick={ask(m.catalog_category_delete_confirm())}
      >
        {m.catalog_category_delete()}
      </Button>
    </div>
  </div>
  <aside class="lg:sticky lg:top-6 lg:self-start">
    <div class="bg-card rounded-lg border p-4">
      <h2 class="mb-4 text-base font-semibold">{m.seo_panel()}</h2>
      <SeoPanel
        bind:seo
        aiSource={aiSource?.seo ?? null}
        bind:slug
        title={name}
        {locale}
        {dir}
        path={routePath(routes.catalogCategory, {
          locale,
          type: category.type.key,
          category: slug,
        })}
        {frontendBaseUrl}
        {schema}
        bind:media
        reserved={[]}
        {invalid}
        onchange={() => {}}
      />
    </div>
  </aside>
</form>
