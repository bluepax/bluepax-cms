<script lang="ts">
  import { routePath } from '@bluepax/cms-client';
  import InquiryForm from '#lib/components/InquiryForm.svelte';
  import { messages } from '#lib/i18n.ts';

  let { data, form } = $props();
  const site = $derived(data.site);
  const t = $derived(messages(site.locale));
  const title = $derived(data.sent ? t.inquirySent : t.inquiry);
</script>

<svelte:head>
  <title>{title} · {site.name}</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="container narrow">
  <header class="page-header"><h1>{title}</h1></header>
  {#if data.sent}
    <!-- `data-track-inquiry`: the "inquiry_submit" conversion event (static/tracking.js). -->
    <p role="status" data-track-inquiry={data.sent}>{t.inquirySentText}</p>
    <p><a href={routePath(site.frontend.routes.home, { locale: site.locale })}>{t.backHome}</a></p>
  {:else}
    {#if form}
      <p class="notice" role="alert">{t.inquiryProblems[form.problem]}</p>
    {/if}
    <InquiryForm
      {site}
      businessType={data.item?.businessType}
      item={form ? form.item : data.item}
      office={form ? form.office : data.office}
      submissionId={form?.submissionId || undefined}
      source={form?.source ?? data.source}
      values={form?.values}
      errors={form?.errors}
    />
  {/if}
</div>
