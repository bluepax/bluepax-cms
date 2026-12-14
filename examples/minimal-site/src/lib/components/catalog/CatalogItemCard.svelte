<script lang="ts">
  import type { CatalogItemSummary } from '@bluepax/cms-client';
  import MediaImage from '../MediaImage.svelte';
  import { specText } from './specs.ts';

  // A catalog item as a card: the first image, the model, the brand and the specs the CMS
  // marks for cards.
  let { item }: { item: CatalogItemSummary } = $props();
</script>

<article class="card catalog-card">
  {#if item.image}
    <a href={item.path} tabindex="-1" aria-hidden="true">
      <MediaImage media={item.image} locale={item.locale} sizes="(min-width: 960px) 30vw, 100vw" />
    </a>
  {/if}
  <h3><a href={item.path}>{item.name}</a></h3>
  {#if item.model || item.brand}
    <p class="meta">{[item.brand?.name, item.model].filter(Boolean).join(' · ')}</p>
  {/if}
  {#if item.summary}<p>{item.summary}</p>{/if}
  {#if item.specs.length > 0}
    <dl class="specs compact">
      {#each item.specs as spec (spec.key)}
        <div>
          <dt>{spec.name}</dt>
          <dd>{specText(spec)}</dd>
        </div>
      {/each}
    </dl>
  {/if}
</article>
