<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { blockName } from '#lib/pages.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { keepValues, reveal } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const name = (id: string) => messages[`module_${id}`]?.() ?? id;
  const names = (ids: readonly string[]) => ids.map(name).join(', ');

  const failed = $derived(form && 'failed' in form ? form : null);
  const failure = $derived(failed?.failed === 'modules' ? failed : null);
  // The question before switching off a module whose blocks are in use.
  const question = $derived(failure?.error === 'confirm_required' ? failure : null);
  // The available blocks: a refused save, and the question before unticking blocks in use.
  const blocksFailure = $derived(failed?.failed === 'blocks' ? failed : null);
  const blocksQuestion = $derived(
    blocksFailure?.error === 'confirm_required' ? blocksFailure : null,
  );
  // After a refused save the form shows what was ticked, not what is stored.
  const ticked = $derived(
    blocksFailure
      ? blocksFailure.blocks
      : data.blocks.filter((block) => block.available).map((block) => block.key as string),
  );
  const errorText = $derived.by(() => {
    if (blocksFailure && !blocksQuestion) {
      return blocksFailure.error === 'empty'
        ? m.modules_blocks_error_empty()
        : m.modules_blocks_error_unknown_block();
    }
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
  const blocksAdded = $derived(saved?.blocksAdded ?? []);

  resultToast(
    () => form,
    () => {
      if (errorText) return { error: true, text: errorText };
      if (!saved) return null;
      const lines = [
        saved.saved === 'blocks'
          ? m.modules_blocks_saved()
          : saved.saved === 'blocks_unchanged'
            ? m.modules_blocks_unchanged()
            : saved.saved === 'enabled'
              ? m.modules_enabled_notice()
              : m.modules_disabled_notice(),
      ];
      if (granted.length > 0) lines.push(m.modules_granted({ permissions: granted.join(', ') }));
      if (blocksAdded.length > 0) {
        lines.push(m.modules_blocks_added({ blocks: blocksAdded.map(blockName).join(', ') }));
      }
      return { error: false, text: lines };
    },
  );
</script>

<svelte:head>
  <title>{m.settings_modules()} · {m.app_name()}</title>
</svelte:head>

{#if question}
  <!-- The switch may be far below: a question nobody sees is of no use. -->
  <Alert.Root class="mb-6 max-w-3xl" role="alert" {@attach reveal}>
    <Alert.Title>{m.modules_confirm_title({ module: name(question.module) })}</Alert.Title>
    <Alert.Description>
      <p>{m.modules_confirm_text({ count: question.count })}</p>
      <form method="POST" action="?/switch" {@attach enhance()} class="mt-3">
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
            <form method="POST" action="?/switch" {@attach enhance()} class="shrink-0">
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

<Card.Root class="mt-6 max-w-3xl">
  <Card.Header>
    <Card.Title>{m.modules_blocks_title()}</Card.Title>
    <Card.Description>{m.modules_blocks_hint()}</Card.Description>
  </Card.Header>
  <Card.Content>
    <!-- Kept after saving: a reset would untick what the first page load did not have ticked
         (and tick what it had), while the stored list is what was just saved. -->
    <form method="POST" action="?/blocks" {@attach enhance(keepValues)} class="grid gap-4">
      <ul class="grid gap-2 sm:grid-cols-2">
        {#each data.blocks as block (block.key)}
          <li data-block={block.key}>
            <label class="flex flex-wrap items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="blocks"
                value={block.key}
                checked={ticked.includes(block.key)}
              />
              <span>{blockName(block.key)}</span>
              {#if block.module === null}
                <Badge variant="outline">{m.modules_blocks_no_module()}</Badge>
              {:else if !block.moduleActive}
                <Badge variant="outline">{m.modules_blocks_module_off()}</Badge>
              {/if}
            </label>
          </li>
        {/each}
      </ul>
      {#if blocksQuestion}
        <Alert.Root role="alert">
          <Alert.Title>{m.modules_blocks_confirm_title()}</Alert.Title>
          <Alert.Description>
            <p>{m.modules_blocks_confirm_text({ count: blocksQuestion.count })}</p>
            <input type="hidden" name="confirm" value={blocksQuestion.count} />
          </Alert.Description>
        </Alert.Root>
      {/if}
      <div>
        <Button type="submit" variant={blocksQuestion ? 'destructive' : 'default'}>
          {blocksQuestion ? m.modules_blocks_confirm_button() : m.save()}
        </Button>
      </div>
    </form>
  </Card.Content>
</Card.Root>
