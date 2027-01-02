<script lang="ts">
  // One writing record (chapter 14, "写作", "生成草稿", "生成失败"; docs/adr/0076): where its
  // draft stands, then its brief. While a draft is queued or being written the page asks again
  // every few seconds, so the result shows without a reload.
  import { enhance } from '$app/forms';
  import { invalidate } from '$app/navigation';
  import BackLink from '#lib/components/back-link.svelte';
  import { AI_ERRORS } from '#lib/ai.ts';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import BriefStatus from '../brief-status.svelte';
  import BriefForm from './brief-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const brief = $derived(data.brief);
  const busy = $derived(brief.status === 'queued' || brief.status === 'running');

  const messages = m as unknown as Record<string, ((p?: object) => string) | undefined>;
  /** Why a call or a draft failed, in words. */
  const reasonOf = (code: string | null | undefined) =>
    (code &&
      messages[
        (AI_ERRORS as readonly string[]).includes(code)
          ? `ai_call_error_${code}`
          : `ai_draft_error_${code}`
      ]?.()) ||
    m.ai_draft_error_interrupted();
  const errorText = (code: string) =>
    code === 'ai_brief_ai_failed'
      ? m.ai_brief_error_ai_failed({
          reason: reasonOf((form as { reason?: string } | null)?.reason),
        })
      : (messages[code.replace(/^ai_brief_/, 'ai_brief_error_')]?.() ?? m.settings_invalid());
  const texts = $derived({
    'ai-brief': m.ai_brief_saved(),
    'ai-outline': m.ai_brief_outline_done(),
    'ai-draft-queued': m.ai_brief_queued(),
    'ai-draft-cancelled': m.ai_brief_cancelled(),
    'ai-brief-copied': m.ai_brief_copied(),
  });
  const invalid = $derived(failedFields(form, 'ai-brief'));

  $effect(() => {
    if (!busy) return;
    const timer = setInterval(() => void invalidate('ai:brief'), 3000);
    return () => clearInterval(timer);
  });
</script>

<svelte:head>
  <title>{brief.topic} · {m.ai_tab_writing()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} arrived={data.copied && 'ai-brief-copied'} {texts} {errorText} />

<div class="grid max-w-4xl grid-cols-1 gap-6">
  <div class="grid gap-2">
    <BackLink href="/ai/writing" label={m.ai_brief_back()} />
    <div class="flex flex-wrap items-center gap-3">
      <h2 class="min-w-0 text-lg font-medium break-words" dir="auto">{brief.topic}</h2>
      <BriefStatus status={brief.status} ready={brief.outline.trim() !== ''} />
    </div>
    {#if brief.origin.kind !== 'manual'}
      <p class="text-muted-foreground text-xs" data-testid="ai-brief-origin">
        {[
          brief.origin.kind === 'opportunity'
            ? m.ai_writing_from_opportunity()
            : m.ai_writing_from_question(),
          ...(brief.origin.text ? [m.ai_writing_from_text({ text: brief.origin.text })] : []),
        ].join(' · ')}
      </p>
    {/if}
  </div>

  {#if data.modelMissing && brief.status !== 'done'}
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

  {#if busy}
    <div
      class="border-warning/40 bg-warning/10 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm"
      role="status"
      data-testid="ai-brief-progress"
    >
      <p class="min-w-0 flex-1">
        {brief.status === 'queued' ? m.ai_brief_queued_notice() : m.ai_brief_running_notice()}
        {#if brief.requestedByName}
          <span class="text-muted-foreground">
            {m.ai_brief_requested_by({ name: brief.requestedByName })}
          </span>
        {/if}
      </p>
      <form method="POST" action="?/cancel" {@attach enhance()}>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          data-confirm={m.ai_brief_cancel_confirm()}
        >
          {m.ai_brief_cancel()}
        </Button>
      </form>
    </div>
  {:else if brief.status === 'failed'}
    <div
      class="border-destructive/40 bg-destructive/10 grid gap-1 rounded-md border p-3 text-sm"
      role="alert"
      data-testid="ai-brief-failed"
    >
      <p>{m.ai_brief_failed_notice({ reason: reasonOf(brief.error) })}</p>
      <p class="text-muted-foreground text-xs">{m.ai_brief_failed_hint()}</p>
    </div>
  {:else if brief.status === 'done'}
    <div
      class="border-success/40 bg-success/10 grid gap-2 rounded-md border p-3 text-sm"
      role="status"
      data-testid="ai-brief-done"
    >
      {#if data.post}
        <p>{m.ai_brief_done_notice()}</p>
        {#if data.can.posts}
          <p>
            <a
              href="/posts/{data.post.id}?locale={encodeURIComponent(brief.locale)}"
              class="link font-medium"
              data-testid="ai-brief-post"
            >
              {data.post.title}
            </a>
          </p>
        {:else}
          <p class="font-medium">{data.post.title}</p>
        {/if}
      {:else}
        <p>{m.ai_brief_done_gone()}</p>
      {/if}
      <p class="text-muted-foreground text-xs">{m.ai_brief_done_hint()}</p>
      {#if brief.altSuggestions.length > 0}
        <div>
          <h3 class="text-xs font-medium">{m.ai_brief_alts()}</h3>
          <ul class="text-muted-foreground mt-1 list-disc ps-5 text-xs">
            {#each brief.altSuggestions as suggestion (suggestion)}
              <li>{suggestion}</li>
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  {/if}

  {#key `${brief.id}:${brief.status}:${new Date(brief.updatedAt).getTime()}`}
    <BriefForm
      {brief}
      known={data.known}
      languages={data.languages}
      limits={data.limits}
      catalog={data.catalog}
      canGenerate={data.can.posts}
      canPick={data.can.posts}
      {invalid}
    />
  {/key}

  {#if !busy}
    <div class="flex flex-wrap gap-3 border-t pt-4" data-testid="ai-brief-more">
      <form method="POST" action="?/copy" {@attach enhance()}>
        <Button type="submit" variant="outline" size="sm">{m.ai_brief_copy()}</Button>
      </form>
      <form method="POST" action="?/remove" {@attach enhance()}>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          data-confirm={m.ai_writing_remove_confirm({ topic: brief.topic })}
        >
          {m.ai_brief_remove()}
        </Button>
      </form>
    </div>
  {/if}
</div>
