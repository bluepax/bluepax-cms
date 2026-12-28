<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'verification'));
  const engines = [
    { key: 'google', label: m.seo_engine_google() },
    { key: 'bing', label: m.seo_engine_bing() },
    { key: 'baidu', label: m.seo_engine_baidu() },
    { key: 'yandex', label: m.seo_engine_yandex() },
  ] as const;
  // The saved tags and one empty row, up to the limit.
  const rows = $derived(
    [...data.verification.others, { name: '', content: '' }].slice(0, data.maxOthers),
  );
</script>

<svelte:head>
  <title>{m.seo_verification()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} />

<form method="POST" action="?/verification" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.seo_verification()}</Card.Title>
      <Card.Description>{m.seo_verification_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#each engines as engine (engine.key)}
        <div class="grid gap-2">
          <Label for={engine.key}>{engine.label}</Label>
          <Input
            id={engine.key}
            name={engine.key}
            value={data.verification[engine.key]}
            class="font-mono"
            aria-invalid={bad(engine.key)}
          />
          <p class="text-muted-foreground font-mono text-xs">
            &lt;meta name="{data.engines[engine.key]}" content="…"&gt;
          </p>
        </div>
      {/each}
      <fieldset class="grid gap-2">
        <legend class="mb-1 text-sm font-medium">{m.seo_verification_others()}</legend>
        <p class="text-muted-foreground text-xs">{m.seo_verification_others_hint()}</p>
        {#each rows as row, i (i)}
          <div class="grid gap-2 sm:grid-cols-2">
            <Input
              name="others.{i}.name"
              value={row.name}
              placeholder="p:domain_verify"
              class="font-mono"
              aria-label={m.seo_verification_name()}
              aria-invalid={bad(`others.${i}.name`)}
            />
            <Input
              name="others.{i}.content"
              value={row.content}
              class="font-mono"
              aria-label={m.seo_verification_content()}
              aria-invalid={bad(`others.${i}.content`)}
            />
          </div>
        {/each}
        {#if rows.some((_, i) => bad(`others.${i}.name`))}
          <p class="text-destructive text-sm" role="alert">{m.seo_verification_name_invalid()}</p>
        {/if}
      </fieldset>
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
