<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import ResultDetails from '#lib/components/result-details.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { arrivalToast, resultToast } from '#lib/toasts.svelte.ts';
  import { formatDate, inPlace, selectClass } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { csvRowText, seoErrorText, sourceLabel } from '../seo-text.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  type Result = {
    failed?: string;
    saved?: string;
    error?: string;
    details?: { file?: string; rows?: { line: number; code: string }[] };
    imported?: { rows: number; created: number; updated: number; followed: number };
  } | null;
  const result = $derived(form as Result);
  const lastPage = $derived(Math.max(1, Math.ceil(data.list.total / data.list.pageSize)));
  const pageHref = (n: number) =>
    `/seo/redirects?${new URLSearchParams({ ...Object.fromEntries(page.url.searchParams), page: String(n) })}`;
  const megabytes = $derived(Math.round(data.maxBytes / 1024 / 1024));

  // On the button: `enhance` submits whatever a submit listener does.
  function confirmDelete(from: string) {
    return (event: MouseEvent) => {
      confirmSubmit(event, m.seo_redirect_delete_confirm({ from }));
    };
  }

  /** The lines a refused import stumbled over. */
  const badRows = $derived(result?.failed ? (result.details?.rows ?? []) : []);

  resultToast(
    () => form,
    () => {
      if (result?.failed) {
        return {
          error: true,
          text: seoErrorText(result.error, result.details),
          details: badRows.length > 0,
        };
      }
      if (result?.imported) return { error: false, text: m.seo_import_done(result.imported) };
      return result?.saved === 'delete' ? { error: false, text: m.seo_redirect_deleted() } : null;
    },
  );
  arrivalToast(() => {
    if (page.url.searchParams.has('saved')) return { error: false, text: m.seo_redirect_saved() };
    return page.url.searchParams.has('deleted')
      ? { error: false, text: m.seo_redirect_deleted() }
      : null;
  });
</script>

<svelte:head>
  <title>{m.seo_redirects()} · {m.app_name()}</title>
</svelte:head>

{#if badRows.length > 0}
  <ResultDetails title={seoErrorText(result?.error, result?.details)} class="mb-4 max-w-4xl">
    <ul class="grid gap-0.5 text-sm">
      {#each badRows as row, i (i)}
        <li>{m.seo_csv_line({ line: row.line })}{csvRowText(row.code)}</li>
      {/each}
    </ul>
  </ResultDetails>
{/if}

<div class="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
  <div class="grid min-w-0 grid-cols-1 content-start gap-4">
    <p class="text-muted-foreground text-sm">{m.seo_redirects_intro()}</p>
    <div class="flex flex-wrap items-end gap-2">
      <form method="GET" class="flex flex-wrap items-end gap-2" role="search">
        <label class="grid gap-1 text-sm">
          <span class="font-medium">{m.seo_search()}</span>
          <Input type="search" name="q" value={data.q} class="w-56" />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">{m.seo_redirect_status()}</span>
          <select name="status" class="{selectClass} w-28" value={data.status ?? ''}>
            <option value="">{m.seo_all()}</option>
            <option value="301">301</option>
            <option value="410">410</option>
          </select>
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">{m.seo_redirect_source()}</span>
          <select name="source" class="{selectClass} w-32" value={data.source ?? ''}>
            <option value="">{m.seo_all()}</option>
            <option value="auto">{sourceLabel('auto')}</option>
            <option value="manual">{sourceLabel('manual')}</option>
            <option value="import">{sourceLabel('import')}</option>
          </select>
        </label>
        <Button type="submit" variant="outline">{m.pages_filter()}</Button>
      </form>
      <div class="ms-auto flex gap-2">
        <Button href="/seo/redirects/export" variant="outline" data-sveltekit-reload>
          {m.seo_export()}
        </Button>
        <Button href="/seo/redirects/new">{m.seo_redirect_new()}</Button>
      </div>
    </div>

    {#if data.list.items.length === 0}
      <p class="text-muted-foreground text-sm">{m.seo_redirects_none()}</p>
    {:else}
      <div class="rounded-md border">
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.Head>{m.seo_redirect_from()}</Table.Head>
              <Table.Head>{m.seo_redirect_to()}</Table.Head>
              <Table.Head>{m.seo_redirect_source()}</Table.Head>
              <Table.Head>{m.pages_updated()}</Table.Head>
              <Table.Head><span class="sr-only">{m.seo_delete()}</span></Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each data.list.items as item (item.id)}
              <Table.Row>
                <Table.Cell class="max-w-64">
                  <a
                    href="/seo/redirects/{item.id}"
                    class="block truncate font-mono text-xs hover:underline"
                    title={item.from}
                  >
                    {item.from}
                  </a>
                </Table.Cell>
                <Table.Cell class="max-w-72">
                  {#if item.status === 410}
                    <Badge variant="outline">410 {m.seo_gone()}</Badge>
                  {:else}
                    <span class="flex items-center gap-2">
                      <Badge variant="secondary">301</Badge>
                      <span class="truncate font-mono text-xs" title={item.to}>{item.to}</span>
                    </span>
                  {/if}
                </Table.Cell>
                <Table.Cell class="text-sm">{sourceLabel(item.source)}</Table.Cell>
                <Table.Cell class="text-muted-foreground text-xs">
                  {formatDate(item.updatedAt)}{item.updatedBy ? ` · ${item.updatedBy}` : ''}
                </Table.Cell>
                <Table.Cell class="text-end">
                  <form method="POST" action="?/delete" {@attach enhance(inPlace)}>
                    <input type="hidden" name="id" value={item.id} />
                    <Button
                      type="submit"
                      variant="ghost"
                      size="sm"
                      onclick={confirmDelete(item.from)}
                    >
                      {m.seo_delete()}
                    </Button>
                  </form>
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
      <nav class="flex items-center gap-2 text-sm" aria-label={m.pages_pagination()}>
        <span class="text-muted-foreground">
          {m.seo_redirects_total({ count: data.list.total })}
        </span>
        {#if lastPage > 1}
          {#if data.list.page > 1}
            <a href={pageHref(data.list.page - 1)} class="link">{m.pages_previous()}</a>
          {/if}
          <span>{data.list.page} / {lastPage}</span>
          {#if data.list.page < lastPage}
            <a href={pageHref(data.list.page + 1)} class="link">{m.pages_next()}</a>
          {/if}
        {/if}
      </nav>
    {/if}
  </div>

  <form
    method="POST"
    action="?/import"
    enctype="multipart/form-data"
    {@attach enhance(inPlace)}
    class="content-start"
  >
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.seo_import()}</Card.Title>
        <Card.Description>{m.seo_import_hint({ megabytes })}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <pre class="bg-muted rounded p-2 font-mono text-xs">from,to,status
/old-page,/en/new-page,301
/retired,,410</pre>
        <Input
          type="file"
          name="file"
          accept=".csv,text/csv"
          required
          aria-label={m.seo_import_file()}
        />
        <div><Button type="submit">{m.seo_import_start()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
</div>
