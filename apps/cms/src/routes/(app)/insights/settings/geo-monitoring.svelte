<script lang="ts">
  // Citation monitoring on the dashboards' settings (chapter 14; docs/adr/0060): the
  // monitoring engines with their keys, models and prices, then how often the question library
  // is asked, what that may cost a month, the competitor terms and "monitor now".
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import type { InsightsConfig } from '@bluepax/presets';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { formatUsd, GEO_LIMITS } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type { GeoEngineSettings } from '#lib/server/modules/insights/geo.ts';
  import type { GeoRunState } from '#lib/server/modules/insights/geo-run.ts';
  import { failedFields, formatDate, keepValues, selectClass, textareaClass } from '#lib/ui.ts';

  interface Geo {
    engines: GeoEngineSettings[];
    frequencies: string[];
    competitorsMax: number;
    competitorLength: number;
    limitMax: number;
    month: string;
    spentMicros: number;
    limitMicros: number | null;
    prompts: number;
    problem: string | null;
    running: GeoRunState | null;
    latest: GeoRunState | null;
  }

  let {
    geo,
    insights,
    form,
    errorText,
  }: {
    geo: Geo;
    insights: Pick<InsightsConfig, 'competitors' | 'monitoring'>;
    form: unknown;
    errorText: (code: string) => string;
  } = $props();

  const badMonitoring = $derived(failedFields(form, 'geo-monitoring'));
  const badCompetitors = $derived(failedFields(form, 'geo-competitors'));
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const frequency = (key: string) => messages[`insights_geo_frequency_${key}`]?.() ?? key;
  const runError = (code: string | null) =>
    code ? (messages[`insights_geo_run_error_${code}`]?.() ?? code) : '';
  const runStatus = (run: GeoRunState) =>
    messages[`insights_geo_run_${run.status}`]?.() ?? run.status;
  const tested = $derived(geo.engines.filter((engine) => engine.saved?.testedAt).length);

  // A test that fails is an answer too: the page has to read the stored reason again, which
  // SvelteKit does by itself only after a success.
  const afterTest: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'failure') await invalidateAll();
    };
  // The key is not kept in the field once it is saved.
  const afterSave: SubmitFunction =
    ({ formElement }) =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'success') {
        const key = formElement.querySelector<HTMLInputElement>('input[name=apiKey]');
        if (key) key.value = '';
      }
    };

  function confirmRemove(event: MouseEvent, name: string) {
    if (!confirm(m.insights_geo_engine_remove_confirm({ name }))) event.preventDefault();
  }
  function confirmRun(event: MouseEvent) {
    if (!confirm(m.insights_geo_run_confirm())) event.preventDefault();
  }
</script>

