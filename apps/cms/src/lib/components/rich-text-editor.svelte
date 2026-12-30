<script lang="ts" module>
  import { Extension, Node, type JSONContent } from '@tiptap/core';
  import type { Node as ProseNode } from '@tiptap/pm/model';
  import { Plugin, PluginKey } from '@tiptap/pm/state';
  import { Decoration, DecorationSet } from '@tiptap/pm/view';

  /** URL of a media item for the editor's preview; the stored node only keeps the media ID. */
  export type ResolveMedia = (mediaId: string) => string | null;

  // Images are media items: the node stores the media ID, and the preview URL is looked up.
  // Pasted <img> tags from elsewhere are not turned into images.
  const MediaImage = Node.create<{ resolve: ResolveMedia }>({
    name: 'image',
    group: 'block',
    atom: true,
    draggable: true,
    addOptions() {
      return { resolve: () => null };
    },
    addAttributes() {
      return { mediaId: { default: null } };
    },
    parseHTML() {
      return [
        {
          tag: 'img[data-media-id]',
          getAttrs: (element) => ({ mediaId: element.getAttribute('data-media-id') }),
        },
      ];
    },
    renderHTML({ node }) {
      const mediaId = String(node.attrs.mediaId ?? '');
      return [
        'img',
        {
          'data-media-id': mediaId,
          src: this.options.resolve(mediaId) ?? '',
          alt: '',
          class: 'max-h-64 rounded border',
        },
      ];
    },
  });

  // A catalog item card (docs/adr/0040): a block of its own that stores the item's ID only;
  // the name shown here is looked up. It is in no group, so it fits only where the document
  // lists it: at the top level, never inside a list, a quote or a table.
  const CatalogItemCard = Node.create<{ describe: (itemId: string) => string }>({
    name: 'catalogItem',
    atom: true,
    selectable: true,
    draggable: true,
    addOptions() {
      return { describe: () => '' };
    },
    addAttributes() {
      return { itemId: { default: null } };
    },
    parseHTML() {
      return [
        {
          tag: 'div[data-catalog-item]',
          getAttrs: (element) => ({ itemId: element.getAttribute('data-catalog-item') }),
        },
      ];
    },
    renderHTML({ node }) {
      const itemId = String(node.attrs.itemId ?? '');
      return [
        'div',
        {
          'data-catalog-item': itemId,
          class: 'bg-muted my-2 rounded border px-3 py-2 text-sm font-medium',
        },
        this.options.describe(itemId),
      ];
    },
  });

  /** The document: blocks, and catalog item cards between them. */
  const CardDocument = Node.create({
    name: 'doc',
    topNode: true,
    content: '(block | catalogItem)+',
  });

  /** Places of a paragraph's or heading's text to mark, by character. */
  export type FlagText = (text: string) => { start: number; end: number }[];

  const flagsKey = new PluginKey('flags');

  // Marks places in the text for whoever edits it (an AI draft's figures that have no source,
  // docs/adr/0077). They are decorations of the view: never part of the document, so nothing
  // of them is saved, published or delivered.
  const Flags = Extension.create<{ flag: () => FlagText | undefined; title: string }>({
    name: 'flags',
    addOptions() {
      return { flag: () => undefined, title: '' };
    },
    addProseMirrorPlugins() {
      const { flag, title } = this.options;
      const build = (doc: ProseNode) => {
        const find = flag();
        if (!find) return DecorationSet.empty;
        const marks: Decoration[] = [];
        doc.descendants((node, pos) => {
          if (!node.isTextblock) return true;
          // One character per inline node that is not text, as positions count them.
          const text = node.textBetween(0, node.content.size, undefined, '\ufffc');
          for (const { start, end } of find(text)) {
            marks.push(
              Decoration.inline(pos + 1 + start, pos + 1 + end, { class: 'flagged', title }),
            );
          }
          return false;
        });
        return DecorationSet.create(doc, marks);
      };
      // Built anew only when the document or what to look for changed. No state of the plugin
      // and no transaction: a transaction on load would let other plugins tidy the document
      // and so count as an edit nobody made.
      let last: { doc: ProseNode; find: FlagText | undefined; set: DecorationSet } | undefined;
      return [
        new Plugin({
          key: flagsKey,
          props: {
            decorations: (state) => {
              const find = flag();
              if (!last || last.doc !== state.doc || last.find !== find) {
                last = { doc: state.doc, find, set: build(state.doc) };
              }
              return last.set;
            },
          },
        }),
      ];
    },
  });

  /** As many cards as a document may hold (RICH_TEXT_MAX_CARDS of @bluepax/cms-blocks). */
  const MAX_CARDS = 24;
</script>

