<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import { translationErrorText } from '#lib/ai-content.ts';
  import { planFill, type AiFillKind, type FillTarget } from '#lib/ai-fill.ts';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { getToasts } from '#lib/toasts.svelte.ts';
  import { selectClass } from '#lib/ui.ts';

  // "用 AI 翻译" of a form whose texts take effect when saved (chapter 14, "名称的翻译";
  // docs/adr/0080). It fills the empty inputs marked `data-ai-fill` of the form it sits in and
  // saves nothing. The source of an input is either the input of the primary language in the
  // same `data-ai-group` (forms that show every language), or its own `data-ai-source` (forms
  // that show one language; the page gives the saved text of the language chosen here).
  // Translations are written the way typing writes them — a value and an `input` event — so
  // whatever the form does on input still happens. Shown only with `ai.use` and the module on.
  let {
    kind,
    primary = page.data.contentPrimary as string,
    from = $bindable(''),
    sources,
    hint,
    compact = false,
    class: className = '',
  }: {
    kind: AiFillKind;
    /** The source language of forms that show every language: the primary one. */
    primary?: string;
    /** The source language chosen, for forms that show one language. */
    from?: string;
    /** The languages to choose the source from; given by forms that show one language. */
    sources?: string[];
    /** Another explanation than the usual one. */
    hint?: string;
    /** One of many on a page: no explanation beside the button. */
    compact?: boolean;
    class?: string;
  } = $props();

  type Field = HTMLInputElement | HTMLTextAreaElement;

  const toasts = getToasts();
  const enabled = $derived(page.data.aiFill === true && (!sources || sources.length > 0));
  let root = $state<HTMLElement | null>(null);
  let busy = $state(false);
  let pending = $state(0);

  $effect(() => {
    if (sources && !sources.includes(from)) {
      from = sources.includes(primary) ? primary : (sources[0] ?? '');
    }
  });

  const scope = (): HTMLElement =>
    root?.closest<HTMLElement>('[data-ai-scope]') ?? root?.closest('form') ?? document.body;
  const marked = () => scope().querySelectorAll<Field>('[data-ai-filled]');

  function unmark(field: Field) {
    delete field.dataset.aiFilled;
    field.removeAttribute('title');
  }
  function clear() {
    for (const field of marked()) unmark(field);
    pending = 0;
  }

  // A person changing a filled input has looked at it: its mark goes.
  $effect(() => {
    if (!enabled || !root) return;
    const within = scope();
    const typed = (event: Event) => {
      const field = event.target as Field;
      if (event.isTrusted && field.dataset?.aiFilled !== undefined) {
        unmark(field);
        pending = marked().length;
      }
    };
    within.addEventListener('input', typed);
    return () => within.removeEventListener('input', typed);
  });
  // Saved: nothing is unsaved any more. A save that failed keeps the marks.
  let seen: unknown = page.form;
  $effect(() => {
    const result: unknown = page.form;
    if (result === seen) return;
    seen = result;
    if (page.status < 400) clear();
  });
  afterNavigate(() => {
    pending = root ? marked().length : 0;
  });

  function targets(): FillTarget<Field>[] {
    const found: FillTarget<Field>[] = [];
    for (const field of scope().querySelectorAll<Field>('[data-ai-fill]')) {
      // Only empty inputs are filled; what a person wrote stays.
      if (field.disabled || field.readOnly || field.value.trim() !== '') continue;
      let source = field.dataset.aiSource;
      if (source === undefined) {
        if (field.lang === primary) continue;
        const origin = [
          ...(field
            .closest('[data-ai-group]')
            ?.querySelectorAll<Field>(`[data-ai-fill="${field.dataset.aiFill}"]`) ?? []),
        ].find((other) => other.lang === primary);
        source = origin?.value ?? '';
      }
      found.push({
        element: field,
        to: field.lang,
        source,
        max: field.maxLength > 0 ? field.maxLength : 0,
        lines: field instanceof HTMLTextAreaElement,
      });
    }
    return found;
  }

  function write(field: Field, text: string): boolean {
    // Typed into while the model answered: the person's text wins.
    if (field.value.trim() !== '' || !field.isConnected) return false;
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dataset.aiFilled = '';
    field.title = m.ai_fill_mark();
    return true;
  }

  async function ask(to: string, batch: FillTarget<Field>[]): Promise<string[] | string> {
    try {
      const response = await fetch('/ai/fill', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind,
          from: sources ? from : primary,
          to,
          fields: batch.map((t) => ({ text: t.source, max: t.max, lines: t.lines })),
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        texts?: unknown;
        error?: unknown;
      } | null;
      if (response.ok && Array.isArray(body?.texts) && body.texts.length === batch.length) {
        return body.texts.map(String);
      }
      return typeof body?.error === 'string' ? body.error : `http_${response.status}`;
    } catch {
      return 'unreachable_cms';
    }
  }

  const reason = (code: string) =>
    code.startsWith('http_') || code === 'unreachable_cms' || code === 'invalid'
      ? m.ai_fill_error_request()
      : translationErrorText(code);

  async function run() {
    if (busy) return;
    const plan = planFill(targets());
    if (plan.copies.length === 0 && plan.calls.length === 0) {
      toasts.show({ error: false, text: m.ai_fill_nothing() });
      return;
    }
    busy = true;
    let count = 0;
    const failures: string[] = [];
    try {
      for (const copy of plan.copies) {
        if (write(copy.element, copy.source.trim())) count++;
      }
      // One language after the other: a language that fails gets nothing, the others go on.
      for (const call of plan.calls) {
        const answers: string[][] = [];
        let failed: string | null = null;
        for (const batch of call.batches) {
          const answer = await ask(call.to, batch);
          if (typeof answer === 'string') {
            failed = answer;
            break;
          }
          answers.push(answer);
        }
        if (failed !== null) {
          failures.push(m.ai_fill_failed({ locale: call.to, reason: reason(failed) }));
          continue;
        }
        call.batches.forEach((batch, i) =>
          batch.forEach((target, j) => {
            if (write(target.element, answers[i]![j]!)) count++;
          }),
        );
      }
    } finally {
      busy = false;
      pending = marked().length;
    }
    if (failures.length > 0) {
      toasts.show({
        error: true,
        text: count > 0 ? [m.ai_fill_done({ count }), ...failures] : failures,
      });
    } else {
      toasts.show({ error: false, text: m.ai_fill_done({ count }) });
    }
  }
