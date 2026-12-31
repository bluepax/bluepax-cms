<script lang="ts">
  // What AI writing and translation used (chapter 14, "AI 供应商": 调用与费用; docs/adr/0074):
  // the monthly limit, this month's estimated cost, the totals per model and the call records.
  import { enhance } from '$app/forms';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { aiCostText } from '#lib/ai.ts';
  import { formatUsd } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, formatDate, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'ai-limit'));
  const usage = $derived(data.usage);

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const purpose = (key: string) => messages[`ai_purpose_${key}`]?.() ?? key;
  const callError = (code: string | null) =>
    code ? (messages[`ai_call_error_${code}`]?.() ?? code) : '';
  const number = (value: number) => value.toLocaleString('en-US');
  const cost = (micros: number, priced: boolean) =>
    priced ? `US$${aiCostText(micros)}` : m.ai_model_unpriced();
  const texts = $derived({ 'ai-limit': m.ai_limit_saved() });
</script>

<svelte:head>
  <title>{m.ai_tab_usage()} · {m.nav_ai()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} {texts} />

<div class="grid max-w-4xl grid-cols-1 gap-6">
  <Card.Root data-testid="ai-month">
    <Card.Header>
      <Card.Title>{m.ai_month({ month: usage.month })}</Card.Title>
      <Card.Description>{m.ai_month_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-6 text-sm">
      <p data-testid="ai-month-cost">
        {#if usage.limitMicros === null}
          {m.ai_cost_no_limit({ spent: aiCostText(usage.spentMicros + usage.reservedMicros) })}
        {:else}
          {m.ai_cost_of({
            spent: aiCostText(usage.spentMicros + usage.reservedMicros),
            limit: formatUsd(usage.limitMicros),
          })}
        {/if}
      </p>
      {#if usage.capped}
        <p class="text-destructive" role="alert" data-testid="ai-capped">{m.ai_capped()}</p>
      {/if}

      <form method="POST" action="?/limit" {@attach enhance(keepValues)} class="grid gap-3">
        <div class="grid gap-1.5">
          <Label for="aiLimit">{m.ai_limit()}</Label>
          <Input
            id="aiLimit"
            name="monthlyLimit"
            inputmode="decimal"
            autocomplete="off"
            class="max-w-xs font-mono"
            placeholder="50"
            aria-invalid={bad('monthlyLimit')}
            value={data.monthlyLimit === null ? '' : String(data.monthlyLimit)}
          />
          {#if bad('monthlyLimit')}
            <p class="text-destructive text-sm" role="alert">
              {m.ai_limit_invalid({ max: String(data.limitMax) })}
            </p>
          {/if}
          <p class="text-muted-foreground text-xs">{m.ai_limit_hint()}</p>
        </div>
        <div><Button type="submit">{m.ai_limit_save()}</Button></div>
      </form>

      {#if usage.models.length > 0}
        <div class="overflow-x-auto border-t pt-6">
          <table class="w-full text-left text-sm" data-testid="ai-models">
            <thead>
              <tr class="text-muted-foreground border-b">
                <th scope="col" class="py-1.5 pr-3 text-xs font-medium">{m.ai_col_model()}</th>
                <th
                  scope="col"
                  class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                >
                  {m.ai_col_calls()}
                </th>
                <th
                  scope="col"
                  class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                >
                  {m.ai_col_input()}
                </th>
                <th
                  scope="col"
                  class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                >
                  {m.ai_col_output()}
                </th>
                <th scope="col" class="py-1.5 text-right text-xs font-medium whitespace-nowrap">
                  {m.ai_col_cost()}
                </th>
              </tr>
            </thead>
            <tbody>
              {#each usage.models as row (`${row.providerName}\n${row.model}`)}
                <tr class="border-b last:border-0">
                  <td class="py-1.5 pr-3 whitespace-nowrap">
                    {row.providerName}
                    <span class="text-muted-foreground ml-1 font-mono text-xs">{row.model}</span>
                  </td>
                  <td class="py-1.5 pr-3 whitespace-nowrap text-right tabular-nums">
                    {number(row.calls)}
                    {#if row.failed > 0}
                      <span class="text-muted-foreground text-xs">
                        {m.ai_calls_failed({ count: String(row.failed) })}
                      </span>
                    {/if}
                  </td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{number(row.inputTokens)}</td>
                  <td class="py-1.5 pr-3 text-right tabular-nums">{number(row.outputTokens)}</td>
                  <td class="py-1.5 text-right whitespace-nowrap tabular-nums">
                    {cost(row.costMicros, row.priced)}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      <p class="text-muted-foreground text-xs">{m.ai_cost_note()}</p>
    </Card.Content>
  </Card.Root>

  <Card.Root data-testid="ai-calls">
    <Card.Header>
      <Card.Title>{m.ai_calls()}</Card.Title>
      <Card.Description>{m.ai_calls_hint({ days: String(data.keepDays) })}</Card.Description>
    </Card.Header>
    <Card.Content class="text-sm">
      {#if usage.calls.length === 0}
        <p class="text-muted-foreground" data-testid="ai-calls-empty">{m.ai_calls_none()}</p>
      {:else}
        <div class="overflow-x-auto">
          <table class="w-full text-left text-sm">
            <thead>
              <tr class="text-muted-foreground border-b">
                <th scope="col" class="py-1.5 pr-3 text-xs font-medium whitespace-nowrap">
                  {m.ai_col_time()}
                </th>
                <th scope="col" class="py-1.5 pr-3 text-xs font-medium whitespace-nowrap">
                  {m.ai_col_purpose()}
                </th>
                <th scope="col" class="py-1.5 pr-3 text-xs font-medium">{m.ai_col_model()}</th>
                <th
                  scope="col"
                  class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                >
                  {m.ai_col_tokens()}
                </th>
                <th
                  scope="col"
                  class="py-1.5 pr-3 text-right text-xs font-medium whitespace-nowrap"
                >
                  {m.ai_col_cost()}
                </th>
                <th scope="col" class="py-1.5 text-xs font-medium whitespace-nowrap">
                  {m.ai_col_result()}
                </th>
              </tr>
            </thead>
            <tbody>
              {#each usage.calls as call (call.id)}
                <tr class="border-b align-top last:border-0" data-call={call.purpose}>
                  <td class="py-1.5 pr-3 whitespace-nowrap">{formatDate(call.startedAt)}</td>
                  <td class="py-1.5 pr-3 whitespace-nowrap">
                    {purpose(call.purpose)}
                    {#if call.actor}
                      <span class="text-muted-foreground block text-xs">{call.actor}</span>
                    {/if}
                  </td>
                  <td class="py-1.5 pr-3 whitespace-nowrap">
                    {call.providerName}
                    <span class="text-muted-foreground block font-mono text-xs">
                      {call.model}
                    </span>
                  </td>
                  <td class="py-1.5 pr-3 text-right whitespace-nowrap tabular-nums">
                    {number(call.inputTokens)} / {number(call.outputTokens)}
                  </td>
                  <td class="py-1.5 pr-3 text-right whitespace-nowrap tabular-nums">
                    {cost(call.costMicros, call.priced)}
                  </td>
                  <td class="py-1.5">
                    <Badge
                      variant={call.status === 'ok'
                        ? 'success'
                        : call.status === 'failed'
                          ? 'destructive'
                          : 'neutral'}
                      data-call-status={call.status}
                    >
                      {messages[`ai_call_${call.status}`]?.() ?? call.status}
                    </Badge>
                    {#if call.error}
                      <span class="text-muted-foreground block text-xs">
                        {callError(call.error)}
                      </span>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if usage.more}
          <p class="text-muted-foreground mt-3 text-xs">
            {m.ai_calls_more({ count: String(usage.calls.length) })}
          </p>
        {/if}
      {/if}
    </Card.Content>
  </Card.Root>
</div>
