<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { GEO_ENGINE_INFO, isUnmentioned } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type { PromptResult } from '#lib/server/modules/insights/geo-report.ts';
  import { formatDate, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import Notice from '../../../../settings/notice.svelte';
  import TopicLink from '../../../topic-link.svelte';
  import { promptErrorText } from '../texts.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const texts = $derived({
    'prompt-saved': m.insights_geo_prompt_saved(),
    'prompt-toggled': data.prompt.enabled
      ? m.insights_geo_prompt_resumed()
      : m.insights_geo_prompt_paused_notice(),
  });
  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const engineError = (code: string) => messages[`insights_geo_engine_error_${code}`]?.() ?? code;
  const verdict = (result: PromptResult) =>
    result.error
      ? { state: 'failed', text: m.insights_geo_result_failed() }
      : result.cited
        ? { state: 'cited', text: m.insights_geo_result_cited() }
        : result.mentioned
          ? { state: 'mentioned', text: m.insights_geo_result_mentioned() }
          : { state: 'absent', text: m.insights_geo_result_absent() };

  // The latest answer of every engine decides whether the question is not mentioned.
  const unmentioned = $derived(
    isUnmentioned(data.engines.flatMap((group) => group.results.slice(0, 1))),
  );

  function confirmRemove(event: MouseEvent) {
    confirmSubmit(event, m.insights_geo_prompt_remove_confirm());
  }
</script>

<svelte:head>
  <title>{data.prompt.text} · {m.insights_geo_prompts()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/insights/geo/prompts" label={m.insights_geo_prompts()} class="mb-4" />

<Notice {form} {texts} errorText={promptErrorText} />

<div class="grid max-w-4xl grid-cols-1 gap-6">
  <Card.Root class="min-w-0">
    <Card.Header>
      <Card.Title class="flex flex-wrap items-center gap-2">
        {m.insights_geo_prompt()}
        <Badge variant={data.prompt.enabled ? 'success' : 'neutral'} data-testid="prompt-state">
          {data.prompt.enabled ? m.insights_geo_prompt_active() : m.insights_geo_prompt_paused()}
        </Badge>
      </Card.Title>
      <Card.Description>{m.insights_geo_prompt_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid grid-cols-1 gap-4">
      <form method="POST" action="?/edit" {@attach enhance(keepValues)} class="grid gap-2">
        <Label for="promptText">{m.insights_geo_prompt_text()}</Label>
        <Input
          id="promptText"
          name="text"
          required
          maxlength={data.length}
          autocomplete="off"
          value={data.prompt.text}
        />
        <div><Button type="submit">{m.insights_geo_prompt_save()}</Button></div>
      </form>
      <div class="flex flex-wrap gap-2 border-t pt-4">
        <form method="POST" action="?/toggle" {@attach enhance()}>
          <input type="hidden" name="enabled" value={String(!data.prompt.enabled)} />
          <Button type="submit" variant="outline">
            {data.prompt.enabled ? m.insights_geo_prompt_pause() : m.insights_geo_prompt_resume()}
          </Button>
        </form>
        <form method="POST" action="?/remove" {@attach enhance()}>
          <Button type="submit" variant="outline" onclick={confirmRemove}>
            {m.insights_geo_prompt_remove()}
          </Button>
        </form>
      </div>
    </Card.Content>
  </Card.Root>

  <Card.Root class="min-w-0">
    <Card.Header>
      <Card.Title>{m.insights_geo_results()}</Card.Title>
      <Card.Description>
        {m.insights_geo_results_hint({
          days: String(data.keepDays),
          count: String(data.history),
        })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid grid-cols-1 gap-6">
      {#if data.topics && unmentioned}
        <p class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm" data-testid="prompt-topic">
          <span class="text-muted-foreground">{m.insights_topic_unmentioned()}</span>
          <TopicLink from="question" text={data.prompt.text} topics={data.topics} />
        </p>
      {/if}
      {#if data.engines.length === 0}
        <p class="text-muted-foreground text-sm" data-testid="results-empty">
          {m.insights_geo_prompt_unasked()}
        </p>
      {/if}
      {#each data.engines as group (group.engine)}
        <section class="grid min-w-0 grid-cols-1 gap-2" data-engine={group.engine}>
          <h3 class="font-medium">{GEO_ENGINE_INFO[group.engine].name}</h3>
          <ul class="grid grid-cols-1 gap-2">
            {#each group.results as result, index (result.id)}
              {const shown = $derived(verdict(result))}
              <li class="rounded-md border" data-result={shown.state}>
                <details open={index === 0}>
                  <summary
                    class="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 text-sm"
                  >
                    <span class="text-muted-foreground text-xs">{formatDate(result.askedAt)}</span>
                    <Badge
                      variant={shown.state === 'cited'
                        ? 'success'
                        : shown.state === 'failed'
                          ? 'destructive'
                          : 'neutral'}
                    >
                      {shown.text}
                    </Badge>
                    <span class="text-muted-foreground font-mono text-xs">{result.model}</span>
                  </summary>
                  <div class="grid grid-cols-1 gap-3 border-t px-3 py-3 text-sm">
                    {#if result.error}
                      <p class="text-destructive">{engineError(result.error)}</p>
                    {:else}
                      {#if result.competitors.length > 0}
                        <p>
                          <span class="text-muted-foreground">
                            {m.insights_geo_result_competitors()}
                          </span>
                          {result.competitors.join(', ')}
                        </p>
                      {/if}
                      {#if result.answer === null}
                        <p class="text-muted-foreground">
                          {m.insights_geo_answer_gone({ days: String(data.keepDays) })}
                        </p>
                      {:else}
                        <p class="break-words whitespace-pre-wrap" data-testid="answer">
                          {result.answer}
                        </p>
                      {/if}
                      {#if result.citations && result.citations.length > 0}
                        <div class="grid gap-1">
                          <h4 class="text-muted-foreground text-xs">
                            {m.insights_geo_result_links()}
                          </h4>
                          <ol class="grid list-decimal gap-1 pl-5 text-xs" data-testid="links">
                            {#each result.citations as link (link.url)}
                              <li class="break-all">
                                <a
                                  href={link.url}
                                  target="_blank"
                                  rel="noopener noreferrer nofollow"
                                  class="link"
                                >
                                  {link.title || link.url}
                                </a>
                                <span class="text-muted-foreground font-mono">{link.host}</span>
                              </li>
                            {/each}
                          </ol>
                        </div>
                      {/if}
                    {/if}
                  </div>
                </details>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </Card.Content>
  </Card.Root>
</div>
