<script lang="ts">
  import { page } from '$app/state';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import ScheduleMark from '#lib/components/schedule-mark.svelte';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { statusClass, statusText } from '#lib/pages.ts';
  import { labelIn } from '#lib/posts.ts';
  import { scheduleBadge, scheduleClass } from '#lib/schedules.ts';
  import { arrivalToast } from '#lib/toasts.svelte.ts';
  import { formatDate, selectClass } from '#lib/ui.ts';
  import CatalogNav from './catalog-nav.svelte';
  import { typeName } from './categories/text.ts';
  import type { PageProps } from './$types';

  // The catalog items of every catalog type, by language, with filters.
  let { data }: PageProps = $props();

  const lastPage = $derived(Math.max(Math.ceil(data.list.total / data.list.pageSize), 1));
  const pageHref = (n: number) =>
    `/catalog?${new URLSearchParams({ ...Object.fromEntries(page.url.searchParams), page: String(n) })}`;
  const editHref = (id: string, locale: string) =>
    `/catalog/${id}?locale=${encodeURIComponent(locale)}`;
  const dirOf = (code: string) => data.languages.find((l) => l.code === code)?.dir ?? 'ltr';
  const categoryName = (id: string) => {
    const category = data.categories.find((c) => c.id === id);
    return category ? labelIn(category.names, data.filter.locale, data.primary) : '—';
  };
  const typeLabel = (id: string) => {
    const type = data.types.find((t) => t.id === id);
    return type ? typeName(type, data.primary) : '—';
  };
  /** Items need a category of a catalog type that is switched on. */
  const canCreate = $derived(data.categories.some((c) => c.typeEnabled));

  arrivalToast(() =>
    page.url.searchParams.has('deleted') ? { error: false, text: m.catalog_items_deleted() } : null,
  );
</script>

<svelte:head>
  <title>{m.nav_catalog()} · {m.app_name()}</title>
</svelte:head>

