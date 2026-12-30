<script lang="ts">
  import type { AiBriefStatus } from '#lib/ai.ts';
  import { m } from '#lib/paraglide/messages.js';

  // Where a writing record stands, as a status mark (chapter 14, "生成草稿").
  let { status, ready = false }: { status: AiBriefStatus; ready?: boolean } = $props();

  const tone = $derived(
    {
      draft: 'tone-info',
      queued: 'tone-warning',
      running: 'tone-warning',
      failed: 'tone-danger',
      done: 'tone-success',
    }[status],
  );
  const text = $derived(
    {
      draft: ready ? m.ai_brief_status_draft_ready() : m.ai_brief_status_draft(),
      queued: m.ai_brief_status_queued(),
      running: m.ai_brief_status_running(),
      failed: m.ai_brief_status_failed(),
      done: m.ai_brief_status_done(),
    }[status],
  );
</script>

<span class="status {tone}" data-testid="ai-brief-status" data-status={status}>{text}</span>
