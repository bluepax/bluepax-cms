<script lang="ts">
  // A version snapshot of a page language, read-only (docs/adr/0020).
  import { pagePath } from '@bluepax/presets/routes';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { blockName } from '#lib/pages.ts';
  import { blockText, fieldNames } from '#lib/revisions.ts';
  import { formatDate } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const revision = $derived(data.revision);
  const content = $derived(revision.content);
  const editor = $derived(`/pages/${data.page.id}?locale=${encodeURIComponent(data.locale)}`);
  const confirmFirst: SubmitFunction = ({ cancel }) => {
    if (!confirm(m.revisions_rollback_confirm())) cancel();
  };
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
    action="/pages/{data.page.id}?/rollback&locale={encodeURIComponent(data.locale)}"
    {@attach enhance(confirmFirst)}
  >
    <input type="hidden" name="locale" value={data.locale} />
    <input type="hidden" name="revisionId" value={revision.id} />
    <input type="hidden" name="version" value={data.version} />
    <Button type="submit" size="sm">{m.revisions_rollback()}</Button>
  </form>
</div>

<div class="grid max-w-3xl gap-6">
  <dl class="bg-card grid gap-3 rounded-lg border p-4 text-sm">
    <div>
      <dt class="text-muted-foreground text-xs">{m.pages_title()}</dt>
      <dd class="text-lg font-medium" dir={data.dir} lang={data.locale}>{content.title}</dd>
    </div>
    <div>
      <dt class="text-muted-foreground text-xs">{m.revision_address()}</dt>
      <dd class="font-mono">
        {pagePath(data.locale, content.slug, data.page.isHome, data.routes)}
        <span class="text-muted-foreground">({content.slug})</span>
      </dd>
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

  <section class="grid gap-3" aria-labelledby="revision-blocks">
    <h2 id="revision-blocks" class="text-lg font-semibold">{m.blocks_title()}</h2>
    {#each content.blocks as block, index (block.id)}
      <article class="bg-card rounded-lg border p-4 text-sm">
        <h3 class="text-muted-foreground mb-1 text-xs font-medium">
          {index + 1}. {blockName(block.type)}
        </h3>
        <div class="grid gap-1" dir={data.dir} lang={data.locale}>
          {#each blockText(block.data) as line, i (i)}
            <p>{line}</p>
          {/each}
        </div>
      </article>
    {:else}
      <p class="text-muted-foreground text-sm">{m.revision_no_blocks()}</p>
    {/each}
  </section>
</div>
