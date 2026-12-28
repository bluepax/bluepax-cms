<script lang="ts">
  // What a floating message is too small for: the lines of a refused import, the places that
  // still use something. It stays on the page to work from; the toast leads here.
  import type { Snippet } from 'svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { RESULT_DETAILS_ID } from '#lib/toasts.svelte.ts';

  let {
    title,
    error = true,
    class: className = '',
    children,
  }: { title?: string; error?: boolean; class?: string; children: Snippet } = $props();
</script>

<!-- Not a live region: the toast has announced the result. -->
<Alert.Root
  id={RESULT_DETAILS_ID}
  tabindex={-1}
  variant={error ? 'destructive' : 'default'}
  class={className}
  role="group"
  aria-labelledby={title ? `${RESULT_DETAILS_ID}-title` : undefined}
>
  {#if title}<Alert.Title id="{RESULT_DETAILS_ID}-title">{title}</Alert.Title>{/if}
  <Alert.Description>{@render children()}</Alert.Description>
</Alert.Root>
