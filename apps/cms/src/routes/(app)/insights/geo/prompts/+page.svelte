<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { GEO_ENGINE_INFO } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import type { LatestResult } from '#lib/server/modules/insights/geo-report.ts';
  import Notice from '../../../settings/notice.svelte';
  import type { PageProps } from './$types';
  import { promptErrorText } from './texts.ts';

  let { data, form }: PageProps = $props();

  const texts = $derived({ 'prompt-added': m.insights_geo_prompt_added() });
  // After a question was deleted on its own page.
  const removed = $derived(page.url.searchParams.has('removed') && !form);
  const full = $derived(data.prompts.length >= data.max);
  const verdict = (result: LatestResult) =>
    result.error
      ? m.insights_geo_result_failed()
      : result.cited
        ? m.insights_geo_result_cited()
        : result.mentioned
          ? m.insights_geo_result_mentioned()
          : m.insights_geo_result_absent();
  const th = 'py-2 pr-3 font-normal whitespace-nowrap';
</script>

<svelte:head>
  <title>{m.insights_geo_prompts()} · {m.nav_insights()} · {m.app_name()}</title>
</svelte:head>

<a href="/insights/geo" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.insights_panel_citations_title()}
</a>

<Notice
  form={removed ? { saved: 'prompt-removed' } : form}
  texts={{ ...texts, 'prompt-removed': m.insights_geo_prompt_removed() }}
  errorText={promptErrorText}
/>

<div class="grid max-w-4xl grid-cols-1 gap-6">
  <Card.Root class="min-w-0">
    <Card.Header>
      <Card.Title>{m.insights_geo_prompts()}</Card.Title>
      <Card.Description>
        {m.insights_geo_prompts_hint({ max: String(data.max), length: String(data.length) })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid grid-cols-1 gap-6">
      <form method="POST" action="?/add" {@attach enhance()} class="grid gap-2">
        <Label for="promptText">{m.insights_geo_prompt_new()}</Label>
        <div class="flex flex-wrap gap-2">
          <Input
            id="promptText"
            name="text"
            required
            maxlength={data.length}
            autocomplete="off"
            disabled={full}
            class="max-w-xl min-w-0 flex-1 basis-64"
            placeholder={m.insights_geo_prompt_placeholder()}
          />
          <Button type="submit" disabled={full}>{m.insights_geo_prompt_add()}</Button>
        </div>
        <p class="text-muted-foreground text-xs" data-testid="prompt-count">
          {m.insights_geo_prompt_count({
            count: String(data.prompts.length),
            max: String(data.max),
          })}
        </p>
      </form>

      {#if data.prompts.length === 0}
        <p class="text-muted-foreground text-sm" data-testid="prompts-empty">
          {m.insights_geo_prompts_empty()}
        </p>
      {:else}
        <div class="overflow-x-auto">
          <table class="w-full text-left text-sm" data-testid="prompts">
            <thead>
              <tr class="text-muted-foreground border-b">
                <th scope="col" class="{th} w-full min-w-56">{m.insights_geo_prompt()}</th>
                <th scope="col" class={th}>{m.insights_geo_prompt_state()}</th>
                <th scope="col" class="py-2 font-normal whitespace-nowrap">
                  {m.insights_geo_prompt_latest()}
                </th>
              </tr>
            </thead>
            <tbody>
              {#each data.prompts as prompt (prompt.id)}
                <tr class="border-b align-top last:border-0">
                  <td class="py-2 pr-3">
                    <a
                      href="/insights/geo/prompts/{prompt.id}"
                      class="underline underline-offset-4"
                    >
                      {prompt.text}
                    </a>
                  </td>
                  <td class="py-2 pr-3 whitespace-nowrap" data-enabled={prompt.enabled}>
                    <Badge variant={prompt.enabled ? 'default' : 'secondary'}>
                      {prompt.enabled
                        ? m.insights_geo_prompt_active()
                        : m.insights_geo_prompt_paused()}
                    </Badge>
                  </td>
                  <td class="min-w-48 py-2 text-xs">
                    {#if prompt.latest.length === 0}
                      <span class="text-muted-foreground">{m.insights_geo_prompt_unasked()}</span>
                    {:else}
                      <ul class="grid gap-0.5">
                        {#each prompt.latest as result (result.engine)}
                          <li class="whitespace-nowrap">
                            <span class="text-muted-foreground">
                              {GEO_ENGINE_INFO[result.engine].name}:
                            </span>
                            {verdict(result)}
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      {#if data.engines.length === 0}
        <p class="text-muted-foreground text-xs">{m.insights_geo_prompts_no_engine()}</p>
      {/if}
    </Card.Content>
  </Card.Root>
</div>
