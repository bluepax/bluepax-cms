<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { selectClass } from '#lib/ui.ts';

  // The fields of a redirect entry, shared by the new and edit pages.
  let {
    values,
    invalid,
  }: {
    values: { from: string; to: string; status: string };
    invalid: (field: string) => boolean;
  } = $props();
  // svelte-ignore state_referenced_locally
  let status = $state(values.status);
</script>

<div class="grid gap-2">
  <Label for="from">{m.seo_redirect_from()}</Label>
  <Input
    id="from"
    name="from"
    value={values.from}
    placeholder="/old-page"
    class="font-mono"
    required
    aria-invalid={invalid('from')}
  />
  <p class="text-muted-foreground text-xs">{m.seo_redirect_from_hint()}</p>
</div>
<div class="grid gap-2">
  <Label for="status">{m.seo_redirect_status()}</Label>
  <select id="status" name="status" class="{selectClass} max-w-72" bind:value={status}>
    <option value="301">{m.seo_status_301()}</option>
    <option value="410">{m.seo_status_410()}</option>
  </select>
</div>
{#if status === '301'}
  <div class="grid gap-2">
    <Label for="to">{m.seo_redirect_to()}</Label>
    <Input
      id="to"
      name="to"
      value={values.to}
      placeholder="/en/new-page"
      class="font-mono"
      required
      aria-invalid={invalid('to')}
    />
    <p class="text-muted-foreground text-xs">{m.seo_redirect_to_hint()}</p>
  </div>
{:else}
  <input type="hidden" name="to" value="" />
  <p class="text-muted-foreground text-sm">{m.seo_status_410_hint()}</p>
{/if}
