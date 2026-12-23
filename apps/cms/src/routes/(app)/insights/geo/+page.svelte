<script lang="ts">
  import { panelsOf } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import Panel from '../panel.svelte';
</script>

<svelte:head>
  <title>{m.insights_tab_geo()} · {m.nav_insights()} · {m.app_name()}</title>
</svelte:head>

<div class="grid grid-cols-1 gap-6 xl:grid-cols-2">
  {#each panelsOf('geo') as panel (panel.key)}
    <Panel {panel} />
  {/each}
</div>
