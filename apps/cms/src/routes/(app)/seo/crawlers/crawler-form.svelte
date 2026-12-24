<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { selectClass, textareaClass } from '#lib/ui.ts';

  // The fields of a crawler an admin adds, shared by the new and edit pages (docs/adr/0057).
  let {
    values,
    invalid,
  }: {
    values: {
      token: string;
      operator: string;
      uaMatch: string;
      verifyMethod: string;
      verifySource: string;
      verifyDomains: string[];
      blocked: boolean;
      tracked: boolean;
    };
    invalid: (field: string) => boolean;
  } = $props();
  // svelte-ignore state_referenced_locally
  let method = $state(values.verifyMethod);
</script>

<div class="grid gap-2">
  <Label for="token">{m.seo_crawler_name()}</Label>
  <Input
    id="token"
    name="token"
    value={values.token}
    placeholder="ExampleBot"
    class="max-w-80 font-mono"
    maxlength={100}
    required
    aria-invalid={invalid('token')}
  />
  <p class="text-muted-foreground text-xs">{m.seo_crawler_name_hint()}</p>
</div>
<div class="grid gap-2">
  <Label for="operator">{m.seo_crawler_operator()}</Label>
  <Input
    id="operator"
    name="operator"
    value={values.operator}
    class="max-w-80"
    maxlength={100}
    aria-invalid={invalid('operator')}
  />
</div>
<div class="grid gap-2">
  <Label for="uaMatch">{m.seo_crawler_ua_match()}</Label>
  <Input
    id="uaMatch"
    name="uaMatch"
    value={values.uaMatch}
    placeholder="ExampleBot"
    class="max-w-80 font-mono"
    maxlength={100}
    aria-invalid={invalid('uaMatch')}
  />
  <p class="text-muted-foreground text-xs">{m.seo_crawler_ua_match_hint()}</p>
</div>
<div class="grid gap-2">
  <Label for="verifyMethod">{m.seo_crawler_verification()}</Label>
  <select id="verifyMethod" name="verifyMethod" class="{selectClass} max-w-80" bind:value={method}>
    <option value="none">{m.seo_crawler_verify_none()}</option>
    <option value="ip-ranges">{m.seo_crawler_verify_ranges()}</option>
    <option value="reverse-dns">{m.seo_crawler_verify_dns()}</option>
  </select>
</div>
{#if method === 'ip-ranges'}
  <div class="grid gap-2">
    <Label for="verifySource">{m.seo_crawler_source()}</Label>
    <Input
      id="verifySource"
      name="verifySource"
      type="url"
      value={values.verifySource}
      placeholder="https://example.com/bot-ranges.json"
      class="font-mono"
      maxlength={500}
      required
      aria-invalid={invalid('verifySource')}
    />
    <p class="text-muted-foreground text-xs">{m.seo_crawler_source_hint()}</p>
  </div>
{:else if method === 'reverse-dns'}
  <div class="grid gap-2">
    <Label for="verifyDomains">{m.seo_crawler_domains()}</Label>
    <textarea
      id="verifyDomains"
      name="verifyDomains"
      class="{textareaClass} min-h-20 max-w-80 font-mono text-xs"
      placeholder=".crawl.example.com"
      required
      aria-invalid={invalid('verifyDomains')}
      value={values.verifyDomains.join('\n')}></textarea>
    <p class="text-muted-foreground text-xs">{m.seo_crawler_domains_hint()}</p>
  </div>
{:else}
  <p class="text-muted-foreground text-sm">{m.seo_crawler_verify_none_hint()}</p>
{/if}
<label class="flex items-center gap-2 text-sm">
  <input type="checkbox" name="tracked" defaultChecked={values.tracked} />
  {m.seo_crawler_tracked_label()}
</label>
<label class="flex items-center gap-2 text-sm">
  <input type="checkbox" name="blocked" defaultChecked={values.blocked} />
  {m.seo_crawler_blocked_label()}
</label>
