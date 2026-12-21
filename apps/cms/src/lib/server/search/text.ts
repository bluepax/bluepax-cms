// Plain text of page blocks and post bodies (docs/adr/0024): stored in `body_text` with the
// translation row, indexed with weight C and used for result snippets. Text a reader sees in the
// content itself counts; button labels, link targets, media and blocks that only show other
// content (latest posts …) do not. Blocks and paragraphs are separated by newlines.
import type { Block, RichTextDoc } from '@bluepax/cms-blocks';

interface Node {
  type?: unknown;
  text?: unknown;
  content?: unknown;
}

/** Inline nodes join without a gap; block nodes are separated by a newline. */
const INLINE = new Set(['text', 'hardBreak']);

function nodeText(node: Node, out: string[]): void {
  if (node.type === 'text' && typeof node.text === 'string') {
    out.push(node.text);
    return;
  }
  if (node.type === 'hardBreak') {
    out.push('\n');
    return;
  }
  if (!Array.isArray(node.content)) return;
  const children = node.content as Node[];
  const inline = children.every((child) => INLINE.has(String(child.type)));
  const parts: string[] = [];
  for (const child of children) {
    const own: string[] = [];
    nodeText(child, own);
    const text = own.join('');
    if (text) parts.push(text);
  }
  const joined = parts.join(inline ? '' : '\n');
  if (joined) out.push(joined);
}

/** The text of a rich text document, paragraphs, list items, cells and headings on own lines. */
export function richTextPlain(doc: RichTextDoc | { type: 'doc'; content?: unknown[] }): string {
  const out: string[] = [];
  nodeText(doc as Node, out);
  return tidy(out.join('\n'));
}

/** Trims every line and drops empty ones. */
function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
}

/** The text a block shows by itself. */
function blockText(block: Block): string[] {
  switch (block.type) {
    case 'hero':
      return [block.data.title, block.data.subtitle];
    case 'text-media':
      return [block.data.title, richTextPlain(block.data.body)];
    case 'cards':
      return [block.data.title, ...block.data.cards.flatMap((c) => [c.title, c.description])];
    case 'steps':
      return [block.data.title, ...block.data.steps.flatMap((s) => [s.title, s.description])];
    case 'stats':
      return block.data.items.map((item) =>
        [item.value, item.unit, item.label].filter(Boolean).join(' '),
      );
    case 'logos':
      return [block.data.title, ...block.data.logos.map((logo) => logo.name)];
    case 'contact-cta':
      return [block.data.title, block.data.description];
    case 'rich-text':
      return [block.data.title, richTextPlain(block.data.body)];
    case 'service-network':
      // The entities and offices it shows are not page text: they change without the page.
      return [block.data.title];
    case 'category-entry':
    case 'catalog-list':
    case 'featured-posts':
    case 'latest-posts':
      return [];
  }
}

/** The plain text of a page language's blocks, in their order. */
export function pageBodyText(blocks: readonly Block[]): string {
  return tidy(blocks.flatMap(blockText).join('\n'));
}

/** The plain text of a post body. */
export function postBodyText(body: { type: 'doc'; content?: unknown[] }): string {
  return richTextPlain(body);
}
