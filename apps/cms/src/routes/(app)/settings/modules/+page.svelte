<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const name = (id: string) => messages[`module_${id}`]?.() ?? id;
  const names = (ids: readonly string[]) => ids.map(name).join(', ');

  const failure = $derived(form && 'failed' in form ? form : null);
  // The question before switching off a module whose blocks are in use.
  const question = $derived(failure?.error === 'confirm_required' ? failure : null);
  const errorText = $derived.by(() => {
    if (!failure || question) return null;
    if (failure.error === 'module_dependencies') {
      return m.modules_error_module_dependencies({ modules: names(failure.modules) });
    }
    if (failure.error === 'module_dependents') {
      return m.modules_error_module_dependents({ modules: names(failure.modules) });
    }
    if (failure.error === 'module_unavailable') return m.modules_error_module_unavailable();
    return m.modules_error_unknown_module();
  });
  const saved = $derived(form && 'saved' in form ? form : null);
  const granted = $derived(saved?.granted ?? []);
</script>

<svelte:head>
  <title>{m.settings_modules()} · {m.app_name()}</title>
</svelte:head>

{#if errorText}
  <Alert.Root variant="destructive" class="mb-6 max-w-3xl" role="status">
    <Alert.Description>{errorText}</Alert.Description>
  </Alert.Root>
{/if}
{#if saved}
  <Alert.Root class="mb-6 max-w-3xl" role="status">
    <Alert.Description>
      {saved.saved === 'enabled' ? m.modules_enabled_notice() : m.modules_disabled_notice()}
      {#if granted.length > 0}
        {m.modules_granted({ permissions: granted.join(', ') })}
      {/if}
    </Alert.Description>
  </Alert.Root>
{/if}
{#if question}
  <Alert.Root class="mb-6 max-w-3xl" role="alert">
    <Alert.Title>{m.modules_confirm_title({ module: name(question.module) })}</Alert.Title>
    <Alert.Description>
      <p>{m.modules_confirm_text({ count: question.count })}</p>
      <form method="POST" action="?/switch" use:enhance class="mt-3">
        <input type="hidden" name="id" value={question.module} />
        <input type="hidden" name="enabled" value="false" />
        <input type="hidden" name="confirm" value={question.count} />
        <Button type="submit" variant="destructive" size="sm">{m.modules_confirm_button()}</Button>
      </form>
    </Alert.Description>
  </Alert.Root>
{/if}

<Card.Root class="max-w-3xl">
  <Card.Header>
    <Card.Title>{m.modules_title()}</Card.Title>
    <Card.Description>{m.modules_hint()}</Card.Description>
  </Card.Header>
  <Card.Content>
    <ul class="divide-y">
      {#each data.modules as module (module.id)}
        <li class="flex items-start justify-between gap-4 py-4" data-module={module.id}>
          <div class="grid gap-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{name(module.id)}</span>
              <code class="text-muted-foreground text-xs">{module.id}</code>
              {#if !module.available}
                <Badge variant="outline">{m.modules_state_unavailable()}</Badge>
              {:else if module.active}
                <Badge variant="secondary">{m.modules_state_on()}</Badge>
              {:else if module.enabled}
                <Badge variant="outline">{m.modules_state_waiting()}</Badge>
              {:else}
                <Badge variant="outline">{m.modules_state_off()}</Badge>
              {/if}
            </div>
            <p class="text-muted-foreground text-sm">
              {messages[`module_${module.id}_text`]?.() ?? ''}
            </p>
            {#if !module.available}
              <p class="text-muted-foreground text-xs">
                {module.enabled ? m.modules_unavailable_on() : m.modules_unavailable_off()}
              </p>
            {/if}
            {#if module.dependsOn.length > 0}
              <p class="text-muted-foreground text-xs">
                {m.modules_needs({ modules: names(module.dependsOn) })}
              </p>
            {/if}
            {#if module.requiredBy.length > 0}
              <p class="text-muted-foreground text-xs">
                {m.modules_required_by({ modules: names(module.requiredBy) })}
              </p>
            {/if}
          </div>
          {#if module.available}
            <form method="POST" action="?/switch" use:enhance class="shrink-0">
              <input type="hidden" name="id" value={module.id} />
              <input type="hidden" name="enabled" value={module.enabled ? 'false' : 'true'} />
              <Button
                type="submit"
                variant="outline"
                size="sm"
                aria-label="{module.enabled ? m.modules_disable() : m.modules_enable()} {name(
                  module.id,
                )}"
              >
                {module.enabled ? m.modules_disable() : m.modules_enable()}
              </Button>
            </form>
          {/if}
        </li>
      {/each}
    </ul>
  </Card.Content>
</Card.Root>
