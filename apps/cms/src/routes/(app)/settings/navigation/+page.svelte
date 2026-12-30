<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues, selectClass } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import LocalizedField from '../localized-field.svelte';
  import Notice from '../notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  type Menu = 'header' | 'footer';
  type Node = (typeof data.menus.header)[number];

  const menus: { key: Menu; title: string; hint: string }[] = [
    { key: 'header', title: m.settings_nav_header(), hint: m.settings_nav_header_hint() },
    { key: 'footer', title: m.settings_nav_footer(), hint: m.settings_nav_footer_hint() },
  ];
  const label = (node: Node) =>
    node.label[data.primaryLanguage] ?? Object.values(node.label)[0] ?? '—';
  const inPrimary = (texts: Record<string, string>) =>
    texts[data.primaryLanguage] ?? Object.values(texts)[0] ?? '—';
  /**
   * The `link` value of an item: `page:<id>`, `category:<id>`, `post:<id>`, `catalogType:<id>`,
   * `catalogCategory:<id>`, `catalogItem:<id>`, `list:postList`, `list:postCategoryList` or
   * empty (URL).
   */
  const linkOf = (node: Node | undefined) =>
    node?.pageId
      ? `page:${node.pageId}`
      : node?.postCategoryId
        ? `category:${node.postCategoryId}`
        : node?.postId
          ? `post:${node.postId}`
          : node?.catalogTypeId
            ? `catalogType:${node.catalogTypeId}`
            : node?.catalogCategoryId
              ? `catalogCategory:${node.catalogCategoryId}`
              : node?.catalogItemId
                ? `catalogItem:${node.catalogItemId}`
                : node?.listPage
                  ? `list:${node.listPage}`
                  : '';
  /** The page of all posts or of all categories; one without a template shows on no menu. */
  const listTitle = (type: (typeof data.lists)[number]['type']) =>
    `${type === 'postList' ? m.list_page_postList() : m.list_page_postCategoryList()}${
      data.lists.find((l) => l.type === type)?.offered ? '' : ` ${m.settings_nav_list_off()}`
    }`;
  /** Whether the item links to something the select does not offer (the catalog is off). */
  const hiddenLink = (node: Node | undefined) =>
    data.catalog.types.length === 0 &&
    Boolean(node?.catalogTypeId || node?.catalogCategoryId || node?.catalogItemId);
  /** What an item links to, for its summary line. */
  function linkText(node: Node): string | null {
    const page = data.pages.find((p) => p.id === node.pageId);
    if (page) return m.settings_nav_page_link({ title: inPrimary(page.titles) });
    const category = data.categories.find((c) => c.id === node.postCategoryId);
    if (category) return m.settings_nav_category_link({ title: inPrimary(category.names) });
    const post = data.posts.find((p) => p.id === node.postId);
    if (post) return m.settings_nav_post_link({ title: inPrimary(post.titles) });
    const type = data.catalog.types.find((t) => t.id === node.catalogTypeId);
    if (type) return m.settings_nav_catalog_type_link({ title: inPrimary(type.names) });
    const catalogCategory = data.catalog.categories.find((c) => c.id === node.catalogCategoryId);
    if (catalogCategory) {
      return m.settings_nav_catalog_category_link({ title: inPrimary(catalogCategory.names) });
    }
    const item = data.catalog.items.find((i) => i.id === node.catalogItemId);
    if (item) return m.settings_nav_catalog_item_link({ title: inPrimary(item.names) });
    if (node.listPage) return m.settings_nav_list_link({ title: listTitle(node.listPage) });
    return null;
  }
  /** Selected link per form, so the URL field can step aside while a link is chosen. */
  let chosenLink = $state<Record<string, string>>({});

  /** Items that can hold `self` (or a new item) without nesting deeper than allowed. */
  function parents(menu: Menu, self?: Node): Node[] {
    const nodes = data.menus[menu];
    const depth = new Map(nodes.map((n) => [n.id, n.depth]));
    const height = self
      ? Math.max(...self.subtree.map((id) => depth.get(id) ?? self.depth)) - self.depth + 1
      : 1;
    return nodes.filter((n) => !self?.subtree.includes(n.id) && n.depth + height <= data.maxDepth);
  }
  const confirmDelete = (event: Event) => {
    confirmSubmit(event, m.settings_nav_delete_confirm());
  };
