<script lang="ts">
  // The brand fact library (chapter 14, "品牌事实库"; docs/adr/0075): the facts somebody wrote,
  // by group; the kinds of site data brought along, with what they bring now; and the words a
  // translation leaves as they are.
  import type { SubmitFunction } from '$app/forms';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { AI_FACT_GROUPS, AI_FACT_SOURCES } from '@bluepax/presets';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { keepValues, selectClass, textareaClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  type Fact = PageProps['data']['entries'][number];

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const errorText = (code: string) => messages[`error_${code}`]?.() ?? m.settings_invalid();
  const groupName = (group: string) => messages[`ai_fact_group_${group}`]?.() ?? group;
  const sourceName = (source: string) => messages[`ai_fact_source_${source}`]?.() ?? source;
  const number = (value: number) => value.toLocaleString('en-US');

  const texts = $derived({
    'ai-fact-created': m.ai_fact_created(),
    'ai-fact': m.ai_fact_saved(),
    'ai-fact-removed': m.ai_fact_removed(),
    'ai-fact-moved': m.ai_fact_moved(),
    'ai-fact-sources': m.ai_fact_sources_saved(),
    'ai-keep-terms': m.ai_keep_terms_saved(),
  });
  const groups = $derived(
    AI_FACT_GROUPS.map((group) => ({
      group,
      facts: data.entries.filter((entry) => entry.group === group),
    })).filter(({ facts }) => facts.length > 0),
  );
  const full = $derived(data.entries.length >= data.limits.entries);
  const unavailable = (source: string) =>
    (data.unavailable as Record<string, boolean | undefined>)[source] === true;

  // A new fact's form starts over; an edited one keeps what was typed. A fact somebody else
  // deleted meanwhile is gone from the page after the refusal.
  const afterSave: SubmitFunction =
    ({ formElement }) =>
    async ({ update, result }) => {
      await update({ reset: formElement.dataset.new !== undefined && result.type === 'success' });
      if (result.type === 'failure') await invalidateAll();
    };
</script>

<svelte:head>
  <title>{m.ai_tab_facts()} · {m.nav_ai()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} {texts} {errorText} />

{#snippet factForm(fact: Fact | null)}
  {const prefix = $derived(fact?.id ?? 'new')}
  <form
    method="POST"
    action="?/save"
    {@attach enhance(afterSave)}
    class="mt-3 grid gap-3"
    data-new={fact ? undefined : ''}
  >
    <input type="hidden" name="id" value={fact?.id ?? ''} />
    <div class="grid gap-1.5">
      <Label for="{prefix}-group">{m.ai_fact_group()}</Label>
      <select id="{prefix}-group" name="group" class="{selectClass} max-w-xs">
        {#each AI_FACT_GROUPS as group (group)}
          <option value={group} selected={fact?.group === group}>{groupName(group)}</option>
        {/each}
      </select>
    </div>
    <div class="grid gap-1.5">
      <Label for="{prefix}-name">{m.ai_fact_name()}</Label>
      <Input
        id="{prefix}-name"
        name="name"
        required
        maxlength={data.limits.nameLength}
        autocomplete="off"
        class="max-w-sm"
        value={fact?.name ?? ''}
      />
      {#if !fact}
        <p class="text-muted-foreground text-xs">{m.ai_fact_name_hint()}</p>
      {/if}
    </div>
    <div class="grid gap-1.5">
      <Label for="{prefix}-text">{m.ai_fact_text()}</Label>
      <textarea
        id="{prefix}-text"
        name="text"
        required
        rows="3"
        maxlength={data.limits.textLength}
        class={textareaClass}
        value={fact?.text ?? ''}></textarea>
      <p class="text-muted-foreground text-xs">
        {m.ai_fact_text_hint({ max: String(data.limits.textLength) })}
      </p>
    </div>
    <div>
      <Button type="submit" variant={fact ? 'outline' : 'default'}>
        {fact ? m.ai_fact_save() : m.ai_fact_add()}
      </Button>
    </div>
  </form>
{/snippet}

<div class="grid max-w-4xl grid-cols-1 gap-6">
  <Card.Root data-testid="ai-facts">
    <Card.Header>
      <Card.Title>{m.ai_facts_title()}</Card.Title>
      <Card.Description>{m.ai_facts_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-6 text-sm">
      <p class="text-muted-foreground" data-testid="ai-facts-used">
        {m.ai_facts_used({
          count: String(data.entries.length),
          max: String(data.limits.entries),
          used: number(data.used),
          total: number(data.limits.totalLength),
        })}
      </p>
      {#if groups.length === 0}
        <p class="text-muted-foreground" data-testid="ai-facts-empty">{m.ai_facts_empty()}</p>
      {/if}
      {#each groups as { group, facts } (group)}
        <section data-testid="ai-fact-group-{group}">
          <h3 class="font-medium">{groupName(group)}</h3>
          <ul class="mt-2 grid grid-cols-1 divide-y border-y">
            {#each facts as fact, index (fact.id)}
              <li class="grid gap-2 py-3" data-testid="ai-fact">
                <div class="grid gap-1">
                  <p class="font-medium break-words">{fact.name}</p>
                  <p class="break-words whitespace-pre-line">{fact.text}</p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <form method="POST" action="?/move" {@attach enhance(keepValues)}>
                    <input type="hidden" name="id" value={fact.id} />
                    <input type="hidden" name="direction" value="up" />
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      disabled={index === 0}
                      aria-label={m.ai_fact_up({ name: fact.name })}
                      title={m.ai_fact_up({ name: fact.name })}
                    >
                      ↑
                    </Button>
                  </form>
                  <form method="POST" action="?/move" {@attach enhance(keepValues)}>
                    <input type="hidden" name="id" value={fact.id} />
                    <input type="hidden" name="direction" value="down" />
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      disabled={index === facts.length - 1}
                      aria-label={m.ai_fact_down({ name: fact.name })}
                      title={m.ai_fact_down({ name: fact.name })}
                    >
                      ↓
                    </Button>
                  </form>
                  <form method="POST" action="?/remove" {@attach enhance()}>
                    <input type="hidden" name="id" value={fact.id} />
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      data-confirm={m.ai_fact_remove_confirm({ name: fact.name })}
                    >
                      {m.ai_fact_remove({ name: fact.name })}
                    </Button>
                  </form>
                </div>
                <details>
                  <summary class="link cursor-pointer text-sm">
                    {m.ai_fact_edit({ name: fact.name })}
                  </summary>
                  {@render factForm(fact)}
                </details>
              </li>
            {/each}
          </ul>
        </section>
      {/each}

      {#if full}
        <p class="text-muted-foreground" data-testid="ai-facts-full">
          {m.ai_facts_full({ max: String(data.limits.entries) })}
        </p>
      {:else}
        <section data-testid="ai-fact-new">
          <h3 class="font-medium">{m.ai_fact_new()}</h3>
          {@render factForm(null)}
        </section>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root data-testid="ai-fact-sources">
    <Card.Header>
      <Card.Title>{m.ai_fact_sources_title()}</Card.Title>
      <Card.Description>{m.ai_fact_sources_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-6 text-sm">
      <form method="POST" action="?/sources" {@attach enhance(keepValues)} class="grid gap-3">
        {#each AI_FACT_SOURCES as source (source)}
          <label class="flex items-start gap-2">
            <input
              type="checkbox"
              name="source"
              value={source}
              class="mt-1"
              checked={data.sources[source]}
            />
            <span>
              {sourceName(source)}
              {#if unavailable(source)}
                <span class="text-muted-foreground">{m.ai_fact_source_off()}</span>
              {/if}
            </span>
          </label>
        {/each}
        <div><Button type="submit" variant="outline">{m.ai_fact_sources_save()}</Button></div>
      </form>

      <section class="border-t pt-6" data-testid="ai-fact-auto">
        <h3 class="font-medium">{m.ai_fact_auto_now()}</h3>
        {#if data.auto.length === 0}
          <p class="text-muted-foreground mt-2">{m.ai_fact_auto_none()}</p>
        {/if}
        {#each data.auto as section (section.key)}
          <h4 class="text-muted-foreground mt-4 text-xs font-medium">{section.label}</h4>
          <dl class="mt-1 grid grid-cols-1 gap-1.5">
            {#each section.facts as fact, index (index)}
              <div class="grid grid-cols-1 gap-x-3 sm:grid-cols-[12rem_1fr]">
                <dt class="text-muted-foreground break-words">{fact.name}</dt>
                <dd class="break-words">{fact.text}</dd>
              </div>
            {/each}
          </dl>
          {#if section.truncated}
            <p class="text-muted-foreground mt-1 text-xs">{m.ai_fact_auto_truncated()}</p>
          {/if}
        {/each}
      </section>
    </Card.Content>
  </Card.Root>

  <Card.Root data-testid="ai-keep-terms">
    <Card.Header>
      <Card.Title>{m.ai_keep_terms_title()}</Card.Title>
      <Card.Description>
        {m.ai_keep_terms_hint({ max: String(data.limits.keepTerms) })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="text-sm">
      <form method="POST" action="?/terms" {@attach enhance(keepValues)} class="grid gap-3">
        <div class="grid gap-1.5">
          <Label for="keepTerms">{m.ai_keep_terms_label()}</Label>
          <textarea
            id="keepTerms"
            name="terms"
            rows="5"
            class="{textareaClass} max-w-md"
            value={data.keepTerms.terms.join('\n')}></textarea>
        </div>
        <label class="flex items-start gap-2">
          <input type="checkbox" name="auto" class="mt-1" checked={data.keepTerms.auto} />
          <span>{m.ai_keep_terms_auto()}</span>
        </label>
        {#if data.keepTerms.auto}
          <p class="text-muted-foreground text-xs break-words" data-testid="ai-keep-terms-found">
            {data.keepTerms.found.length > 0
              ? m.ai_keep_terms_found({ terms: data.keepTerms.found.join(' · ') })
              : m.ai_keep_terms_found_none()}
          </p>
        {/if}
        <div><Button type="submit" variant="outline">{m.ai_keep_terms_save()}</Button></div>
      </form>
    </Card.Content>
  </Card.Root>
</div>
