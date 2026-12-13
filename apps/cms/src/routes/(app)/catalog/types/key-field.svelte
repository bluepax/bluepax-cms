<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // The key of a catalog type, spec, option or brand: typed once, shown but fixed afterwards.
  let {
    id = 'key',
    value,
    invalid = false,
  }: {
    id?: string;
    /** The stored key; leave out for a new record. */ value?: string;
    invalid?: boolean;
  } = $props();
</script>

<div class="grid max-w-sm gap-2">
  <Label for={id}>{m.catalog_dict_key()}</Label>
  {#if value === undefined}
    <Input
      {id}
      name="key"
      class="font-mono"
      required
      maxlength={40}
      pattern="[a-z][a-z0-9\-]*"
      autocapitalize="none"
      spellcheck={false}
      aria-invalid={invalid}
    />
    <p class="text-muted-foreground text-xs">{m.catalog_dict_key_hint()}</p>
  {:else}
    <Input {id} class="font-mono" {value} disabled />
  {/if}
</div>
