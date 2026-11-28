<script lang="ts">
  import SearchXIcon from '@lucide/svelte/icons/search-x';
  import ShieldXIcon from '@lucide/svelte/icons/shield-x';
  import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
  import type { Snippet } from 'svelte';
  import { errorKind, errorText } from '#lib/error-page.ts';
  import { m } from '#lib/paraglide/messages.js';

  // The body of both admin error pages: inside the admin shell and on its own.
  let {
    status,
    message,
    children,
  }: { status: number; message?: string | undefined; children?: Snippet } = $props();

  const text = $derived(errorText(status, message));
  const Icon = $derived.by(() => {
    switch (errorKind(status)) {
      case 'forbidden':
        return ShieldXIcon;
      case 'not_found':
        return SearchXIcon;
      default:
        return TriangleAlertIcon;
    }
  });
</script>

<svelte:head>
  <title>{text.title} · {m.app_name()}</title>
</svelte:head>

<section class="flex max-w-xl flex-col items-start gap-3" aria-labelledby="error-title">
  <Icon class="text-muted-foreground size-10" aria-hidden="true" />
  <p class="text-muted-foreground text-sm font-medium">{m.error_page_status({ status })}</p>
  <h1 id="error-title" class="text-2xl font-semibold">{text.title}</h1>
  <p class="text-muted-foreground">{text.description}</p>
  {#if children}
    <div class="mt-2 flex flex-wrap gap-2">{@render children()}</div>
  {/if}
</section>
