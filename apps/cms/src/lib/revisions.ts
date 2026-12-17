// Client-side helpers of the version snapshot pages (docs/adr/0020): readable text of stored
// blocks and rich text, and names of the fields that differ.
import { m } from '#lib/paraglide/messages.js';

/** Block fields that hold text a reader sees; other strings are IDs, links or settings. */
const TEXT_KEYS = new Set(['title', 'subtitle', 'description', 'label', 'name', 'value', 'unit']);

interface RichNode {
  type?: unknown;
  text?: unknown;
  content?: unknown;
}

const BLOCK_NODES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'listItem',
  'tableCell',
  'tableHeader',
]);

/** The text of a rich text document, one entry per paragraph, heading, list item or cell. */
export function richTextLines(doc: unknown): string[] {
  const lines: string[] = [];
  const inline = (node: RichNode): string => {
    if (node.type === 'text' && typeof node.text === 'string') return node.text;
    if (node.type === 'hardBreak') return ' ';
    return Array.isArray(node.content) ? node.content.map((c: RichNode) => inline(c)).join('') : '';
  };
  const walk = (node: RichNode) => {
    if (typeof node.type === 'string' && BLOCK_NODES.has(node.type)) {
      const children = Array.isArray(node.content) ? (node.content as RichNode[]) : [];
      // A list item or quote holds paragraphs of its own.
      if (children.some((c) => typeof c.type === 'string' && BLOCK_NODES.has(c.type))) {
        children.forEach(walk);
        return;
      }
      const text = inline(node).trim();
      if (text) lines.push(text);
      return;
    }
    if (Array.isArray(node.content)) (node.content as RichNode[]).forEach(walk);
  };
  if (doc && typeof doc === 'object') walk(doc as RichNode);
  return lines;
}

/** The text of a block's data: its titles, descriptions, labels and rich text, in order. */
export function blockText(data: unknown): string[] {
  const out: string[] = [];
  const visit = (value: unknown, key: string | null) => {
    if (typeof value === 'string') {
      if (key && TEXT_KEYS.has(key) && value.trim()) out.push(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v) => visit(v, key));
      return;
    }
    if (value && typeof value === 'object') {
      const node = value as Record<string, unknown>;
      if (node.type === 'doc') {
        out.push(...richTextLines(node));
        return;
      }
      for (const [k, v] of Object.entries(node)) visit(v, k);
    }
  };
  visit(data, null);
  return out;
}

const FIELD_NAMES: Record<string, () => string> = {
  title: m.pages_title,
  slug: m.pages_slug,
  seo: m.seo_panel,
  blocks: m.blocks_title,
  excerpt: m.posts_excerpt,
  body: m.posts_body,
  keyTakeaways: m.posts_takeaways,
  cover: m.posts_cover,
  categoryIds: m.posts_categories,
  tagIds: m.posts_tags,
  authorIds: m.posts_authors,
  catalogItemIds: m.posts_catalog_items,
  // Catalog items.
  name: m.catalog_items_name,
  description: m.catalog_item_description,
  applications: m.catalog_item_applications,
  categoryId: m.catalog_items_category,
  model: m.catalog_items_model,
  brandId: m.catalog_item_brand,
  gallery: m.catalog_item_gallery,
  downloads: m.catalog_item_downloads,
  relatedIds: m.catalog_item_related,
  sortOrder: m.settings_sort_order,
  specs: m.catalog_item_specs,
  defaultBusinessType: m.business_type_default,
};

/** Names of changed fields in the admin language, e.g. "Title, Blocks". */
export function fieldNames(fields: readonly string[]): string {
  return fields.map((f) => FIELD_NAMES[f]?.() ?? f).join(m.list_separator());
}