<script lang="ts">
  // The links module only, so the block schemas (and Zod) stay out of the browser bundle.
  import { isLinkUrl } from '@bluepax/cms-blocks/links';
  import { Editor } from '@tiptap/core';
  import { TableKit } from '@tiptap/extension-table';
  import StarterKit from '@tiptap/starter-kit';
  import { onMount, untrack } from 'svelte';
  import { m } from '#lib/paraglide/messages.js';
  import { statusClass, statusText } from '#lib/pages.ts';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from './ui/input/index.js';
  import type { PickedItem } from './item-picker.svelte';
  import MediaDialog, { type PickedMedia } from './media-dialog.svelte';

  // Rich text with semantic elements only (docs/spec/README.md chapter 6): H2–H4, paragraphs,
  // lists, tables, quotes, images and links, plus strong and emphasis. No colours, fonts,
  // alignment or HTML; the document is stored as JSON (docs/adr/0009). With `cards` it can
  // also hold catalog item cards, picked from /catalog/picker (docs/adr/0040).
  let {
    id,
    label,
    value,
    dir = 'ltr',
    lang,
    invalid = false,
    resolve,
    cards = false,
    flag,
    flagTitle = '',
    items = $bindable({}),
    onchange,
    onmedia,
  }: {
    id: string;
    label: string;
    value: JSONContent;
    dir?: 'ltr' | 'rtl';
    lang?: string;
    invalid?: boolean;
    resolve: ResolveMedia;
    /** Whether catalog item cards can be inserted (the catalog module is on). */
    cards?: boolean;
    /** Places to mark in the text while it is edited; they are shown, never saved. */
    flag?: FlagText;
    /** What a marked place says when pointed at. */
    flagTitle?: string;
    /** Catalog items the editor knows by ID, to name the cards; picked ones are added. */
    items?: Record<string, PickedItem>;
    onchange: (value: JSONContent) => void;
    /** A media item was inserted, so the caller can show it elsewhere too. */
    onmedia?: (item: PickedMedia) => void;
  } = $props();

  let element = $state<HTMLDivElement>();
  let editor = $state<Editor>();
  let dialog = $state<MediaDialog>();
  // Bumped on every transaction so the toolbar's active states update.
  let revision = $state(0);

  /** What a card shows in the editor: the item's name and model. */
  function describeItem(itemId: string): string {
    const item = items[itemId];
    if (!item) return m.rich_text_card_unknown();
    return m.rich_text_card_of({ name: item.model ? `${item.name} · ${item.model}` : item.name });
  }

  onMount(() => {
    const instance = new Editor({
      element: element!,
      content: value,
      extensions: [
        CardDocument,
        CatalogItemCard.configure({ describe: describeItem }),
        StarterKit.configure({
          document: false,
          heading: { levels: [2, 3, 4] },
          code: false,
          codeBlock: false,
          horizontalRule: false,
          strike: false,
          underline: false,
          link: {
            openOnClick: false,
            autolink: true,
            defaultProtocol: 'https',
            isAllowedUri: (url) => isLinkUrl(url),
            HTMLAttributes: { rel: null, target: null },
          },
        }),
        TableKit.configure({ table: { resizable: false } }),
        MediaImage.configure({ resolve: (mediaId) => resolve(mediaId) }),
        Flags.configure({ flag: () => flag, title: flagTitle }),
      ],
      editorProps: {
        attributes: {
          id: `${id}-content`,
          class: 'rich-text min-h-32 px-3 py-2 outline-none',
          'aria-labelledby': `${id}-label`,
          'aria-multiline': 'true',
          role: 'textbox',
          dir,
          ...(lang && { lang }),
        },
      },
      onUpdate: ({ editor: e }) => onchange(e.getJSON()),
      onTransaction: () => {
        revision++;
      },
    });
    editor = instance;
    return () => instance.destroy();
  });

  // What is marked follows the caller: with a new `flag` the view reads its decorations again.
  // The state stays the same, so this is no transaction and no change of the document.
  $effect(() => {
    void flag;
    const view = editor?.view;
    if (view) untrack(() => view.updateState(view.state));
  });

  const isActive = (name: string, attrs?: Record<string, unknown>) => {
    void revision;
    return editor?.isActive(name, attrs) ?? false;
  };
  const can = (check: (e: Editor) => boolean) => {
    void revision;
    return editor ? check(editor) : false;
  };
  const chain = () => editor!.chain().focus();

  const blockType = $derived.by(() => {
    void revision;
    for (const level of [2, 3, 4]) if (isActive('heading', { level })) return `h${level}`;
    return 'p';
  });

  function setBlockType(type: string) {
    if (type === 'p') chain().setParagraph().run();
    else
      chain()
        .setHeading({ level: Number(type.slice(1)) as 2 | 3 | 4 })
        .run();
  }

  // The address of a link: one line under the toolbar, as for the cards.
  let linking = $state(false);
  let href = $state('');
  let hrefInvalid = $state(false);

  function toggleLink() {
    linking = !linking;
    picking = false;
    hrefInvalid = false;
    href = (editor?.getAttributes('link').href as string | undefined) ?? '';
  }

  function applyLink() {
    const address = href.trim();
    hrefInvalid = address !== '' && !isLinkUrl(address);
    if (hrefInvalid) return;
    const range = chain().extendMarkRange('link');
    (address === '' ? range.unsetLink() : range.setLink({ href: address })).run();
    linking = false;
  }

  function insertImage(item: PickedMedia) {
    onmedia?.(item);
    chain()
      .insertContent({ type: 'image', attrs: { mediaId: item.id } })
      .run();
  }

  // The card picker: a search of /catalog/picker under the toolbar.
  let picking = $state(false);
  let query = $state('');
  let results = $state<PickedItem[]>([]);
  let loading = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cardCount = $derived.by(() => {
    void revision;
    let count = 0;
    editor?.state.doc.forEach((node) => {
      if (node.type.name === 'catalogItem') count++;
    });
    return count;
  });

  async function searchItems() {
    loading = true;
    try {
      const response = await fetch(
        `/catalog/picker?locale=${encodeURIComponent(lang ?? '')}&q=${encodeURIComponent(query)}`,
      );
      results = ((await response.json()) as { items: PickedItem[] }).items;
    } finally {
      loading = false;
    }
  }

  function togglePicker() {
    picking = !picking;
    linking = false;
    if (picking) void searchItems();
  }

  /** Puts the card after the top-level block the cursor is in: cards never sit inside one. */
  function insertCard(item: PickedItem) {
    items[item.id] = item;
    const from = editor!.state.selection.$from;
    const at = from.depth === 0 ? from.pos : from.after(1);
    chain()
      .insertContentAt(at, { type: 'catalogItem', attrs: { itemId: item.id } })
      .run();
    picking = false;
  }

  const button =
    'rounded px-2 py-1 text-sm hover:bg-muted disabled:opacity-40 aria-pressed:bg-muted aria-pressed:font-semibold';