<div class="mb-4 flex flex-wrap items-center justify-between gap-4">
  <h1 class="page-title">{m.nav_catalog()}</h1>
  {#if canCreate}
    <a
      href="/catalog/new?locale={encodeURIComponent(data.filter.locale)}"
      class={buttonVariants({ size: 'sm' })}
    >
      <PlusIcon class="size-4" />
      {m.catalog_items_new()}
    </a>
  {/if}
</div>

<CatalogNav
  current="/catalog"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>

{#if !canCreate}
  <div class="mb-4 grid max-w-3xl gap-2 text-sm">
    <p class="text-muted-foreground">{m.catalog_items_no_categories()}</p>
    {#if data.types.length === 0 && data.catalogNav.manage}
      <p><a href="/catalog/types" class="link">{m.catalog_categories_no_types_link()}</a></p>
    {:else if data.catalogNav.categories}
      <p>
        <a href="/catalog/categories" class="link">{m.catalog_items_no_categories_link()}</a>
      </p>
    {/if}
  </div>
{/if}

{#if canCreate || data.list.total > 0 || data.filter.status || data.filter.query}
  <form method="GET" class="mb-4 flex flex-wrap items-end gap-3" role="search">
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.pages_language()}</span>
      <select name="locale" class="{selectClass} w-36" value={data.filter.locale}>
        {#each data.languages as language (language.code)}
          <option value={language.code}>
            {language.code}{language.code === data.primary ? ` (${m.pages_primary()})` : ''}
          </option>
        {/each}
      </select>
    </label>
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.pages_status()}</span>
      <select name="status" class="{selectClass} w-36" value={data.filter.status}>
        <option value="">{m.pages_status_all()}</option>
        {#each data.statuses as status (status)}
          <option value={status}>{statusText(status)}</option>
        {/each}
      </select>
    </label>
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.catalog_categories_type()}</span>
      <select name="type" class="{selectClass} w-40" value={data.filter.type}>
        <option value="">{m.catalog_categories_type_all()}</option>
        {#each data.types as type (type.id)}
          <option value={type.id}>{typeName(type, data.primary)}</option>
        {/each}
      </select>
    </label>
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.catalog_items_category()}</span>
      <select name="category" class="{selectClass} w-44" value={data.filter.category}>
        <option value="">{m.catalog_items_category_all()}</option>
        {#each data.categories as category (category.id)}
          <option value={category.id}>
            {labelIn(category.names, data.filter.locale, data.primary)}
          </option>
        {/each}
      </select>
    </label>
    <label class="grid gap-1 text-sm">
      <span class="font-medium">{m.catalog_items_search()}</span>
      <Input type="search" name="q" value={data.filter.query} class="w-56" />
    </label>
    <Button type="submit" variant="outline">{m.pages_filter()}</Button>
  </form>

  {#if data.list.items.length === 0}
    <p class="text-muted-foreground text-sm">
      {data.filter.status === 'missing' ? m.catalog_items_none_missing() : m.catalog_items_none()}
    </p>
  {:else}
    <div class="rounded-md border">
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>{m.catalog_items_name()}</Table.Head>
            <Table.Head class="whitespace-nowrap">{m.catalog_items_model()}</Table.Head>
            <Table.Head>{m.pages_status()}</Table.Head>
            <Table.Head class="whitespace-nowrap">{m.catalog_items_category()}</Table.Head>
            <Table.Head class="whitespace-nowrap">{m.pages_languages()}</Table.Head>
            <Table.Head class="whitespace-nowrap">{m.posts_published_column()}</Table.Head>
            <Table.Head class="whitespace-nowrap">{m.pages_updated()}</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each data.list.items as item (item.id)}
            <Table.Row>
              <Table.Cell class="max-w-80">
                <a
                  href={editHref(item.id, data.filter.locale)}
                  class="block truncate font-medium hover:underline"
                  dir={item.locale ? dirOf(item.locale) : 'auto'}
                >
                  {item.name || '—'}
                </a>
                <span class="text-muted-foreground font-mono text-xs">{item.slug ?? ''}</span>
              </Table.Cell>
              <Table.Cell class="font-mono text-xs">{item.model || '—'}</Table.Cell>
              <Table.Cell>
                <div class="grid justify-items-start gap-0.5">
                  <span class={statusClass(item.status)}>
                    {item.status ? statusText(item.status) : m.pages_status_missing()}
                  </span>
                  {#if item.copy}
                    <span class="status tone-warning">
                      {item.copy === 'in_review' ? m.pages_copy_in_review() : m.pages_copy_draft()}
                    </span>
                  {/if}
                  {#if item.schedule}
                    <span class={scheduleClass(item.schedule)}>
                      {scheduleBadge(item.schedule, data.timeZone)}
                    </span>
                  {/if}
                  {#if item.ai === 'draft'}
                    <span class="status tone-warning">{m.posts_source_ai()}</span>
                  {/if}
                  {#if item.stale}
                    <span class="status tone-warning">{m.ai_translate_stale_badge()}</span>
                  {/if}
                </div>
              </Table.Cell>
              <Table.Cell class="max-w-48 truncate text-xs">
                {categoryName(item.categoryId)}
                <span class="text-muted-foreground">· {typeLabel(item.catalogTypeId)}</span>
              </Table.Cell>
              <Table.Cell>
                <div class="flex gap-3">
                  {#each data.languages as language (language.code)}
                    {const version = $derived(
                      item.languages.find((l) => l.locale === language.code),
                    )}
                    <a
                      href={editHref(item.id, language.code)}
                      class="font-mono {statusClass(version?.status ?? null)}"
                      title="{language.code}: {version
                        ? statusText(version.status)
                        : m.pages_status_missing()}"
                    >
                      {language.code}
                      {#if version?.schedule}
                        <ScheduleMark schedule={version.schedule} timeZone={data.timeZone} />
                      {/if}
                    </a>
                  {/each}
                </div>
              </Table.Cell>
              <Table.Cell class="text-muted-foreground text-xs">
                {item.publishedAt ? formatDate(item.publishedAt) : '—'}
              </Table.Cell>
              <Table.Cell class="text-muted-foreground text-xs">
                {formatDate(item.updatedAt)}
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    </div>
    {#if lastPage > 1}
      <nav class="mt-4 flex items-center gap-2 text-sm" aria-label={m.pages_pagination()}>
        {#if data.list.page > 1}
          <a href={pageHref(data.list.page - 1)} class="link">{m.pages_previous()}</a>
        {/if}
        <span>{data.list.page} / {lastPage}</span>
        {#if data.list.page < lastPage}
          <a href={pageHref(data.list.page + 1)} class="link">{m.pages_next()}</a>
        {/if}
      </nav>
    {/if}
  {/if}
{/if}
