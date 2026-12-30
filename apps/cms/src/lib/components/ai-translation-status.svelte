<script lang="ts">
  import { m } from '#lib/paraglide/messages.js';

  // Where a translation record stands, as a status mark (chapter 14, "翻译").
  let {
    status,
    done = 0,
    total = 0,
  }: { status: 'queued' | 'running' | 'failed' | 'done'; done?: number; total?: number } = $props();

  const tone = $derived(
    {
      queued: 'tone-warning',
      running: 'tone-warning',
      failed: 'tone-danger',
      done: 'tone-success',
    }[status],
  );
  const text = $derived(
    {
      queued: m.ai_translation_status_queued(),
      running:
        total > 1
          ? m.ai_translation_status_running_part({ done: String(done), total: String(total) })
          : m.ai_translation_status_running(),
      failed: m.ai_translation_status_failed(),
      done: m.ai_translation_status_done(),
    }[status],
  );
</script>

<span class="status {tone}" data-testid="ai-translation-status" data-status={status}>{text}</span>