</script>

<svelte:head>
  <title>{m.settings_navigation()} · {m.app_name()}</title>
</svelte:head>

{#snippet itemFields(menu: Menu, node: Node | undefined, invalid: (field: string) => boolean)}
  {const key = $derived(node?.id ?? `new-${menu}`)}
  <LocalizedField
    id="label-{key}"
    name="label"
    label={m.settings_nav_label()}
    languages={data.languages}
    primary={data.primaryLanguage}
    values={node?.label}
    maxlength={100}
    {invalid}
  />
  <AiFill kind="site" compact />
  {const link = $derived(chosenLink[key] ?? linkOf(node))}
  <div class="grid gap-2">
    <Label for="link-{key}">{m.settings_nav_page()}</Label>
    <select
      id="link-{key}"
      name="link"
      class={selectClass}
      value={link}
      onchange={(event) => (chosenLink[key] = event.currentTarget.value)}
      aria-invalid={invalid('pageId') ||
        invalid('postCategoryId') ||
        invalid('postId') ||
        invalid('catalogTypeId') ||
        invalid('catalogCategoryId') ||
        invalid('catalogItemId') ||
        invalid('listPage')}
    >
      <option value="">{m.settings_nav_page_none()}</option>
      <optgroup label={m.settings_nav_group_pages()}>
        {#each data.pages as option (option.id)}
          <option value="page:{option.id}">
            {inPrimary(option.titles)}{option.isHome ? ` (${m.pages_home()})` : ''} · {Object.keys(
              option.titles,
            ).join(', ')}
          </option>
        {/each}
      </optgroup>
      <optgroup label={m.settings_nav_group_lists()}>
        {#each data.lists as option (option.type)}
          <option value="list:{option.type}">{listTitle(option.type)}</option>
        {/each}
      </optgroup>
      {#if data.categories.length > 0}
        <optgroup label={m.settings_nav_group_categories()}>
          {#each data.categories as option (option.id)}
            <option value="category:{option.id}">
              {inPrimary(option.names)} · {Object.keys(option.names).join(', ')}
            </option>
          {/each}
        </optgroup>
      {/if}
      {#if data.posts.length > 0}
        <optgroup label={m.settings_nav_group_posts()}>
          {#each data.posts as option (option.id)}
            <option value="post:{option.id}">
              {inPrimary(option.titles)} · {Object.keys(option.titles).join(', ')}
            </option>
          {/each}
        </optgroup>
      {/if}
      {#if data.catalog.types.length > 0}
        <optgroup label={m.settings_nav_group_catalog_types()}>
          {#each data.catalog.types as option (option.id)}
            <option value="catalogType:{option.id}">{inPrimary(option.names)}</option>
          {/each}
        </optgroup>
      {/if}
      {#if data.catalog.categories.length > 0}
        <optgroup label={m.settings_nav_group_catalog_categories()}>
          {#each data.catalog.categories as option (option.id)}
            <option value="catalogCategory:{option.id}">
              {inPrimary(option.names)} · {Object.keys(option.names).join(', ')}
            </option>
          {/each}
        </optgroup>
      {/if}
      {#if data.catalog.items.length > 0}
        <optgroup label={m.settings_nav_group_catalog_items()}>
          {#each data.catalog.items as option (option.id)}
            <option value="catalogItem:{option.id}">
              {inPrimary(option.names)}{option.model ? ` (${option.model})` : ''} · {Object.keys(
                option.names,
              ).join(', ')}
            </option>
          {/each}
        </optgroup>
      {/if}
      {#if hiddenLink(node)}
        <!-- Kept as it is while the catalog module is off. -->
        <option value={linkOf(node)}>{m.settings_nav_catalog_off()}</option>
      {/if}
    </select>
    <p class="text-muted-foreground text-xs">{m.settings_nav_page_hint()}</p>
  </div>
  {#if !link}
    <div class="grid gap-2">
      <Label for="url-{key}">{m.settings_nav_url()}</Label>
      <Input id="url-{key}" name="url" value={node?.url ?? ''} aria-invalid={invalid('url')} />
      <p class="text-muted-foreground text-xs">{m.settings_nav_url_hint()}</p>
    </div>
  {/if}
  <div class="grid items-start gap-4 sm:grid-cols-3">
    <div class="grid gap-2 sm:col-span-2">
      <Label for="parent-{key}">{m.settings_nav_parent()}</Label>
      <select
        id="parent-{key}"
        name="parentId"
        class={selectClass}
        value={node?.parentId ?? ''}
        aria-invalid={invalid('parentId')}
      >
        <option value="">{m.settings_nav_top()}</option>
        {#each parents(menu, node) as parent (parent.id)}
          <option value={parent.id}>{'— '.repeat(parent.depth - 1)}{label(parent)}</option>
        {/each}
      </select>
    </div>
    <div class="grid gap-2">
      <Label for="sortOrder-{key}">{m.settings_sort_order()}</Label>
      <Input
        id="sortOrder-{key}"
        name="sortOrder"
        type="number"
        step="1"
        placeholder="0"
        value={node ? String(node.sortOrder) : ''}
      />
    </div>
  </div>
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" name="newTab" checked={node?.newTab ?? false} />
    {m.settings_nav_new_tab()}
  </label>
{/snippet}

<Notice
  {form}
  texts={{ 'nav:new:header': m.settings_nav_added(), 'nav:new:footer': m.settings_nav_added() }}
/>

<div class="grid max-w-3xl gap-6">
  {#each menus as menu (menu.key)}
    <Card.Root>
      <Card.Header>
        <Card.Title>{menu.title}</Card.Title>
        <Card.Description>{menu.hint}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-2">
        {#each data.menus[menu.key] as node (node.id)}
          <details
            class="rounded-md border"
            style:margin-inline-start="{(node.depth - 1) * 1.5}rem"
          >
            <summary class="cursor-pointer px-4 py-2 text-sm">
              <span class="font-medium">{label(node)}</span>
              <span class="text-muted-foreground">
                {linkText(node) ?? (node.url || m.settings_nav_heading())}{node.newTab ? ' ↗' : ''}
              </span>
            </summary>
            <form
              method="POST"
              action="?/update"
              {@attach enhance(keepValues)}
              class="grid gap-4 border-t p-4"
            >
              <input type="hidden" name="item" value={node.id} />
              {@render itemFields(menu.key, node, failedFields(form, `nav:${node.id}`))}
              <div class="flex gap-2">
                <Button type="submit" size="sm">{m.save()}</Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  formaction="?/delete"
                  formnovalidate
                  onclick={confirmDelete}
                >
                  {m.settings_remove()}
                </Button>
              </div>
            </form>
          </details>
        {:else}
          <p class="text-muted-foreground text-sm">{m.settings_nav_none()}</p>
        {/each}

        <details
          class="mt-2 rounded-md border border-dashed"
          open={form?.failed === `nav:new:${menu.key}`}
        >
          <summary class="cursor-pointer px-4 py-2 text-sm font-medium">
            {m.settings_nav_add()}
          </summary>
          <form method="POST" action="?/create" {@attach enhance()} class="grid gap-4 border-t p-4">
            <input type="hidden" name="menu" value={menu.key} />
            {@render itemFields(menu.key, undefined, failedFields(form, `nav:new:${menu.key}`))}
            <div><Button type="submit" size="sm">{m.settings_nav_add()}</Button></div>
          </form>
        </details>
      </Card.Content>
    </Card.Root>
  {/each}

  <form method="POST" action="?/footer" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.settings_footer_text()}</Card.Title>
        <Card.Description>{m.settings_footer_text_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <LocalizedField
          id="footer-text"
          name="text"
          label={m.settings_footer_text()}
          languages={data.languages}
          values={data.footerText}
          multiline
          maxlength={1000}
          invalid={failedFields(form, 'footer')}
        />
        <AiFill kind="site" />
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
</div>