</script>

<div class="grid gap-2">
  <span class="text-sm font-medium" id="{id}-label">{label}</span>
  <div
    class={['bg-background rounded-md border', { 'border-destructive': invalid }]}
    aria-invalid={invalid}
  >
    <!-- Buttons keep the editor's focus and selection (no focus change on mousedown). -->
    <div
      class="flex flex-wrap items-center gap-1 border-b p-1"
      role="toolbar"
      tabindex="-1"
      aria-label={label}
      onmousedown={(event) => {
        if ((event.target as HTMLElement).closest('button')) event.preventDefault();
      }}
    >
      {#each ['p', 'h2', 'h3', 'h4'] as type (type)}
        <button
          type="button"
          class={button}
          aria-pressed={blockType === type}
          onclick={() => setBlockType(type)}
          title={type === 'p' ? m.rich_text_paragraph() : m.rich_text_heading({ level: type[1]! })}
        >
          {type === 'p' ? m.rich_text_paragraph() : type.toUpperCase()}
        </button>
      {/each}
      <button
        type="button"
        class={button}
        aria-pressed={isActive('bold')}
        onclick={() => chain().toggleBold().run()}
        title={m.rich_text_bold()}
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        class={button}
        aria-pressed={isActive('italic')}
        onclick={() => chain().toggleItalic().run()}
        title={m.rich_text_italic()}
      >
        <em>I</em>
      </button>
      <button
        type="button"
        class={button}
        aria-pressed={isActive('link')}
        aria-expanded={linking}
        aria-controls="{id}-link"
        onclick={toggleLink}
        title={m.rich_text_link()}
      >
        {m.rich_text_link()}
      </button>
      <span class="bg-border mx-1 h-5 w-px"></span>
      <button
        type="button"
        class={button}
        aria-pressed={isActive('bulletList')}
        onclick={() => chain().toggleBulletList().run()}
      >
        {m.rich_text_bullet_list()}
      </button>
      <button
        type="button"
        class={button}
        aria-pressed={isActive('orderedList')}
        onclick={() => chain().toggleOrderedList().run()}
      >
        {m.rich_text_ordered_list()}
      </button>
      <button
        type="button"
        class={button}
        aria-pressed={isActive('blockquote')}
        onclick={() => chain().toggleBlockquote().run()}
      >
        {m.rich_text_quote()}
      </button>
      <span class="bg-border mx-1 h-5 w-px"></span>
      <button type="button" class={button} onclick={() => dialog?.open()}>
        {m.rich_text_image()}
      </button>
      {#if cards}
        <button
          type="button"
          class={button}
          aria-expanded={picking}
          aria-controls="{id}-cards"
          disabled={!picking && cardCount >= MAX_CARDS}
          title={m.rich_text_card_hint({ max: MAX_CARDS })}
          onclick={togglePicker}
        >
          {m.rich_text_card()}
        </button>
      {/if}
      {#if isActive('table')}
        <button
          type="button"
          class={button}
          disabled={!can((e) => e.can().addRowAfter())}
          onclick={() => chain().addRowAfter().run()}
        >
          {m.rich_text_table_add_row()}
        </button>
        <button
          type="button"
          class={button}
          disabled={!can((e) => e.can().addColumnAfter())}
          onclick={() => chain().addColumnAfter().run()}
        >
          {m.rich_text_table_add_column()}
        </button>
        <button
          type="button"
          class={button}
          disabled={!can((e) => e.can().deleteRow())}
          onclick={() => chain().deleteRow().run()}
        >
          {m.rich_text_table_delete_row()}
        </button>
        <button
          type="button"
          class={button}
          disabled={!can((e) => e.can().deleteColumn())}
          onclick={() => chain().deleteColumn().run()}
        >
          {m.rich_text_table_delete_column()}
        </button>
        <button type="button" class={button} onclick={() => chain().deleteTable().run()}>
          {m.rich_text_table_delete()}
        </button>
      {:else}
        <button
          type="button"
          class={button}
          onclick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
        >
          {m.rich_text_table()}
        </button>
      {/if}
      <span class="bg-border mx-1 h-5 w-px"></span>
      <button
        type="button"
        class={button}
        disabled={!can((e) => e.can().undo())}
        onclick={() => chain().undo().run()}
        title={m.rich_text_undo()}
      >
        ↶
      </button>
      <button
        type="button"
        class={button}
        disabled={!can((e) => e.can().redo())}
        onclick={() => chain().redo().run()}
        title={m.rich_text_redo()}
      >
        ↷
      </button>
    </div>
    {#if linking}
      <div id="{id}-link" class="grid gap-2 border-b p-3">
        <div class="flex gap-2">
          <Input
            aria-label={m.rich_text_link()}
            aria-describedby="{id}-link-hint"
            aria-invalid={hrefInvalid}
            placeholder="/about"
            dir="ltr"
            bind:value={href}
            {@attach (input: HTMLInputElement) => input.focus()}
            oninput={(event) => event.stopPropagation()}
            onchange={(event) => event.stopPropagation()}
            onkeydown={(event) => {
              // Enter would submit the form around the editor.
              if (event.key === 'Enter') {
                event.preventDefault();
                applyLink();
              } else if (event.key === 'Escape') {
                event.stopPropagation();
                linking = false;
                editor?.commands.focus();
              }
            }}
          />
          <Button variant="outline" onclick={applyLink}>{m.rich_text_link_apply()}</Button>
        </div>
        {#if hrefInvalid}
          <p class="text-destructive text-sm" role="alert">{m.rich_text_link_invalid()}</p>
        {/if}
        <p id="{id}-link-hint" class="text-muted-foreground text-xs">{m.rich_text_link_prompt()}</p>
      </div>
    {/if}
    {#if picking}
      <div id="{id}-cards" class="grid gap-2 border-b p-3">
        <Input
          type="search"
          placeholder={m.catalog_items_search()}
          aria-label={m.catalog_items_search()}
          bind:value={query}
          oninput={(event) => {
            // The picker's own search is no edit of the document's form.
            event.stopPropagation();
            clearTimeout(timer);
            timer = setTimeout(() => void searchItems(), 250);
          }}
          onchange={(event) => event.stopPropagation()}
          onkeydown={(event) => {
            // Enter would submit the form around the editor.
            if (event.key === 'Enter') {
              event.preventDefault();
              void searchItems();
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
              <li>
                <button
                  type="button"
                  class="hover:bg-muted flex w-full items-center gap-2 rounded px-2 py-1 text-start text-sm"
                  onclick={() => insertCard(item)}
                >
                  <span class="flex-1 truncate">
                    {item.name}
                    {#if item.model}
                      <span class="text-muted-foreground font-mono text-xs">{item.model}</span>
                    {/if}
                    {#if item.locale !== lang}
                      <span class="text-muted-foreground font-mono text-xs">({item.locale})</span>
                    {/if}
                  </span>
                  <span class={statusClass(item.status)}>
                    {item.status ? statusText(item.status) : m.pages_status_missing()}
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
        <p class="text-muted-foreground text-xs">{m.rich_text_card_hint({ max: MAX_CARDS })}</p>
      </div>
    {/if}
    <!-- A click on a link puts the cursor in it; SvelteKit would leave the page for its address. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
      bind:this={element}
      onclick={(event) => {
        if ((event.target as HTMLElement).closest('a')) event.preventDefault();
      }}
    ></div>
  </div>
</div>

<MediaDialog
  bind:this={dialog}
  id="{id}-image"
  title={m.rich_text_image()}
  kind="image"
  onselect={insertImage}
/>
