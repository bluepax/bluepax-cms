<script lang="ts">
  // For toasts.test.ts: a page with a `Notice` inside a layout, as in the admin.
  import type { ComponentProps } from 'svelte';
  import { provideToasts } from '#lib/toasts.svelte.ts';
  import Notice from '../../../routes/(app)/settings/notice.svelte';
  import Toasts from './toasts.svelte';

  let props: ComponentProps<typeof Notice> = $props();
  const toasts = provideToasts();
</script>

<Notice {...props} />
<Toasts {toasts} />
