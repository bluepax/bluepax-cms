<script lang="ts">
  import { panelsOf } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';
  import AiReferrals from '../ai-referrals.svelte';
  import Citations from '../citations.svelte';
  import ContentReport from '../content-report.svelte';
  import CrawlerReport from '../crawler-report.svelte';
  import Panel from '../panel.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.insights_tab_geo()} · {m.nav_insights()} · {m.app_name()}</title>
</svelte:head>

<div class="grid grid-cols-1 gap-6 xl:grid-cols-2">
  {#each panelsOf('geo') as panel (panel.key)}
    {#if panel.key === 'content-readiness'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <ContentReport report={data.content} panel="readiness" scan={form?.scan} />
        </Panel>
      </div>
    {:else if panel.key === 'ai-crawlers'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <CrawlerReport report={data.crawlers} visits={data.visits} list={data.crawlerList} />
        </Panel>
      </div>
    {:else if panel.key === 'ai-referrals'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <AiReferrals report={data.aiReferrals} settings={data.sourceSettings} />
        </Panel>
      </div>
    {:else if panel.key === 'citations'}
      <div class="xl:col-span-2">
        <Panel {panel}>
          <Citations report={data.citations} settings={data.sourceSettings} topics={data.topics} />
        </Panel>
      </div>
    {:else}
      <Panel {panel} />
    {/if}
  {/each}
</div>
