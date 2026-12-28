<script lang="ts">
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import FileIcon from '@lucide/svelte/icons/file';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import XIcon from '@lucide/svelte/icons/x';
  import type { Snippet } from 'svelte';
  import MediaDialog, { type PickedMedia } from '#lib/components/media-dialog.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // An ordered list of media items of a catalog item: the gallery (images) and the downloads
  // (any file, with a title per language that the parent renders through `extra`). It must not
  // render its own <form>: it sits inside the item editor's form.
  let {
    id,
    label,
    hint,
    addLabel,
    emptyText,
    kind,
    value,
    media = $bindable(),
    max,
    invalid = false,
    extra,
    onchange,
  }: {
    id: string;
    label: string;
    hint: string;
    addLabel: string;
    emptyText: string;
    kind?: string;
    /** Media IDs, in order. */
    value: string[];
    /** Media the editor knows by ID; picked ones are added. */
    media: Record<string, PickedMedia>;
    max: number;
    invalid?: boolean;
    extra?: Snippet<[string]>;
    onchange: (ids: string[]) => void;
  } = $props();

  let dialog = $state<MediaDialog>();

  function move(index: number, by: -1 | 1) {
    const to = index + by;
    if (to < 0 || to >= value.length) return;
    const next = [...value];
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item!);
    onchange(next);
  }

  function add(item: PickedMedia) {
    media[item.id] = item;
    if (!value.includes(item.id) && value.length < max) onchange([...value, item.id]);
  }
</script>

<div class="grid gap-2" role="group" aria-labelledby="{id}-label">
  <span id="{id}-label" class="text-sm font-medium">{label}</span>
  {#if value.length === 0}
    <p class="text-muted-foreground text-sm">{emptyText}</p>
  {:else}
    <ol class="grid gap-1" data-list={id}>
      {#each value as mediaId, index (mediaId)}
        {const item = $derived(media[mediaId])}
        <li
          class={[
            'flex flex-wrap items-center gap-2 rounded-md border px-2 py-1 text-sm',
            { 'border-destructive': invalid },
          ]}
        >
          <span class="text-muted-foreground w-5 font-mono text-xs">{index + 1}</span>
          <span
            class="bg-muted flex size-10 shrink-0 items-center justify-center overflow-hidden rounded border"
          >
            {#if item?.thumbUrl}
              <img src={item.thumbUrl} alt="" class="max-h-full max-w-full object-contain" />
            {:else}
              <FileIcon class="text-muted-foreground size-4" />
            {/if}
          </span>
          <a
            href="/media/{mediaId}"
            target="_blank"
            class="min-w-0 flex-1 truncate hover:underline"
          >
            {item?.name ?? mediaId}
          </a>
          {@render extra?.(mediaId)}
          <span class="flex">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-7"
              disabled={index === 0}
              aria-label={m.blocks_move_up()}
              onclick={() => move(index, -1)}
            >
              <ArrowUpIcon class="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-7"
              disabled={index === value.length - 1}
              aria-label={m.blocks_move_down()}
              onclick={() => move(index, 1)}
            >
              <ArrowDownIcon class="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-7"
              aria-label={m.posts_remove_item({ name: item?.name ?? '' })}
              onclick={() => onchange(value.filter((v) => v !== mediaId))}
            >
              <XIcon class="size-3.5" />
            </Button>
          </span>
        </li>
      {/each}
    </ol>
  {/if}
  <div>
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={value.length >= max}
      aria-invalid={invalid}
      onclick={() => dialog?.open()}
    >
      <PlusIcon class="size-4" />
      {addLabel}
    </Button>
  </div>
  <p class="text-muted-foreground text-xs">{hint}</p>
</div>

<MediaDialog bind:this={dialog} {id} title={label} {kind} selectedId={null} onselect={add} />
