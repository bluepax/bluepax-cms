<script lang="ts">
  import CatalogItemView from '#lib/components/catalog/CatalogItemView.svelte';
  import LocalTime from '#lib/components/LocalTime.svelte';
  import PageView from '#lib/components/PageView.svelte';
  import PostView from '#lib/components/PostView.svelte';
  import Seo from '#lib/components/Seo.svelte';
  import { messages } from '#lib/i18n.ts';

  let { data } = $props();
  const preview = $derived(data.preview);
  const site = $derived(data.site);
  const t = $derived(messages(site.locale));
  const content = $derived(
    preview.type === 'page' ? preview.page : preview.type === 'post' ? preview.post : preview.item,
  );
</script>

<!-- seo.robots is always `noindex, nofollow` in a preview. -->
<Seo seo={content.seo} />

<p class="preview-banner" role="status">
  <!-- workingCopy: the preview shows changes that are not published yet. -->
  <strong>{t.preview}</strong> · {t.status[preview.status]}{preview.workingCopy
    ? ` + ${t.previewChanges}`
    : ''} · {t.previewExpires}
  <LocalTime iso={preview.expiresAt} locale={site.locale} time />
</p>

{#if preview.type === 'page'}
  <PageView page={preview.page} {site} />
{:else if preview.type === 'post'}
  <PostView post={preview.post} />
{:else}
  <CatalogItemView item={preview.item} {site} />
{/if}
