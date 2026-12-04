<script lang="ts">
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.seo_files()} · {m.app_name()}</title>
</svelte:head>

<div class="grid max-w-4xl gap-6">
  <p class="text-muted-foreground text-sm">{m.seo_files_intro()}</p>
  <Card.Root>
    <Card.Header>
      <Card.Title class="font-mono">llms.txt</Card.Title>
      <Card.Description>{m.seo_llms_hint({ url: `${data.baseUrl}/llms.txt` })}</Card.Description>
    </Card.Header>
    <Card.Content>
      <pre
        class="bg-muted max-h-[32rem] overflow-auto rounded p-3 font-mono text-xs whitespace-pre-wrap"
        data-testid="llms-preview">{data.llms}</pre>
    </Card.Content>
  </Card.Root>
  <Card.Root>
    <Card.Header>
      <Card.Title class="font-mono">robots.txt</Card.Title>
      <Card.Description>
        {m.seo_robots_preview_hint({ url: `${data.baseUrl}/robots.txt` })}
      </Card.Description>
    </Card.Header>
    <Card.Content>
      <pre
        class="bg-muted overflow-auto rounded p-3 font-mono text-xs whitespace-pre-wrap"
        data-testid="robots-preview">{data.robots}</pre>
    </Card.Content>
  </Card.Root>
</div>
