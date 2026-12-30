<script lang="ts">
  import { untrack } from 'svelte';
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import Trash2Icon from '@lucide/svelte/icons/trash-2';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // An ordered list of things a visitor chooses from — business types, the options of a field:
  // a key typed once, a name per content language and a switch. Rows are edited locally and
  // saved with the form around them, as `<name>Key`, `<name>Label.<language>`, `<name>Enabled`.
  let {
    name,
    items,
    languages,
    primary,
    max,
    keyPlaceholder,
    addLabel,
    emptyText,
    invalid,
  }: {
    name: string;
    items: { key: string; label: Record<string, string>; enabled: boolean }[];
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    max: number;
    keyPlaceholder: string;
    addLabel: string;
    emptyText: string;
    /** Whether `<index>.key` or `<index>.label.<language>` failed. */
    invalid: (field: string) => boolean;
  } = $props();

  /** Keys that are stored already cannot change: inquiries name them. */
  const stored = $derived(new Set(items.map((item) => item.key)));
  let rows = $state(
    untrack(() =>
      items.map((item) => ({
        id: crypto.randomUUID(),
        key: item.key,
        label: { ...item.label } as Record<string, string | undefined>,
        enabled: item.enabled,
        added: false,
      })),
    ),
  );
  const fixed = (row: { key: string; added: boolean }) => !row.added && stored.has(row.key);

  function move(index: number, by: number) {
    const [row] = rows.splice(index, 1);
    if (row) rows.splice(index + by, 0, row);
  }
</script>

{#each rows as row, index (row.id)}
  <fieldset class="grid gap-3 border-b pb-5" data-ai-group>
    <div class="flex flex-wrap items-end gap-2">
      <label class="grid min-w-48 flex-1 gap-1 text-sm">
        <span class="font-medium">{m.inquiries_key()}</span>
        <Input
          name="{name}Key"
          class="font-mono {fixed(row) ? 'bg-muted' : ''}"
          maxlength={40}
          required
          readonly={fixed(row)}
          pattern="[a-z][a-z0-9\-]*"
          placeholder={keyPlaceholder}
          autocapitalize="none"
          spellcheck={false}
          bind:value={row.key}
          aria-invalid={invalid(`${index}.key`)}
        />
      </label>
      <Button
        type="button"
        variant="outline"
        size="icon"
        disabled={index === 0}
        aria-label={m.inquiries_move_up()}
        onclick={() => move(index, -1)}
      >
        <ArrowUpIcon class="size-4" />
      </Button>
      <Button
        type="button"
        variant="outline"
        size="icon"
        disabled={index === rows.length - 1}
        aria-label={m.inquiries_move_down()}
        onclick={() => move(index, 1)}
      >
        <ArrowDownIcon class="size-4" />
      </Button>
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={m.inquiries_remove()}
        onclick={() => rows.splice(index, 1)}
      >
        <Trash2Icon class="size-4" />
      </Button>
    </div>
    {#each languages as language (language.code)}
      <div class="flex items-start gap-2">
        <span class="text-muted-foreground w-16 shrink-0 pt-2 font-mono text-xs">
          {language.code}{language.code === primary ? ' *' : ''}
        </span>
        <Input
          name="{name}Label.{language.code}"
          data-ai-fill="label"
          aria-label="{m.inquiries_name()} ({language.code})"
          dir={language.dir}
          lang={language.code}
          maxlength={200}
          required={language.code === primary}
          bind:value={row.label[language.code]}
          aria-invalid={invalid(`${index}.label.${language.code}`)}
        />
      </div>
    {/each}
    <label class="flex items-center gap-2 text-sm">
      <input type="checkbox" bind:checked={row.enabled} />
      {m.inquiries_offered()}
    </label>
    <input type="hidden" name="{name}Enabled" value={row.enabled ? '1' : '0'} />
  </fieldset>
{:else}
  <p class="text-muted-foreground text-sm">{emptyText}</p>
{/each}
<div>
  <Button
    type="button"
    variant="outline"
    disabled={rows.length >= max}
    onclick={() =>
      rows.push({ id: crypto.randomUUID(), key: '', label: {}, enabled: true, added: true })}
  >
    <PlusIcon class="size-4" />
    {addLabel}
  </Button>
</div>
