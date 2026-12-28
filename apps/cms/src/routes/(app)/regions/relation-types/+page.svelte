<script lang="ts">
  import { untrack } from 'svelte';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import Trash2Icon from '@lucide/svelte/icons/trash-2';
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { regionsReason } from '#lib/regions.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  // The relation types offices choose from: a key and a name per content language. Rows are
  // edited locally and saved together; the fields of row N fail as `relationTypes.N.…`.
  let { data, form }: PageProps = $props();
  const MAX = 50;
  let rows = $state(
    untrack(() =>
      data.relationTypes.map((type) => ({
        id: crypto.randomUUID(),
        key: type.key,
        label: type.label,
      })),
    ),
  );
  const bad = $derived(failedFields(form, 'relationTypes'));
</script>

<svelte:head>
  <title>{m.regions_relation_types()} · {m.app_name()}</title>
</svelte:head>

<a href="/regions" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.regions_title()}
</a>
<Notice {form} reasonText={regionsReason} />

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.regions_relation_types()}</Card.Title>
      <Card.Description>{m.regions_relation_types_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#each rows as row, index (row.id)}
        <fieldset class="grid gap-3 rounded-md border p-4">
          <div class="flex items-end gap-2">
            <label class="grid flex-1 gap-1 text-sm">
              <span class="font-medium">{m.regions_relation_key()}</span>
              <Input
                name="key"
                class="font-mono"
                maxlength={40}
                required
                pattern="[a-z][a-z0-9-]*"
                placeholder="distributor"
                bind:value={row.key}
                aria-invalid={bad(`relationTypes.${index}.key`)}
              />
            </label>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={m.regions_relation_remove()}
              onclick={() => rows.splice(index, 1)}
            >
              <Trash2Icon class="size-4" />
            </Button>
          </div>
          {#each data.languages as language (language.code)}
            <div class="flex items-start gap-2">
              <span class="text-muted-foreground w-16 shrink-0 pt-2 font-mono text-xs">
                {language.code}{language.code === data.primaryLanguage ? ' *' : ''}
              </span>
              <Input
                name="label.{language.code}"
                aria-label="{m.regions_relation_label()} ({language.code})"
                dir={language.dir}
                lang={language.code}
                maxlength={100}
                required={language.code === data.primaryLanguage}
                value={row.label[language.code] ?? ''}
                aria-invalid={bad(`relationTypes.${index}.label.${language.code}`)}
              />
            </div>
          {/each}
        </fieldset>
      {:else}
        <p class="text-muted-foreground text-sm">{m.regions_relation_none()}</p>
      {/each}
      <p class="text-muted-foreground text-xs">{m.regions_relation_key_hint()}</p>
      <div class="flex gap-2">
        <Button type="submit">{m.save()}</Button>
        <Button
          type="button"
          variant="outline"
          disabled={rows.length >= MAX}
          onclick={() => rows.push({ id: crypto.randomUUID(), key: '', label: {} })}
        >
          <PlusIcon class="size-4" />
          {m.regions_relation_add()}
        </Button>
      </div>
    </Card.Content>
  </Card.Root>
</form>
