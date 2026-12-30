<script lang="ts">
  // The one question of lib/confirm.svelte.ts. A native modal dialog keeps the focus inside, and
  // Escape answers no.
  import { answer, confirmation, type Question } from '#lib/confirm.svelte.ts';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';

  let dialog = $state<HTMLDialogElement>();
  // The words stay while the dialog fades out, and then go: nothing on the page keeps saying them.
  let last = $state<Question | null>(null);
  const shown = $derived(confirmation.question ?? last);

  // The words are on the page by the time this runs, so the dialog finds its first button.
  $effect(() => {
    const { question } = confirmation;
    if (question) {
      last = question;
      if (!dialog?.open) dialog?.showModal();
      return;
    }
    if (dialog?.open) dialog.close();
    const timer = setTimeout(() => (last = null), 200);
    return () => clearTimeout(timer);
  });
</script>

<!-- `onclose` also comes after an answer: by then nothing waits for one any more. -->
<dialog
  bind:this={dialog}
  role="alertdialog"
  aria-labelledby="confirm-text"
  data-testid="confirm"
  class="modal bg-popover text-popover-foreground m-auto w-[min(26rem,calc(100vw-2rem))] rounded-xl border p-5 shadow-xl"
  onclose={() => {
    if (confirmation.question) answer(false);
  }}
>
  {#if shown}
    <p id="confirm-text" class="text-sm leading-relaxed whitespace-pre-line">{shown.text}</p>
    <div class="mt-5 flex flex-wrap justify-end gap-2">
      <!-- First, so that it has the focus: Enter by reflex changes nothing. -->
      <Button variant="outline" onclick={() => answer(false)}>{m.cancel()}</Button>
      <Button
        class={shown.danger
          ? 'bg-destructive hover:bg-[color-mix(in_oklch,var(--destructive),black_14%)]'
          : ''}
        data-testid="confirm-yes"
        onclick={() => answer(true)}
      >
        {shown.action}
      </Button>
    </div>
  {/if}
</dialog>
