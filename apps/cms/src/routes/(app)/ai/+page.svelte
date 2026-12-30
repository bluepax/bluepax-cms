<script lang="ts">
  // The providers of AI writing and translation (chapter 14, "AI 供应商"; docs/adr/0074): the
  // default provider and model of each task, the monitoring engines that can be brought over
  // from citation monitoring, then every provider with its test, and the form for a new one.
  import { enhance, type SubmitFunction } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { AI_ERRORS, AI_PROVIDER_KINDS, AI_TASKS } from '#lib/ai.ts';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type { AiProviderView } from '#lib/server/modules/ai/providers.ts';
  import { formatDate, keepValues, selectClass, textareaClass } from '#lib/ui.ts';
  import Notice from '../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  // Refusals of the CMS (`ai_<problem>`) and of a provider (`ai_call_<error>`).
  const errorText = (code: string) =>
    messages[
      code.startsWith('ai_call_') ? `ai_call_error_${code.slice(8)}` : `ai_error_${code.slice(3)}`
    ]?.() ?? m.settings_invalid();
  const callError = (code: string) =>
    (AI_ERRORS as readonly string[]).includes(code)
      ? (messages[`ai_call_error_${code}`]?.() ?? code)
      : code;
  const kindName = (kind: string) => messages[`ai_kind_${kind}`]?.() ?? kind;
  const taskName = (task: string) => messages[`ai_task_${task}`]?.() ?? task;

  const texts = $derived({
    'ai-provider-created': m.ai_provider_created(),
    'ai-provider': m.ai_provider_saved(),
    'ai-provider-removed': m.ai_provider_removed(),
    'ai-test': m.ai_test_passed(),
    'ai-test-unlisted': m.ai_test_passed_unlisted(),
    'ai-defaults': m.ai_defaults_saved(),
    'ai-imported': m.ai_imported(),
    'ai-reimported': m.ai_reimported(),
  });

  const tested = $derived(data.providers.filter((provider) => provider.testedAt));
  const full = $derived(data.providers.length >= data.limits.providers);
  const canReimport = (provider: AiProviderView) =>
    provider.importedFrom !== null &&
    data.importable.some((engine) => engine.engine === provider.importedFrom);
  const modelsExample = 'gpt-6.2-sol\nmy-model, 1.5, 6';
  const modelLines = (provider: AiProviderView) =>
    provider.models
      .map((model) =>
        model.input === null && model.output === null
          ? model.id
          : `${model.id}, ${model.input ?? ''}, ${model.output ?? ''}`,
      )
      .join('\n');

  // A test that fails is an answer too, and so is an import whose test fails: the page has to
  // read what was stored again, which SvelteKit does by itself only after a success.
  const afterTest: SubmitFunction =
    () =>
    async ({ update, result }) => {
      await update({ reset: false });
      if (result.type === 'failure') await invalidateAll();
    };
  // The key is not kept in the field once it is saved; a new provider's form starts over.
  const afterSave: SubmitFunction =
    ({ formElement }) =>
    async ({ update, result }) => {
      const created = formElement.dataset.new !== undefined && result.type === 'success';
      await update({ reset: created });
      if (result.type === 'success') {
        const key = formElement.querySelector<HTMLInputElement>('input[name=apiKey]');
        if (key) key.value = '';
      }
    };
</script>

<svelte:head>
  <title>{m.ai_tab_providers()} · {m.nav_ai()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} {texts} {errorText} />

