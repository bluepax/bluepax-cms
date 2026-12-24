<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { getLocale } from '#lib/paraglide/runtime.js';
  import { AI_ASSISTANTS } from '#lib/insights.ts';
  import { failedFields, keepValues, selectClass, textareaClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import Ga4Source from './ga4-source.svelte';
  import GeoMonitoring from './geo-monitoring.svelte';
  import GoogleSource from './google-source.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'insights'));

  // What the Google actions answer with (docs/adr/0058): refusals of the CMS and of Google.
  const errors: Record<string, () => string> = {
    key_too_large: m.insights_google_error_key,
    key_not_json: m.insights_google_error_key,
    key_not_service_account: m.insights_google_error_not_service_account,
    key_bad_private_key: m.insights_google_error_private_key,
    no_key: m.insights_gsc_needs_key,
    key_unreadable: m.insights_google_error_unreadable,
    not_tested: m.insights_gsc_untested,
    unknown_property: m.insights_gsc_error_unknown_property,
    not_configured: m.insights_gsc_error_not_configured,
    sync_pending: m.insights_gsc_error_sync_pending,
    google_auth_failed: m.insights_google_error_auth,
    google_permission_denied: m.insights_google_error_permission,
    google_not_found: m.insights_google_error_not_found,
    google_quota_exceeded: m.insights_google_error_quota,
    google_google_unavailable: m.insights_google_error_unavailable,
    google_invalid_response: m.insights_google_error_response,
    google_credentials_unreadable: m.insights_google_error_unreadable,
    google_unexpected: m.insights_google_error_unexpected,
    // GA4 (docs/adr/0059): its own refusals, and Google's where the wording differs.
    ga4_no_key: m.insights_ga4_needs_key,
    ga4_key_unreadable: m.insights_google_error_unreadable,
    ga4_invalid_property: m.insights_ga4_error_invalid_property,
    ga4_no_property: m.insights_ga4_error_no_property,
    ga4_not_configured: m.insights_ga4_error_not_configured,
    ga4_sync_pending: m.insights_gsc_error_sync_pending,
    google_ga4_permission_denied: m.insights_ga4_error_permission,
    google_ga4_not_found: m.insights_ga4_error_permission,
    // Citation monitoring (docs/adr/0060): refusals of the CMS, then of an engine.
    geo_unknown_engine: m.insights_geo_error_unknown_engine,
    geo_key_required: m.insights_geo_error_key_required,
    geo_invalid_key: m.insights_geo_error_invalid_key,
    geo_invalid_model: m.insights_geo_error_invalid_model,
    geo_invalid_prices: m.insights_geo_error_invalid_prices,
    geo_no_key: m.insights_geo_error_no_key,
    geo_key_unreadable: m.insights_google_error_unreadable,
    geo_no_engine: m.insights_geo_error_no_engine,
    geo_no_prompts: m.insights_geo_error_no_prompts,
    geo_no_limit: m.insights_geo_error_no_limit,
    geo_limit_reached: m.insights_geo_error_limit_reached,
    geo_run_pending: m.insights_geo_error_run_pending,
    geo_engine_auth_failed: m.insights_geo_engine_error_auth_failed,
    geo_engine_billing: m.insights_geo_engine_error_billing,
    geo_engine_permission_denied: m.insights_geo_engine_error_permission_denied,
    geo_engine_model_not_found: m.insights_geo_engine_error_model_not_found,
    geo_engine_rate_limited: m.insights_geo_engine_error_rate_limited,
    geo_engine_unavailable: m.insights_geo_engine_error_unavailable,
    geo_engine_timeout: m.insights_geo_engine_error_timeout,
    geo_engine_unreachable: m.insights_geo_engine_error_unreachable,
    geo_engine_invalid_request: m.insights_geo_engine_error_invalid_request,
    geo_engine_invalid_response: m.insights_geo_engine_error_invalid_response,
    geo_engine_no_answer: m.insights_geo_engine_error_no_answer,
  };
  // A GA4 refusal of Google without wording of its own reads like Search Console's.
  const errorText = (code: string) =>
    (errors[code] ?? errors[code.replace(/^google_ga4_/, 'google_')])?.() ?? m.settings_invalid();
  const badSources = $derived(failedFields(form, 'ai-sources'));
  const texts = $derived({
    google: m.insights_google_saved(),
    'google-removed': m.insights_google_removed(),
    'gsc-test': m.insights_gsc_test_passed(),
    'gsc-property': m.insights_gsc_property_saved(),
    'gsc-sync': m.insights_gsc_sync_started(),
    'gsc-backfill': m.insights_sync_backfill_started(),
    'ga4-property': m.insights_ga4_property_saved(),
    'ga4-property-unchanged': m.insights_ga4_property_unchanged(),
    'ga4-test': m.insights_ga4_test_passed(),
    'ga4-started': m.insights_ga4_test_started(),
    'ga4-sync': m.insights_gsc_sync_started(),
    'ga4-backfill': m.insights_sync_backfill_started(),
    'ga4-removed': m.insights_ga4_removed(),
    'ai-sources': m.insights_ai_sources_saved(),
    'geo-engine': m.insights_geo_engine_saved(),
    'geo-engine-test': m.insights_geo_engine_test_passed(),
    'geo-engine-removed': m.insights_geo_engine_removed(),
    'geo-monitoring': m.insights_geo_monitoring_saved(),
    'geo-competitors': m.insights_geo_competitors_saved(),
    'geo-run': m.insights_geo_run_started(),
  });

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

<Notice {form} {texts} {errorText} />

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

  <GoogleSource google={data.google} {errorText} />
  <Ga4Source ga4={data.ga4} hasKey={data.google.account !== null} {errorText} />

  <form method="POST" action="?/aiSources" use:enhance={keepValues} id="ai-sources">
    <Card.Root data-testid="insights-ai-sources">
      <Card.Header>
        <Card.Title>{m.insights_ai_sources()}</Card.Title>
        <Card.Description>
          {m.insights_ai_sources_hint({ max: String(data.aiSourcesMax) })}
        </Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-3 text-sm">
        <p class="text-muted-foreground text-xs" data-testid="ai-sources-builtin">
          {m.insights_ai_sources_builtin()}
          {AI_ASSISTANTS.map((a) => `${a.name} (${a.hosts.join(', ')})`).join('; ')}
        </p>
        <Label for="aiSources">{m.insights_ai_sources_label()}</Label>
        <textarea
          id="aiSources"
          name="aiSources"
          rows="4"
          spellcheck="false"
          autocomplete="off"
          class="{textareaClass} max-w-lg font-mono text-xs"
          placeholder="chat.example.com"
          aria-invalid={badSources('aiSources')}
          value={data.insights.aiSources.join('\n')}></textarea>
        {#if badSources('aiSources')}
          <p class="text-destructive text-sm" role="alert">
            {m.insights_ai_sources_invalid({ max: String(data.aiSourcesMax) })}
          </p>
        {/if}
        <div><Button type="submit">{m.insights_ai_sources_save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  <GeoMonitoring geo={data.geo} insights={data.insights} {form} {errorText} />
</div>
