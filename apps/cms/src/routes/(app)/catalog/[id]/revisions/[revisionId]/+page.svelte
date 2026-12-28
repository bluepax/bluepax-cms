<script lang="ts">
  // A version snapshot of a catalog item language with the shared fields at the time,
  // read-only (docs/adr/0020, 0037).
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { fieldNames, richTextLines } from '#lib/revisions.ts';
  import { formatDate } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const revision = $derived(data.revision);
  const content = $derived(revision.content);
  const editor = $derived(`/catalog/${data.item.id}?locale=${encodeURIComponent(data.locale)}`);
  const confirmFirst: SubmitFunction = ({ cancel }) => {
    if (!confirm(m.revisions_rollback_confirm())) cancel();
  };
  const list = (items: string[]) => (items.length > 0 ? items.join(m.list_separator()) : '—');
</script>

<svelte:head>
  <title>{m.revision_title({ time: formatDate(revision.publishedAt) })} · {m.app_name()}</title>
</svelte:head>

<div class="mb-6 grid gap-2">
  <a href={editor} class="text-muted-foreground text-sm hover:underline">← {m.revision_back()}</a>
  <h1 class="text-2xl font-semibold">
    {m.revision_title({ time: formatDate(revision.publishedAt) })}
  </h1>
  <p class="text-muted-foreground text-sm">
    {m.revision_meta({
      time: formatDate(revision.publishedAt),
      name: revision.publishedBy ?? '—',
      locale: data.locale,
    })}
  </p>
  <p class="text-sm" role="status">
    {revision.changed.length > 0
      ? m.revision_changed({ fields: fieldNames(revision.changed) })
      : m.revision_same()}
  </p>
  <form
    method="POST"
    action="/catalog/{data.item.id}?/rollback&locale={encodeURIComponent(data.locale)}"
    {@attach enhance(confirmFirst)}
  >
    <input type="hidden" name="locale" value={data.locale} />
    <input type="hidden" name="revisionId" value={revision.id} />
    <input type="hidden" name="version" value={data.version} />
    <input type="hidden" name="sharedVersion" value={data.sharedVersion} />
    <Button type="submit" size="sm">{m.revisions_rollback()}</Button>
  </form>
</div>

<div class="grid max-w-3xl gap-6">
  <dl class="bg-card grid gap-3 rounded-lg border p-4 text-sm">
    <div>
      <dt class="text-muted-foreground text-xs">{m.catalog_items_name()}</dt>
      <dd class="text-lg font-medium" dir={data.dir} lang={data.locale}>{content.name}</dd>
    </div>
    <div>
      <dt class="text-muted-foreground text-xs">{m.pages_slug()}</dt>
      <dd class="font-mono">{content.slug}</dd>
    </div>
    <div>
      <dt class="text-muted-foreground text-xs">{m.seo_panel()}</dt>
      <dd class="grid gap-1" dir={data.dir} lang={data.locale}>
        {#each [content.seo.metaTitle, content.seo.metaDescription, content.seo.summary].filter(Boolean) as line, i (i)}
          <span>{line}</span>
        {:else}
          <span class="text-muted-foreground">—</span>
        {/each}
      </dd>
    </div>
  </dl>

  <section
    class="bg-card grid gap-2 rounded-lg border p-4 text-sm"
    aria-labelledby="revision-description"
  >
    <h2 id="revision-description" class="text-muted-foreground text-xs font-medium">
      {m.catalog_item_description()}
    </h2>
    <div class="grid gap-2" dir={data.dir} lang={data.locale}>
      {#each richTextLines(content.description) as line, i (i)}
        <p>{line}</p>
      {:else}
        <p class="text-muted-foreground">—</p>
      {/each}
    </div>
    {#if content.applications.length > 0}
      <h3 class="text-muted-foreground mt-2 text-xs font-medium">
        {m.catalog_item_applications()}
      </h3>
      <ul class="list-disc ps-5" dir={data.dir} lang={data.locale}>
        {#each content.applications as line, i (i)}<li>{line}</li>{/each}
      </ul>
    {/if}
  </section>

  <section
    class="bg-card grid gap-3 rounded-lg border p-4 text-sm"
    aria-labelledby="revision-shared"
  >
    <div>
      <h2 id="revision-shared" class="text-base font-semibold">{m.posts_shared()}</h2>
      <p class="text-muted-foreground text-xs">{m.catalog_item_shared_hint()}</p>
    </div>
    <dl class="grid gap-2">
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_items_category()}</dt>
        <dd>{data.shared.category}</dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_items_model()}</dt>
        <dd class="font-mono">{revision.shared.model || '—'}</dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_item_brand()}</dt>
        <dd>{data.shared.brand}</dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_item_specs()}</dt>
        <dd>
          {#each data.shared.specs as spec (spec.name)}
            <div>{spec.name}: {spec.value}</div>
          {:else}
            —
          {/each}
        </dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_item_gallery()}</dt>
        <dd class="flex flex-wrap gap-2">
          {#each data.shared.gallery as image, i (i)}
            {#if image.thumbUrl}
              <img src={image.thumbUrl} alt={image.name} class="mt-1 h-16 rounded border" />
            {:else}
              <span>{image.name}</span>
            {/if}
          {:else}
            —
          {/each}
        </dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_item_downloads()}</dt>
        <dd>
          {list(data.shared.downloads.map((d) => (d.title ? `${d.title} (${d.file})` : d.file)))}
        </dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.catalog_item_related()}</dt>
        <dd>{list(data.shared.related)}</dd>
      </div>
      <div>
        <dt class="text-muted-foreground text-xs">{m.settings_sort_order()}</dt>
        <dd>{revision.shared.sortOrder}</dd>
      </div>
    </dl>
  </section>
</div>