{#snippet providerForm(provider: AiProviderView | null)}
  {const prefix = $derived(provider?.id ?? 'new')}
  <form
    method="POST"
    action="?/save"
    {@attach enhance(afterSave)}
    class="mt-3 grid gap-3"
    data-new={provider ? undefined : ''}
  >
    <input type="hidden" name="id" value={provider?.id ?? ''} />
    <div class="grid gap-1.5">
      <Label for="{prefix}-name">{m.ai_provider_name()}</Label>
      <Input
        id="{prefix}-name"
        name="name"
        required
        maxlength={60}
        autocomplete="off"
        class="max-w-sm"
        value={provider?.name ?? ''}
      />
    </div>
    <div class="grid gap-1.5">
      <Label for="{prefix}-kind">{m.ai_provider_kind()}</Label>
      <select id="{prefix}-kind" name="kind" class="{selectClass} max-w-sm">
        {#each AI_PROVIDER_KINDS as kind (kind)}
          <option value={kind} selected={(provider?.kind ?? 'openai') === kind}>
            {kindName(kind)}
          </option>
        {/each}
      </select>
    </div>
    <div class="grid gap-1.5">
      <Label for="{prefix}-url">{m.ai_provider_url()}</Label>
      <Input
        id="{prefix}-url"
        name="baseUrl"
        type="url"
        autocomplete="off"
        spellcheck="false"
        class="max-w-lg font-mono"
        placeholder="https://api.openai.com/v1"
        value={provider?.baseUrl ?? ''}
      />
      <p class="text-muted-foreground text-xs">
        {m.ai_provider_url_hint({ anthropic: data.anthropicBaseUrl })}
      </p>
    </div>
    <div class="grid gap-1.5">
      <Label for="{prefix}-key">{m.ai_provider_key()}</Label>
      <Input
        id="{prefix}-key"
        name="apiKey"
        type="password"
        autocomplete="off"
        spellcheck="false"
        required={!provider}
        class="max-w-lg font-mono"
        placeholder={provider ? m.ai_provider_key_keep() : ''}
      />
      {#if provider}
        <p class="text-muted-foreground text-xs">{m.ai_provider_key_hint()}</p>
      {/if}
    </div>
    <div class="grid gap-1.5">
      <Label for="{prefix}-models">{m.ai_provider_models()}</Label>
      <textarea
        id="{prefix}-models"
        name="models"
        rows="3"
        required
        spellcheck="false"
        autocomplete="off"
        class="{textareaClass} max-w-lg font-mono"
        placeholder={modelsExample}
        value={provider ? modelLines(provider) : ''}></textarea>
      <p class="text-muted-foreground text-xs">
        {m.ai_provider_models_hint({ max: String(data.limits.models) })}
      </p>
    </div>
    <div>
      <Button type="submit">
        {provider ? m.ai_provider_save({ name: provider.name }) : m.ai_provider_add()}
      </Button>
    </div>
  </form>
{/snippet}

<div class="grid max-w-3xl grid-cols-1 gap-6">
  <Card.Root data-testid="ai-defaults">
    <Card.Header>
      <Card.Title>{m.ai_defaults()}</Card.Title>
      <Card.Description>{m.ai_defaults_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="text-sm">
      {#if tested.length === 0}
        <p class="text-muted-foreground" data-testid="ai-defaults-empty">
          {m.ai_defaults_none()}
        </p>
      {:else}
        <form method="POST" action="?/defaults" {@attach enhance(keepValues)} class="grid gap-3">
          {#each AI_TASKS as task (task)}
            {const chosen = $derived(data.defaults[task])}
            <div class="grid gap-1.5">
              <Label for="default-{task}">{taskName(task)}</Label>
              <select id="default-{task}" name={task} class="{selectClass} max-w-lg">
                <option value="" selected={chosen === null}>{m.ai_default_none()}</option>
                {#each tested as provider (provider.id)}
                  {#each provider.models as model (model.id)}
                    <option
                      value="{provider.id}:{model.id}"
                      selected={chosen?.providerId === provider.id && chosen.model === model.id}
                    >
                      {provider.name} · {model.id}
                    </option>
                  {/each}
                {/each}
              </select>
            </div>
          {/each}
          <div><Button type="submit">{m.ai_defaults_save()}</Button></div>
        </form>
      {/if}
    </Card.Content>
  </Card.Root>

  {#if data.importable.length > 0}
    <Card.Root data-testid="ai-import">
      <Card.Header>
        <Card.Title>{m.ai_import()}</Card.Title>
        <Card.Description>{m.ai_import_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-3 text-sm">
        {#each data.importable as engine (engine.engine)}
          <div
            class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b pb-3 last:border-0 last:pb-0"
            data-import={engine.engine}
          >
            <span class="font-medium">{engine.name}</span>
            <span class="text-muted-foreground font-mono text-xs">••••{engine.keyTail}</span>
            <span class="text-muted-foreground font-mono text-xs" dir="ltr">{engine.model}</span>
            <span class="ml-auto">
              {#if engine.providerId}
                <Badge variant="neutral">{m.ai_import_done()}</Badge>
              {:else}
                <form method="POST" action="?/import" {@attach enhance(afterTest)}>
                  <input type="hidden" name="engine" value={engine.engine} />
                  <Button type="submit" variant="outline" disabled={full}>
                    {m.ai_import_one({ name: engine.name })}
                  </Button>
                </form>
              {/if}
            </span>
          </div>
        {/each}
        <p class="text-muted-foreground text-xs">{m.ai_import_note()}</p>
      </Card.Content>
    </Card.Root>
  {/if}

  <Card.Root data-testid="ai-providers">
    <Card.Header>
      <Card.Title>{m.ai_providers()}</Card.Title>
      <Card.Description>
        {m.ai_providers_hint({ max: String(data.limits.providers) })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-6 text-sm">
      {#if data.providers.length === 0}
        <p class="text-muted-foreground" data-testid="ai-providers-empty">
          {m.ai_providers_none()}
        </p>
      {/if}
      {#each data.providers as provider (provider.id)}
        <section class="grid gap-3 border-b pb-6" data-provider={provider.name}>
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="font-medium">{provider.name}</h3>
            <Badge
              variant={provider.testedAt
                ? 'success'
                : provider.testError
                  ? 'destructive'
                  : 'neutral'}
              data-provider-state
            >
              {#if provider.testedAt}
                {m.ai_provider_tested()}
              {:else if provider.testError}
                {m.ai_provider_failed()}
              {:else}
                {m.ai_provider_untested()}
              {/if}
            </Badge>
            {#if provider.importedFrom}
              <Badge variant="outline">{m.ai_provider_imported()}</Badge>
            {/if}
          </div>
          <dl class="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
            <dt class="text-muted-foreground">{m.ai_provider_kind()}</dt>
            <dd>{kindName(provider.kind)}</dd>
            <dt class="text-muted-foreground">{m.ai_provider_url()}</dt>
            <dd class="font-mono text-xs break-all" dir="ltr">{provider.baseUrl}</dd>
            <dt class="text-muted-foreground">{m.ai_provider_key()}</dt>
            <dd class="font-mono text-xs" data-provider-key>••••{provider.keyTail}</dd>
            <dt class="text-muted-foreground">{m.ai_provider_models()}</dt>
            <dd>
              <ul class="grid gap-0.5">
                {#each provider.models as model (model.id)}
                  <li data-model={model.id}>
                    <span class="font-mono text-xs break-all">{model.id}</span>
                    <span class="text-muted-foreground ml-2 text-xs">
                      {#if model.prices}
                        {m.ai_model_prices({
                          input: String(model.prices.input),
                          output: String(model.prices.output),
                        })}
                      {:else}
                        {m.ai_model_unpriced()}
                      {/if}
                    </span>
                  </li>
                {/each}
              </ul>
            </dd>
          </dl>
          <p class="text-muted-foreground text-xs" data-provider-test>
            {#if provider.testError}
              {m.ai_test_failed({ reason: callError(provider.testError) })}
            {:else if provider.testedAt}
              {m.ai_tested_at({ at: formatDate(provider.testedAt) })}
              {#if provider.testUnlisted.length > 0}
                {m.ai_test_unlisted({ models: provider.testUnlisted.join(', ') })}
              {/if}
            {:else}
              {m.ai_untested_hint()}
            {/if}
          </p>
          <div class="flex flex-wrap gap-2">
            <form method="POST" action="?/test" {@attach enhance(afterTest)}>
              <input type="hidden" name="id" value={provider.id} />
              <Button type="submit" variant="outline">
                {m.ai_test({ name: provider.name })}
              </Button>
            </form>
            {#if canReimport(provider)}
              <form method="POST" action="?/reimport" {@attach enhance(afterTest)}>
                <input type="hidden" name="id" value={provider.id} />
                <Button
                  type="submit"
                  variant="outline"
                  onclick={(event: MouseEvent) =>
                    confirmSubmit(event, m.ai_reimport_confirm({ name: provider.name }))}
                >
                  {m.ai_reimport({ name: provider.name })}
                </Button>
              </form>
            {/if}
            <form method="POST" action="?/remove" {@attach enhance()}>
              <input type="hidden" name="id" value={provider.id} />
              <Button
                type="submit"
                variant="outline"
                onclick={(event: MouseEvent) =>
                  confirmSubmit(event, m.ai_provider_remove_confirm({ name: provider.name }))}
              >
                {m.ai_provider_remove({ name: provider.name })}
              </Button>
            </form>
          </div>
          <details>
            <summary class="link cursor-pointer text-sm">
              {m.ai_provider_edit({ name: provider.name })}
            </summary>
            {@render providerForm(provider)}
          </details>
        </section>
      {/each}

      {#if full}
        <p class="text-muted-foreground" data-testid="ai-providers-full">
          {m.ai_providers_full({ max: String(data.limits.providers) })}
        </p>
      {:else}
        <section data-testid="ai-provider-new">
          <h3 class="font-medium">{m.ai_provider_new()}</h3>
          {@render providerForm(null)}
        </section>
      {/if}
      <p class="text-muted-foreground text-xs">{m.ai_providers_note()}</p>
    </Card.Content>
  </Card.Root>
</div>
