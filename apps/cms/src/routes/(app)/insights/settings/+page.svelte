<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import { failedFields, keepValues, selectClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'insights'));

  // Names in the admin's language, sorted the way that language sorts; the code stays visible.
  const countries = $derived.by(() => {
    const locale = getLocale() === 'zh' ? 'zh-CN' : 'en';
    const names = new Intl.DisplayNames(locale, { type: 'region' });
    return data.countries
      .map((code) => ({ code, name: names.of(code) ?? code }))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  });
</script>

<svelte:head>
  <title>{m.insights_tab_settings()} · {m.nav_insights()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} />

<div class="grid max-w-3xl grid-cols-1 gap-6">
  <form method="POST" action="?/save" use:enhance={keepValues}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.insights_default_country()}</Card.Title>
        <Card.Description>{m.insights_default_country_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-3">
        <Label for="defaultCountry" class="sr-only">{m.insights_default_country()}</Label>
        <select
          id="defaultCountry"
          name="defaultCountry"
          class="{selectClass} max-w-sm"
          aria-invalid={bad('defaultCountry')}
        >
          <option value="" selected={data.insights.defaultCountry === ''}>
            {m.insights_country_all()}
          </option>
          {#each countries as country (country.code)}
            <option value={country.code} selected={data.insights.defaultCountry === country.code}>
              {country.name} ({country.code})
            </option>
          {/each}
        </select>
        {#if bad('defaultCountry')}
          <p class="text-destructive text-sm" role="alert">
            {m.insights_default_country_invalid()}
          </p>
        {/if}
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  <Card.Root data-testid="insights-brand-terms">
    <Card.Header>
      <Card.Title>{m.settings_brand_terms()}</Card.Title>
      <Card.Description>
        {m.insights_brand_terms_hint({ max: String(data.brandTermsMax) })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-3 text-sm">
      {#if data.insights.brandTerms.length > 0}
        <ul class="flex flex-wrap gap-2">
          {#each data.insights.brandTerms as term (term)}
            <li class="bg-muted rounded-md px-2 py-0.5">{term}</li>
          {/each}
        </ul>
      {:else}
        <p class="text-muted-foreground">{m.insights_brand_terms_none()}</p>
      {/if}
      {#if data.siteSettings}
        <p>
          <a href={data.siteSettings} class="underline underline-offset-4">
            {m.insights_brand_terms_edit()}
          </a>
        </p>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.insights_sources()}</Card.Title>
      <Card.Description>{m.insights_sources_hint()}</Card.Description>
    </Card.Header>
    <Card.Content>
      <p
        class="text-muted-foreground rounded-md border border-dashed px-3 py-6 text-center text-sm"
        data-pending
      >
        {m.insights_section_pending()}
      </p>
    </Card.Content>
  </Card.Root>
</div>