<Card.Root data-testid="insights-geo-engines" id="geo-engines">
  <Card.Header>
    <Card.Title>{m.insights_geo_engines()}</Card.Title>
    <Card.Description>{m.insights_geo_engines_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-6 text-sm">
    {#each geo.engines as engine (engine.key)}
      {const saved = $derived(engine.saved)}
      <section class="grid gap-3 border-b pb-6 last:border-0 last:pb-0" data-engine={engine.key}>
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="font-medium">{engine.name}</h3>
          <Badge variant={saved?.testedAt ? 'default' : 'secondary'} data-engine-state>
            {#if !saved}
              {m.insights_geo_engine_off()}
            {:else if saved.testedAt}
              {m.insights_geo_engine_on()}
            {:else}
              {m.insights_geo_engine_untested()}
            {/if}
          </Badge>
          <span class="text-muted-foreground font-mono text-xs" dir="ltr">{engine.host}</span>
        </div>

        {#if saved}
          <dl class="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
            <dt class="text-muted-foreground">{m.insights_geo_engine_key()}</dt>
            <dd class="font-mono text-xs" data-engine-key>••••{saved.keyTail}</dd>
            <dt class="text-muted-foreground">{m.insights_geo_engine_model()}</dt>
            <dd class="font-mono text-xs break-all">{saved.model}</dd>
            <dt class="text-muted-foreground">{m.insights_geo_engine_ceiling()}</dt>
            <dd>US${formatUsd(saved.ceilingMicros)}</dd>
          </dl>
          <p class="text-muted-foreground text-xs" data-engine-test>
            {#if saved.testError}
              {m.insights_geo_engine_test_failed({
                reason: errorText(`geo_engine_${saved.testError}`),
              })}
            {:else if saved.testedAt}
              {m.insights_geo_engine_tested_at({ at: formatDate(saved.testedAt) })}
            {:else}
              {m.insights_geo_engine_untested_hint()}
            {/if}
          </p>
          <div class="flex flex-wrap gap-2">
            <form method="POST" action="?/geoEngineTest" {@attach enhance(afterTest)}>
              <input type="hidden" name="engine" value={engine.key} />
              <Button type="submit" variant="outline">
                {m.insights_geo_engine_test({ name: engine.name })}
              </Button>
            </form>
            <form method="POST" action="?/geoEngineRemove" {@attach enhance()}>
              <input type="hidden" name="engine" value={engine.key} />
              <Button
                type="submit"
                variant="outline"
                onclick={(event: MouseEvent) => confirmRemove(event, engine.name)}
              >
                {m.insights_geo_engine_remove({ name: engine.name })}
              </Button>
            </form>
          </div>
        {/if}

        <details open={!saved}>
          <summary class="cursor-pointer text-sm underline underline-offset-4">
            {saved ? m.insights_geo_engine_edit() : m.insights_geo_engine_setup()}
          </summary>
          <form
            method="POST"
            action="?/geoEngineSave"
            {@attach enhance(afterSave)}
            class="mt-3 grid gap-3"
          >
            <input type="hidden" name="engine" value={engine.key} />
            <div class="grid gap-1.5">
              <Label for="{engine.key}-key">{m.insights_geo_engine_key()}</Label>
              <Input
                id="{engine.key}-key"
                name="apiKey"
                type="password"
                autocomplete="off"
                spellcheck="false"
                required={!saved}
                class="max-w-lg font-mono"
                placeholder={saved ? m.insights_geo_engine_key_keep() : ''}
              />
            </div>
            <div class="grid gap-1.5">
              <Label for="{engine.key}-model">{m.insights_geo_engine_model()}</Label>
              <Input
                id="{engine.key}-model"
                name="model"
                autocomplete="off"
                spellcheck="false"
                class="max-w-sm font-mono"
                placeholder={engine.defaultModel}
                value={saved && saved.model !== engine.defaultModel ? saved.model : ''}
              />
              {#if engine.key === 'perplexity'}
                <p class="text-muted-foreground text-xs">{m.insights_geo_engine_model_pplx()}</p>
              {:else if engine.key === 'deepseek'}
                <p class="text-muted-foreground text-xs">
                  {m.insights_geo_engine_model_deepseek()}
                </p>
              {/if}
            </div>
            <fieldset class="grid gap-1.5">
              <legend class="mb-1.5 text-sm font-medium">{m.insights_geo_engine_prices()}</legend>
              <div class="grid max-w-lg grid-cols-1 gap-3 sm:grid-cols-3">
                {#each ['input', 'output', 'search'] as const as kind (kind)}
                  <label class="grid gap-1">
                    <span class="text-muted-foreground text-xs">
                      {messages[`insights_geo_price_${kind}`]?.()}
                    </span>
                    <Input
                      name={kind}
                      inputmode="decimal"
                      autocomplete="off"
                      class="font-mono"
                      placeholder={String(engine.defaultPrices[kind])}
                      value={saved && saved.prices[kind] !== engine.defaultPrices[kind]
                        ? String(saved.prices[kind])
                        : ''}
                    />
                  </label>
                {/each}
              </div>
              <p class="text-muted-foreground text-xs">{m.insights_geo_engine_prices_hint()}</p>
            </fieldset>
            <div>
              <Button type="submit">{m.insights_geo_engine_save({ name: engine.name })}</Button>
            </div>
          </form>
        </details>
      </section>
    {/each}
    <p class="text-muted-foreground text-xs">{m.insights_geo_engines_note()}</p>
  </Card.Content>
</Card.Root>

<Card.Root data-testid="insights-geo-monitoring" id="geo-monitoring">
  <Card.Header>
    <Card.Title>{m.insights_panel_citations_title()}</Card.Title>
    <Card.Description>
      {m.insights_geo_monitoring_hint({
        ceilingSearches: String(GEO_LIMITS.ceilingSearches),
      })}
    </Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-6 text-sm">
    <form method="POST" action="?/geoMonitoring" {@attach enhance(keepValues)} class="grid gap-3">
      <div class="grid gap-1.5">
        <Label for="geoFrequency">{m.insights_geo_frequency()}</Label>
        <select
          id="geoFrequency"
          name="frequency"
          class="{selectClass} max-w-xs"
          aria-invalid={badMonitoring('frequency')}
        >
          {#each geo.frequencies as key (key)}
            <option value={key} selected={insights.monitoring.frequency === key}>
              {frequency(key)}
            </option>
          {/each}
        </select>
      </div>
      <div class="grid gap-1.5">
        <Label for="geoLimit">{m.insights_geo_limit()}</Label>
        <Input
          id="geoLimit"
          name="monthlyLimit"
          inputmode="decimal"
          autocomplete="off"
          class="max-w-xs font-mono"
          placeholder="20"
          aria-invalid={badMonitoring('monthlyLimit')}
          value={insights.monitoring.monthlyLimit === null
            ? ''
            : String(insights.monitoring.monthlyLimit)}
        />
        {#if badMonitoring('monthlyLimit')}
          <p class="text-destructive text-sm" role="alert">
            {m.insights_geo_limit_invalid({ max: String(geo.limitMax) })}
          </p>
        {/if}
        <p class="text-muted-foreground text-xs">{m.insights_geo_limit_hint()}</p>
      </div>
      <div><Button type="submit">{m.insights_geo_monitoring_save()}</Button></div>
    </form>

    <form
      method="POST"
      action="?/geoCompetitors"
      {@attach enhance(keepValues)}
      class="grid gap-3 border-t pt-6"
    >
      <Label for="geoCompetitors">{m.insights_geo_competitors()}</Label>
      <textarea
        id="geoCompetitors"
        name="competitors"
        rows="4"
        spellcheck="false"
        autocomplete="off"
        class="{textareaClass} max-w-lg"
        aria-invalid={badCompetitors('competitors')}
        value={insights.competitors.join('\n')}></textarea>
      {#if badCompetitors('competitors')}
        <p class="text-destructive text-sm" role="alert">
          {m.insights_geo_competitors_invalid({
            max: String(geo.competitorsMax),
            length: String(geo.competitorLength),
          })}
        </p>
      {/if}
      <p class="text-muted-foreground text-xs">
        {m.insights_geo_competitors_hint({ max: String(geo.competitorsMax) })}
      </p>
      <div><Button type="submit">{m.insights_geo_competitors_save()}</Button></div>
    </form>

    <div class="grid gap-3 border-t pt-6" data-testid="geo-run-state">
      <h3 class="font-medium">{m.insights_geo_state()}</h3>
      <dl class="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr]">
        <dt class="text-muted-foreground">{m.insights_geo_state_engines()}</dt>
        <dd>{tested}</dd>
        <dt class="text-muted-foreground">{m.insights_geo_state_prompts()}</dt>
        <dd>
          {geo.prompts}
          <a href="/insights/geo/prompts" class="ml-2 underline underline-offset-4">
            {m.insights_geo_prompts_open()}
          </a>
        </dd>
        <dt class="text-muted-foreground">{m.insights_geo_month_cost({ month: geo.month })}</dt>
        <dd data-testid="geo-month-cost">
          {#if geo.limitMicros === null}
            {m.insights_geo_cost_no_limit({ spent: formatUsd(geo.spentMicros) })}
          {:else}
            {m.insights_geo_cost_of({
              spent: formatUsd(geo.spentMicros),
              limit: formatUsd(geo.limitMicros),
            })}
          {/if}
        </dd>
        <dt class="text-muted-foreground">{m.insights_geo_latest()}</dt>
        <dd data-testid="geo-latest-run" data-status={geo.latest?.status ?? 'none'}>
          {#if geo.latest}
            {formatDate(geo.latest.finishedAt ?? geo.latest.startedAt)} · {runStatus(geo.latest)}
            {#if geo.latest.status !== 'failed' || geo.latest.answered + geo.latest.failed > 0}
              · {m.insights_geo_run_counts({
                answered: String(geo.latest.answered),
                failed: String(geo.latest.failed),
                skipped: String(geo.latest.skipped),
                cost: formatUsd(geo.latest.costMicros),
              })}
            {/if}
            {#if geo.latest.error}
              <span class="text-destructive block">{runError(geo.latest.error)}</span>
            {/if}
          {:else}
            {m.insights_geo_never_ran()}
          {/if}
        </dd>
      </dl>
      {#if geo.running}
        <p class="text-muted-foreground" role="status" data-testid="geo-running">
          {#if geo.running.status === 'queued'}
            {m.insights_geo_queued()}
          {:else}
            {m.insights_geo_running({
              done: String(geo.running.answered + geo.running.failed + geo.running.skipped),
              planned: String(geo.running.planned),
            })}
          {/if}
        </p>
      {:else if geo.problem}
        <p class="text-muted-foreground" data-testid="geo-problem" data-problem={geo.problem}>
          {errorText(`geo_${geo.problem}`)}
        </p>
      {/if}
      <form method="POST" action="?/geoRun" {@attach enhance(keepValues)}>
        <Button
          type="submit"
          variant="outline"
          disabled={geo.running !== null || geo.problem !== null}
          onclick={confirmRun}
        >
          {m.insights_geo_run_now()}
        </Button>
      </form>
      <p class="text-muted-foreground text-xs">{m.insights_geo_cost_note()}</p>
    </div>
  </Card.Content>
</Card.Root>
