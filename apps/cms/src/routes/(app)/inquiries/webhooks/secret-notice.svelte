<script lang="ts">
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // A signing secret made just now: shown in this response only, never again.
  let { secret }: { secret: string } = $props();
  let copied = $state(false);
  async function copy() {
    await navigator.clipboard.writeText(secret);
    copied = true;
  }
</script>

<Alert.Root class="max-w-3xl">
  <Alert.Title>{m.inquiries_webhook_secret_created()}</Alert.Title>
  <Alert.Description class="flex flex-wrap items-center gap-2">
    <code class="bg-muted rounded px-2 py-1 font-mono text-xs break-all" data-testid="push-secret">
      {secret}
    </code>
    <Button type="button" variant="outline" size="sm" onclick={copy}>
      {copied ? m.api_copied() : m.api_copy()}
    </Button>
  </Alert.Description>
</Alert.Root>
