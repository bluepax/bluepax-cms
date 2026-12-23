<script lang="ts">
  // Lines over a row of positions; see chart.svelte.
  import type { ComponentProps } from 'svelte';
  import Chart from './chart.svelte';

  let props: Omit<ComponentProps<typeof Chart>, 'type'> = $props();
</script>

<Chart type="line" {...props} />
