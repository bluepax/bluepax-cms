<script lang="ts">
  import type { CatalogItem, Site } from '@bluepax/cms-client';
  import { messages } from '#lib/i18n.ts';
  import { inquiryPath } from '#lib/inquiry.ts';
  import MediaImage from '../MediaImage.svelte';
  import CatalogItemCard from './CatalogItemCard.svelte';
  import { specText } from './specs.ts';

  // A catalog item: everything `GET /catalog/{type}/items/{slug}` gives in one answer.
  let { item, site }: { item: CatalogItem; site: Site } = $props();
  const t = $derived(messages(site.locale));
  /** A download without a title in this language shows its file name. */
  const fileName = (url: string) => decodeURIComponent(url.split('/').pop() ?? url);
</script>

<article class="container narrow catalog-item">
  <header>
    <p class="eyebrow">
      {#if item.type.path}<a href={item.type.path}>{item.type.name}</a> /{/if}
      <a href={item.category.path}>{item.category.name}</a>
    </p>
    <h1>{item.name}</h1>
    {#if item.model || item.brand}
      <p class="meta">
        {#if item.brand}<span>{t.brand}: {item.brand.name}</span>{/if}
        {#if item.model}<span>{t.model}: {item.model}</span>{/if}
      </p>
    {/if}
    {#if item.summary}<p class="lead">{item.summary}</p>{/if}
    {#if site.inquiryForm}
      <p>
        <a
          class="button primary"
          href={inquiryPath(site, { item: `${item.type.key}/${item.slug}` })}
        >
          {t.inquireItem}
        </a>
      </p>
    {/if}
  </header>

  {#if item.gallery.length > 0}
    <div class="gallery">
      {#each item.gallery as media, i (media.id)}
        <MediaImage
          {media}
          locale={item.locale}
          sizes="(min-width: 800px) 760px, 100vw"
          eager={i === 0}
        />
      {/each}
    </div>
  {/if}

  {#if item.specs.length > 0}
    <section>
      <h2>{t.specifications}</h2>
      <dl class="specs">
        {#each item.specs as spec (spec.key)}
          <div>
            <dt>{spec.name}</dt>
            <dd>{specText(spec)}</dd>
          </div>
        {/each}
      </dl>
    </section>
  {/if}

  {#if item.applications.length > 0}
    <section>
      <h2>{t.applications}</h2>
      <ul>
        {#each item.applications as application, i (i)}<li>{application}</li>{/each}
      </ul>
    </section>
  {/if}

  {#if item.descriptionHtml}
    <!-- Safe HTML written by the CMS from the rich text JSON (descriptionHtml). -->
    <div class="prose">
      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
      {@html item.descriptionHtml}
    </div>
  {/if}

  {#if item.downloads.length > 0}
    <section>
      <h2>{t.downloads}</h2>
      <ul>
        {#each item.downloads as download (download.file.id)}
          <li>
            <a href={download.file.url} download>{download.title || fileName(download.file.url)}</a>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</article>

{#if item.related.length > 0}
  <section class="container">
    <h2>{t.relatedItems}</h2>
    <div class="grid">
      {#each item.related as related (related.id)}
        <CatalogItemCard item={related} />
      {/each}
    </div>
  </section>
{/if}
