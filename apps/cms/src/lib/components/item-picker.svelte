<script lang="ts" module>
  /** An item as the picker shows it; `locale` is the language its name is in. */
  export interface PickedItem {
    id: string;
    name: string;
    locale: string;
    model: string;
    /** Status in the picker's language; null when the item has no version in it. */
    status: string | null;
  }
</script>

<script lang="ts">
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import XIcon from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { statusClass, statusText } from '#lib/pages.ts';

  // Picks catalog items by hand, in order: the related items of a catalog item or of a post,
  // and the items of a catalog list block. The chosen ones are a list that can be reordered;
  // "add" searches /catalog/picker. It must not render its own <form>: it sits inside the
  // form of an editor.
  let {
    id,
    label,
    hint,
    empty = m.catalog_item_related_empty(),
    value,
    known = $bindable(),
    locale,
    exceptId = '',
    max,
    invalid = false,
    onchange,
  }: {
    id: string;
    label: string;
    hint: string;
    /** What stands in place of the list while nothing is chosen. */
    empty?: string;
    /** Chosen item IDs, in order. */
    value: string[];
    /** Items the picker knows by ID, to show the chosen ones; results are added to it. */
    known: Record<string, PickedItem>;
    locale: string;
    /** The item being edited, which cannot relate to itself. */
    exceptId?: string;
    max: number;
    /** Whether the whole list failed, or which of its entries did. */
    invalid?: boolean | ((index: number) => boolean);
    onchange: (ids: string[]) => void;
  } = $props();

  let open = $state(false);
  let query = $state('');
  let results = $state<PickedItem[]>([]);
  let loading = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function search() {
    loading = true;
    const params =
      `locale=${encodeURIComponent(locale)}&q=${encodeURIComponent(query)}` +
      (exceptId ? `&except=${encodeURIComponent(exceptId)}` : '');
    try {
      const response = await fetch(`/catalog/picker?${params}`);
      const body = (await response.json()) as { items: PickedItem[] };
      results = body.items;
      for (const item of body.items) known[item.id] = item;
    } finally {
      loading = false;
    }
  }

  function toggle() {
    open = !open;
    if (open) void search();
  }

  function typed() {
    clearTimeout(timer);
    timer = setTimeout(() => void search(), 250);
  }

  function move(index: number, by: -1 | 1) {
    const to = index + by;
    if (to < 0 || to >= value.length) return;
    const next = [...value];
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item!);
    onchange(next);
  }
</script>

<div class="grid gap-2" role="group" aria-labelledby="{id}-label">
  <span id="{id}-label" class="text-sm font-medium">{label}</span>
  {#if value.length === 0}
    <p class="text-muted-foreground text-sm">{empty}</p>
  {:else}
    <ol class="grid gap-1" data-list={id}>
      {#each value as itemId, index (itemId)}
        {const item = $derived(known[itemId])}
        <li
          class={[
            'flex items-center gap-1 rounded-md border px-2 py-1 text-sm',
            { 'border-destructive': typeof invalid === 'function' ? invalid(index) : invalid },
          ]}
        >
          <span class="text-muted-foreground w-5 font-mono text-xs">{index + 1}</span>
          <span class="flex-1 truncate">
            {item?.name ?? m.catalog_item_related_missing()}
            {#if item?.model}
              <span class="text-muted-foreground font-mono text-xs">{item.model}</span>
            {/if}
            {#if item && item.locale !== locale}
              <span class="text-muted-foreground font-mono text-xs">({item.locale})</span>
            {/if}
          </span>
          {#if item}
            <span class="rounded px-1.5 py-0.5 text-xs {statusClass(item.status)}">
              {item.status ? statusText(item.status) : m.pages_status_missing()}
            </span>
          {/if}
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
            onclick={() => onchange(value.filter((v) => v !== itemId))}
          >
            <XIcon class="size-3.5" />
          </Button>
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
      aria-expanded={open}
      aria-controls="{id}-search"
      onclick={toggle}
    >
      <PlusIcon class="size-4" />
      {m.catalog_item_related_add()}
    </Button>
  </div>
  {#if open}
    <div id="{id}-search" class="grid gap-2 rounded-md border p-3">
      <Input
        type="search"
        placeholder={m.catalog_items_search()}
        aria-label={m.catalog_items_search()}
        bind:value={query}
        oninput={(event) => {
          // The picker's own search is no edit of the item.
          event.stopPropagation();
          typed();
        }}
        onchange={(event) => event.stopPropagation()}
        onkeydown={(event) => {
          // Enter would submit the item form around the picker.
          if (event.key === 'Enter') {
            event.preventDefault();
            void search();
          }
        }}
      />
      {#if loading && results.length === 0}
        <p class="text-muted-foreground text-sm">{m.blocks_posts_loading()}</p>
      {:else if results.length === 0}
        <p class="text-muted-foreground text-sm">{m.catalog_item_picker_no_results()}</p>
      {:else}
        <ul class="grid max-h-64 gap-1 overflow-y-auto">
          {#each results as item (item.id)}
            {const chosen = $derived(value.includes(item.id))}
            <li>
              <button
                type="button"
                class="hover:bg-muted flex w-full items-center gap-2 rounded px-2 py-1 text-start text-sm disabled:opacity-50"
                disabled={chosen || value.length >= max}
                onclick={() => onchange([...value, item.id])}
              >
                <span class="flex-1 truncate">
                  {item.name}
                  {#if item.model}
                    <span class="text-muted-foreground font-mono text-xs">{item.model}</span>
                  {/if}
                  {#if item.locale !== locale}
                    <span class="text-muted-foreground font-mono text-xs">({item.locale})</span>
                  {/if}
                </span>
                <span class="rounded px-1.5 py-0.5 text-xs {statusClass(item.status)}">
                  {item.status ? statusText(item.status) : m.pages_status_missing()}
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
  <p class="text-muted-foreground text-xs">{hint}</p>
</div>
