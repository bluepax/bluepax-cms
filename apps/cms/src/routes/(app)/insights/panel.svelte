<script lang="ts">
  // One panel of a dashboard: its name, where its data comes from, and its content. A panel
  // that is not built yet says so in its place (docs/adr/0055).
  import type { Snippet } from 'svelte';
  import * as Card from '#lib/components/ui/card/index.js';
  import type { InsightsPanel } from '#lib/insights.ts';
  import { m } from '#lib/paraglide/messages.js';

  let { panel, children }: { panel: InsightsPanel; children?: Snippet } = $props();

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const text = (kind: 'title' | 'about' | 'source') =>
    messages[`insights_panel_${panel.key.replaceAll('-', '_')}_${kind}`]?.() ?? panel.key;
</script>

<Card.Root class="min-w-0 scroll-mt-4" id="panel-{panel.key}" data-panel={panel.key}>
  <Card.Header>
    <Card.Title>{text('title')}</Card.Title>
    <Card.Description>
      {text('about')}
      <span class="block">{m.insights_source({ source: text('source') })}</span>
    </Card.Description>
  </Card.Header>
  <Card.Content class="grid grid-cols-1 gap-4">
    {#if panel.ready && children}
      {@render children()}
    {:else}
      <p
        class="text-muted-foreground rounded-md border border-dashed px-3 py-6 text-center text-sm"
        data-pending
      >
        {m.insights_panel_pending()}
      </p>
    {/if}
  </Card.Content>
</Card.Root>
