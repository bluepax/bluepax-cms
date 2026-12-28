<script lang="ts">
  // Columns over a row of positions; see chart.svelte.
  import type { ComponentProps } from 'svelte';
  import Chart from './chart.svelte';

  let props: Omit<ComponentProps<typeof Chart>, 'type'> = $props();
</script>

<Chart type="column" {...props} />