</script>

{#if enabled}
  <div
    bind:this={root}
    class={['flex flex-wrap items-center gap-x-3 gap-y-2 text-sm', className]}
    data-testid="ai-fill"
  >
    {#if sources}
      <label class="flex items-center gap-2">
        <span class="text-muted-foreground">{m.ai_fill_from()}</span>
        <!-- Choosing the source is no edit of the form it sits in. -->
        <select
          class="{selectClass} w-auto font-mono"
          bind:value={from}
          disabled={busy}
          oninput={(event) => event.stopPropagation()}
          onchange={(event) => event.stopPropagation()}
        >
          {#each sources as code (code)}
            <option value={code}>{code}</option>
          {/each}
        </select>
      </label>
    {/if}
    <Button type="button" variant="outline" size="sm" disabled={busy} onclick={run}>
      {busy ? m.ai_fill_busy() : m.ai_translate_start()}
    </Button>
    {#if pending > 0}
      <p class="text-warning-text min-w-0" role="status" data-testid="ai-fill-pending">
        {m.ai_fill_pending({ count: pending })}
      </p>
    {:else if !compact}
      <p class="text-muted-foreground min-w-0 text-xs">
        {hint ?? (sources ? m.ai_fill_hint_one() : m.ai_fill_hint_all({ locale: primary }))}
      </p>
    {/if}
  </div>
{/if}
