<script lang="ts">
  import { SEARCH_MAX_LENGTH, type Site } from '@bluepax/cms-client';
  import { messages } from '#lib/i18n.ts';

  // A plain GET form to /search in the shown language: works without JavaScript (the CSP allows
  // forms to this site only). `maxlength` stops queries the CMS would refuse as too long.
  let { site, q = '' }: { site: Site; q?: string } = $props();

  const t = $derived(messages(site.locale));
  const id = $props.id();
</script>

<form class="search-form" action="/search" method="get" role="search">
  <input type="hidden" name="locale" value={site.locale} />
  <label class="visually-hidden" for={id}>{t.searchLabel}</label>
  <input {id} type="search" name="q" value={q} maxlength={SEARCH_MAX_LENGTH} required />
  <button type="submit">{t.search}</button>
</form>
