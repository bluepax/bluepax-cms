<script lang="ts">
  // AI writing (chapter 14, "写作"; docs/adr/0076): the form a new topic starts from and the
  // writing records everyone who may use AI shares.
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, formatDate, keepValuesInPlace, selectClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import BriefStatus from './brief-status.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const messages = m as unknown as Record<string, ((p?: object) => string) | undefined>;
  const errorText = (code: string) =>
    messages[code.replace(/^ai_brief_/, 'ai_brief_error_')]?.() ?? m.settings_invalid();
  const texts = $derived({ 'ai-brief-removed': m.ai_writing_removed() });
  const invalid = $derived(failedFields(form, 'ai-brief'));
  const full = $derived(data.briefs.length >= data.limits.briefs);
  const typed = $derived((form as { topic?: string } | null)?.topic ?? data.start.topic);
  const fromText = (kind: string) =>
    kind === 'opportunity'
      ? m.ai_writing_from_opportunity()
      : kind === 'question'
        ? m.ai_writing_from_question()
        : null;
</script>

<svelte:head>
  <title>{m.ai_tab_writing()} · {m.nav_ai()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} arrived={data.removed && 'ai-brief-removed'} {texts} {errorText} />

<div class="grid max-w-5xl grid-cols-1 gap-6">
  {#if data.modelMissing}
    <p
      class="border-warning/40 bg-warning/10 rounded-md border p-3 text-sm"
      role="status"
      data-testid="ai-writing-model-missing"
    >
      {m.ai_writing_model_missing()}
      {#if data.can.manage}
        <a href="/ai" class="link">{m.ai_writing_model_missing_admin()}</a>
      {:else}
        {m.ai_writing_model_missing_ask()}
      {/if}
    </p>
  {/if}

  <Card.Root id="new" data-testid="ai-writing-new">
    <Card.Header>
      <Card.Title>{m.ai_writing_new_title()}</Card.Title>
      <Card.Description>{m.ai_writing_new_hint()}</Card.Description>
    </Card.Header>
    <Card.Content>
      {#if full}
        <p class="text-muted-foreground text-sm" data-testid="ai-writing-full">
          {m.ai_writing_full({ max: String(data.limits.briefs) })}
        </p>
      {:else}
        <form
          method="POST"
          action="?/create"
          {@attach enhance(keepValuesInPlace)}
          class="grid gap-4"
        >
          <input type="hidden" name="from" value={data.start.from} />
          <input type="hidden" name="fromText" value={data.start.topic} />
          <div class="grid gap-1.5">
            <Label for="brief-topic">{m.ai_writing_topic()}</Label>
            <Input
              id="brief-topic"
              name="topic"
              required
              maxlength={data.limits.topicLength}
              autocomplete="off"
              value={typed}
              aria-invalid={invalid('topic') || undefined}
            />
            <p class="text-muted-foreground text-xs">
              {m.ai_writing_topic_hint({ max: String(data.limits.topicLength) })}
              {#if fromText(data.start.from) && data.start.topic}
                <span data-testid="ai-writing-from">
                  {fromText(data.start.from)}{data.start.from === 'opportunity'
                    ? m.ai_writing_from_keywords({ text: data.start.topic })
                    : ''}
                </span>
              {/if}
            </p>
          </div>
          <div class="flex flex-wrap items-end gap-3">
            <div class="grid gap-1.5">
              <Label for="brief-locale">{m.ai_writing_language()}</Label>
              <select id="brief-locale" name="locale" class="{selectClass} w-48">
                {#each data.languages as code (code)}
                  <option value={code} selected={code === data.primary}>
                    {code}{code === data.primary ? ` (${m.pages_primary()})` : ''}
                  </option>
                {/each}
              </select>
            </div>
            <Button type="submit">{m.ai_writing_start()}</Button>
          </div>
        </form>
      {/if}
    </Card.Content>
  </Card.Root>

  <Card.Root data-testid="ai-writing-records">
    <Card.Header>
      <Card.Title>{m.ai_writing_title()}</Card.Title>
      <Card.Description>
        {m.ai_writing_hint({ max: String(data.limits.briefs) })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid grid-cols-1">
      {#if data.briefs.length === 0}
        <p class="text-muted-foreground text-sm" data-testid="ai-writing-empty">
          {m.ai_writing_empty()}
        </p>
      {:else}
        <div class="overflow-x-auto rounded-md border">
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head>{m.ai_writing_col_topic()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_language()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_status()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_by()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_updated()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_actions()}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each data.briefs as brief (brief.id)}
                {const busy = $derived(brief.status === 'queued' || brief.status === 'running')}
                <Table.Row data-testid="ai-writing-record">
                  <Table.Cell class="max-w-80 min-w-48">
                    <a
                      href="/ai/writing/{brief.id}"
                      class="block truncate font-medium hover:underline"
                      dir="auto"
                    >
                      {brief.topic}
                    </a>
                    {#if fromText(brief.origin.kind)}
                      <span class="text-muted-foreground block text-xs">
                        {fromText(brief.origin.kind)}
                      </span>
                    {/if}
                  </Table.Cell>
                  <Table.Cell class="font-mono text-xs">{brief.locale}</Table.Cell>
                  <Table.Cell>
                    <div class="grid justify-items-start gap-0.5">
                      <BriefStatus status={brief.status} ready={brief.hasOutline} />
                      {#if brief.status === 'done'}
                        {#if brief.postId && data.can.posts}
                          <a
                            href="/posts/{brief.postId}?locale={encodeURIComponent(brief.locale)}"
                            class="link text-xs whitespace-nowrap"
                          >
                            {m.ai_writing_open_post()}
                          </a>
                        {:else if !brief.postId}
                          <span class="text-muted-foreground text-xs whitespace-nowrap">
                            {m.ai_writing_post_gone()}
                          </span>
                        {/if}
                      {/if}
                    </div>
                  </Table.Cell>
                  <Table.Cell class="whitespace-nowrap">{brief.createdByName ?? '—'}</Table.Cell>
                  <Table.Cell class="text-muted-foreground whitespace-nowrap">
                    {formatDate(brief.updatedAt)}
                  </Table.Cell>
                  <Table.Cell>
                    <form method="POST" action="?/remove" {@attach enhance()}>
                      <input type="hidden" name="id" value={brief.id} />
                      <Button
                        type="submit"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        aria-label={m.ai_writing_remove_named({ topic: brief.topic })}
                        data-confirm={m.ai_writing_remove_confirm({ topic: brief.topic })}
                      >
                        {m.ai_writing_remove()}
                      </Button>
                    </form>
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </Card.Content>
  </Card.Root>
</div>
