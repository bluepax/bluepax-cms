<script lang="ts">
  // Where the admin's floating messages show (docs/adr/0067). It comes after the page in the
  // layout: on the server the page has announced its result by the time this renders.
  import { onNavigate } from '$app/navigation';
  import { onMount } from 'svelte';
  import { m } from '#lib/paraglide/messages.js';
  import type { Toasts } from '#lib/toasts.svelte.ts';
  import ToastItem from './toast-item.svelte';

  let { toasts }: { toasts: Toasts } = $props();

  const failures = $derived(toasts.items.filter((item) => item.error));
  const successes = $derived(toasts.items.filter((item) => !item.error));

  onMount(() => {
    toasts.live = true;
  });
  // Before the next page announces its own.
  onNavigate(({ from, to }) => {
    if (from?.url.pathname !== to?.url.pathname) toasts.dropFailures();
  });

  // Closing from the keyboard goes back to where one was, not to the top of the page.
  let before: HTMLElement | null = null;
  function rememberFocus(event: FocusEvent & { currentTarget: HTMLElement }) {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !event.currentTarget.contains(from)) before = from;
  }
  function close(id: number) {
    const held = !!document.activeElement?.closest('[data-toasts]');
    toasts.dismiss(id);
    if (held && before?.isConnected) before.focus({ preventScroll: true });
  }

  // Escape closes the newest one, unless the key already meant something to the page.
  function onkeydown(event: KeyboardEvent) {
    const newest = toasts.items[0];
    if (event.key !== 'Escape' || event.defaultPrevented || !newest) return;
    if (document.querySelector('dialog[open], :popover-open')) return;
    close(newest.id);
  }
</script>

<svelte:window {onkeydown} />

<svelte:head>
  <!-- Without JavaScript nobody could close them: they stand above the page instead. -->
  <noscript>
    <style>
      [data-toasts][data-toasts] {
        position: static;
        order: -1;
        margin-top: 1rem;
      }
      [data-toasts] button {
        display: none;
      }
    </style>
  </noscript>
</svelte:head>

<!-- Both live regions are always there, so that screen readers announce what is added. The
     latest result comes first: a failure ends with the next result, so it is always the newest. -->
<section
  class="pointer-events-none fixed inset-x-0 top-(--toast-top) z-50 mx-auto w-[calc(100%-2rem)] max-w-sm xl:max-w-md"
  aria-label={m.toasts_label()}
  data-toasts
  onfocusin={rememberFocus}
>
  <div role="alert" aria-atomic="false">
    {#each failures as toast (toast.id)}
      <div class="mb-2"><ToastItem {toast} onclose={() => close(toast.id)} /></div>
    {/each}
  </div>
  <div role="status" aria-atomic="false">
    {#each successes as toast (toast.id)}
      <div class="mb-2"><ToastItem {toast} onclose={() => close(toast.id)} /></div>
    {/each}
  </div>
</section>
