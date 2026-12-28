<script lang="ts">
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import XIcon from '@lucide/svelte/icons/x';
  import { m } from '#lib/paraglide/messages.js';
  import { RESULT_DETAILS_ID, TOAST_MS, type Toast } from '#lib/toasts.svelte.ts';

  let { toast, onclose }: { toast: Toast; onclose: () => void } = $props();

  let hovered = $state(false);
  let focused = $state(false);
  const Icon = $derived(toast.error ? CircleAlertIcon : CircleCheckIcon);

  // A success leaves by itself, but not while someone points at it or is on its button.
  $effect(() => {
    if (toast.error || hovered || focused) return;
    const timer = setTimeout(onclose, TOAST_MS);
    return () => clearTimeout(timer);
  });

  function showDetails() {
    const details = document.getElementById(RESULT_DETAILS_ID);
    details?.scrollIntoView({ block: 'center' });
    details?.focus({ preventScroll: true });
  }
</script>

<div
  class={[
    'bg-card text-card-foreground pointer-events-auto flex items-start gap-2.5 rounded-lg border py-2 ps-4 pe-2 text-sm shadow-lg',
    'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-2',
    { 'border-destructive/50 text-destructive': toast.error },
  ]}
  data-testid="toast"
  data-error={toast.error ? '' : undefined}
  role="presentation"
  onpointerenter={() => (hovered = true)}
  onpointerleave={() => (hovered = false)}
  onfocusin={() => (focused = true)}
  onfocusout={() => (focused = false)}
>
  <Icon class={['mt-1.5 size-4 shrink-0', { 'text-green-700': !toast.error }]} aria-hidden="true" />
  <div class="min-w-0 flex-1 py-1 wrap-anywhere" data-testid="toast-text">
    {#each toast.lines as line, i (i)}<p>{line}</p>{/each}
  </div>
  {#if toast.details}
    <button
      type="button"
      class="focus-visible:ring-ring/50 shrink-0 rounded-md px-1 py-1 underline underline-offset-4 outline-none focus-visible:ring-3"
      onclick={showDetails}
    >
      {m.toast_details()}
    </button>
  {/if}
  <button
    type="button"
    class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/50 shrink-0 rounded-md p-1.5 outline-none focus-visible:ring-3"
    aria-label={m.toast_close()}
    onclick={onclose}
  >
    <XIcon class="size-4" aria-hidden="true" />
  </button>
</div>
