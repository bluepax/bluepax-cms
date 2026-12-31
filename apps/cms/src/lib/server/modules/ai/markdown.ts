// The body of an AI draft arrives as Markdown and becomes a rich text document here
// (docs/spec/README.md chapter 14, "生成草稿"; docs/adr/0076). What a model answers is not
// trusted, and the conversion is the first of two checks: it can only produce what rich text
// has (chapter 6) — headings H2–H4, paragraphs, lists, tables, quotes, bold, italic, links —
// and everything else goes: images, HTML tags, code blocks, rules. A link stays a link only
// when `link` accepts its address (the brief's internal links); otherwise its words stay as
// text. The second check is the validation every saved post goes through.
import type {
  BlockNode,
  InlineNode,
  ListItemNode,
  Mark,
  RichTextDoc,
  TableCellNode,
  TableRowNode,
  TextNode,
} from '@bluepax/cms-blocks';

export interface MarkdownOptions {
  /** The address a link keeps, or null to keep only its words. */
  link?: (href: string) => string | null;
}

/** Longest text of one text node (the schema's limit is 20,000). */
const TEXT_ROOM = 10_000;
/** Lists inside lists, quotes inside quotes: deeper ones are flattened into their parent. */
const MAX_NESTING = 2;
/** Blocks one document holds; a model that never stops does not fill the database. */
const MAX_BLOCKS = 2_000;

// ---------------------------------------------------------------------------------------------
// Inline text

// One pass over the text: an escape, an image, a link, strong, emphasis, code, an HTML tag
// or comment. What is none of these is plain text.
const INLINE = new RegExp(
  [
    String.raw`\\([\\\x60*_{}\[\]()#+\-.!|<>~])`, // 1 escape
    String.raw`!\[[^\]]*\]\([^)]*\)`, // image
    String.raw`\[((?:[^\[\]]|\[[^\]]*\])+)\]\(\s*<?([^\s)>]*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)`, // 2, 3 link
    String.raw`\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*`, // 4 strong
    String.raw`(?<![\p{L}\p{N}_])__(?=\S)([\s\S]+?)(?<=\S)__(?![\p{L}\p{N}_])`, // 5 strong
    String.raw`\*(?=[^\s*])([^*]+?)(?<=\S)\*`, // 6 emphasis
    String.raw`(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]+?)(?<=\S)_(?![\p{L}\p{N}_])`, // 7 emphasis
    String.raw`(\x60+)([\s\S]+?)\8`, // 8, 9 code
    String.raw`<!--[\s\S]*?-->`, // comment
    String.raw`<(https?:\/\/[^\s<>]+)>`, // 10 autolink
    String.raw`<\/?[a-zA-Z][^<>]*>`, // tag
  ].join('|'),
  'gu',
);

const sameMarks = (a: readonly Mark[], b: readonly Mark[]) =>
  JSON.stringify(a) === JSON.stringify(b);

function pushText(out: InlineNode[], text: string, marks: readonly Mark[]): void {
  if (text === '') return;
  const last = out.at(-1);
  if (last?.type === 'text' && sameMarks(last.marks ?? [], marks)) {
    if (/\s$/.test(last.text)) text = text.replace(/^\s+/, '');
    if (last.text.length + text.length <= TEXT_ROOM) {
      last.text += text;
      return;
    }
  }
  // Where something was dropped (an image, a tag) its two spaces would meet.
  if (last?.type === 'text' && /\s$/.test(last.text)) text = text.replace(/^\s+/, '');
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + TEXT_ROOM, text.length);
    // Not between the two halves of one character (docs/adr/0081).
    const before = text.charCodeAt(end - 1);
    if (end < text.length && before >= 0xd800 && before <= 0xdbff) end -= 1;
    const node: TextNode = { type: 'text', text: text.slice(at, end) };
    if (marks.length > 0) node.marks = [...marks];
    out.push(node);
    at = end;
  }
}

const withMark = (marks: readonly Mark[], mark: Mark): Mark[] =>
  marks.some((m) => m.type === mark.type) ? [...marks] : [...marks, mark];

function inlineInto(
  out: InlineNode[],
  source: string,
  marks: readonly Mark[],
  options: MarkdownOptions,
  depth = 0,
): void {
  if (depth > 6) return pushText(out, source, marks);
  let at = 0;
  for (const match of source.matchAll(INLINE)) {
    pushText(out, source.slice(at, match.index), marks);
    at = match.index + match[0].length;
    if (match[1] !== undefined) {
      pushText(out, match[1], marks);
    } else if (match[2] !== undefined) {
      const href = options.link?.(match[3] ?? '') ?? null;
      const inner = href ? withMark(marks, { type: 'link', attrs: { href } }) : marks;
      inlineInto(out, match[2], inner, options, depth + 1);
    } else if (match[4] !== undefined || match[5] !== undefined) {
      const inner = withMark(marks, { type: 'bold' });
      inlineInto(out, (match[4] ?? match[5])!, inner, options, depth + 1);
    } else if (match[6] !== undefined || match[7] !== undefined) {
      const inner = withMark(marks, { type: 'italic' });
      inlineInto(out, (match[6] ?? match[7])!, inner, options, depth + 1);
    } else if (match[9] !== undefined) {
      pushText(out, match[9].trim(), marks);
    } else if (match[10] !== undefined) {
      pushText(out, match[10], marks);
    }
    // An image, a comment or a tag: nothing of it stays.
  }
  pushText(out, source.slice(at), marks);
}

/** The inline nodes of a run of text; lines are joined with a space. */
function inline(source: string, options: MarkdownOptions): InlineNode[] {
  const out: InlineNode[] = [];
  inlineInto(out, source.replace(/\s*\n\s*/g, ' ').trim(), [], options);
  // Spaces left where an image or a tag stood.
  const first = out[0];
  if (first?.type === 'text') first.text = first.text.replace(/^\s+/, '');
  const last = out.at(-1);
  if (last?.type === 'text') last.text = last.text.replace(/\s+$/, '');
  return out.filter((node) => node.type !== 'text' || node.text !== '');
}

// ---------------------------------------------------------------------------------------------
// Blocks

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const BULLET = /^( *)([-*+])[ \t]+(.*)$/;
const ORDERED = /^( *)(\d{1,7})[.)][ \t]+(.*)$/;
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const RAW_BLOCK = /^ {0,3}<(script|style|iframe|object|svg|pre)\b/i;

const isBlank = (line: string | undefined) => line === undefined || line.trim() === '';

/** The cells of a table row; `\|` is a bar inside a cell. */
function cells(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

const isTableStart = (lines: string[], at: number) =>
  lines[at]!.includes('|') &&
  lines[at + 1] !== undefined &&
  lines[at + 1]!.includes('-') &&
  TABLE_RULE.test(lines[at + 1]!) &&
  cells(lines[at]!).length === cells(lines[at + 1]!).length;

interface State {
  options: MarkdownOptions;
  blocks: number;
}

function parseBlocks(lines: string[], state: State, nesting: number): BlockNode[] {
  const out: BlockNode[] = [];
  const paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    const content = inline(paragraph.join('\n'), state.options);
    paragraph.length = 0;
    if (content.length > 0) add({ type: 'paragraph', content });
  };
  const add = (node: BlockNode) => {
    state.blocks += 1;
    if (state.blocks <= MAX_BLOCKS) out.push(node);
  };
  /** Raw HTML tags known to have no closing tag from here to the end of `lines`. */
  const unclosed = new Set<string>();

  let at = 0;
  while (at < lines.length && state.blocks <= MAX_BLOCKS) {
    const line = lines[at]!;

    if (isBlank(line)) {
      flush();
      at += 1;
      continue;
    }

    // Code: nothing of it stays.
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const close = new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}[ \\t]*$`);
      at += 1;
      while (at < lines.length && !close.test(lines[at]!)) at += 1;
      at += 1;
      continue;
    }

    // Raw HTML blocks whose content is not text: gone up to their closing tag. One that is
    // never closed takes only its own line with it, not the rest of the body (docs/adr/0081).
    const raw = RAW_BLOCK.exec(line);
    if (raw) {
      flush();
      const tag = raw[1]!.toLowerCase();
      const close = new RegExp(`</${tag}\\s*>`, 'i');
      let end = unclosed.has(tag) ? lines.length : at;
      while (end < lines.length && !close.test(lines[end]!)) end += 1;
      if (end >= lines.length) unclosed.add(tag);
      at = end < lines.length ? end + 1 : at + 1;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const content = plain(inline(heading[2]!, state.options));
      // The title is the article's H1: the body starts at H2.
      const level = Math.min(Math.max(heading[1]!.length, 2), 4) as 2 | 3 | 4;
      if (content.length > 0) add({ type: 'heading', attrs: { level }, content });
      at += 1;
      continue;
    }

    if (RULE.test(line)) {
      flush();
      at += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      flush();
      const inner: string[] = [];
      while (at < lines.length && (QUOTE.test(lines[at]!) || !isBlank(lines[at]))) {
        // A line without the mark continues the quote's paragraph.
        if (!QUOTE.test(lines[at]!) && startsBlock(lines, at)) break;
        inner.push(lines[at]!.replace(QUOTE, ''));
        at += 1;
      }
      const content = parseBlocks(inner, state, nesting + 1);
      if (content.length === 0) continue;
      if (nesting >= MAX_NESTING) for (const node of content) add(node);
      else add({ type: 'blockquote', content });
      continue;
    }

    if (paragraph.length === 0 && isTableStart(lines, at)) {
      const width = cells(line).length;
      const rows: TableRowNode[] = [];
      const row = (source: string, type: TableCellNode['type']): TableRowNode => ({
        type: 'tableRow',
        content: Array.from({ length: width }, (_, index): TableCellNode => {
          const content = inline(cells(source)[index] ?? '', state.options);
          return {
            type,
            content: [content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' }],
          };
        }),
      });
      rows.push(row(line, 'tableHeader'));
      at += 2;
      while (at < lines.length && !isBlank(lines[at]) && lines[at]!.includes('|')) {
        if (rows.length < 200) rows.push(row(lines[at]!, 'tableCell'));
        at += 1;
      }
      add({ type: 'table', content: rows });
      continue;
    }

    const item = BULLET.exec(line) ?? ORDERED.exec(line);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]!);
      const marker = ordered ? ORDERED : BULLET;
      const indent = item[1]!.length;
      const items: ListItemNode[] = [];
      let start: number | null = null;
      while (at < lines.length) {
        const next = marker.exec(lines[at]!);
        if (!next || next[1]!.length > indent + 1 || next[1]!.length < indent) break;
        if (ordered && start === null) start = Number(next[2]);
        // The item: its first line and everything indented beyond its marker, blank lines
        // included when more of the item follows.
        const body = [next[3]!];
        at += 1;
        while (at < lines.length) {
          const current = lines[at]!;
          if (isBlank(current)) {
            const after = lines.slice(at + 1).find((l) => !isBlank(l));
            if (after === undefined || leading(after) <= indent) break;
            body.push('');
            at += 1;
            continue;
          }
          if (leading(current) <= indent) {
            // A lazy continuation of the item's paragraph, unless something new starts.
            if (startsBlock(lines, at) || (BULLET.exec(current) ?? ORDERED.exec(current))) break;
            body.push(current.trim());
            at += 1;
            continue;
          }
          body.push(current.slice(Math.min(leading(current), indent + 2)));
          at += 1;
        }
        const content = parseBlocks(body, state, nesting + 1);
        items.push({
          type: 'listItem',
          content:
            nesting >= MAX_NESTING
              ? [{ type: 'paragraph', content: flatText(content) }]
              : content.length > 0
                ? content
                : [{ type: 'paragraph' }],
        });
        // Blank lines between the items of one list.
        let skip = at;
        while (skip < lines.length && isBlank(lines[skip])) skip += 1;
        const more = skip < lines.length ? marker.exec(lines[skip]!) : null;
        if (more && more[1]!.length === indent) at = skip;
      }
      if (items.length > 0) {
        add(
          ordered
            ? {
                type: 'orderedList',
                ...(start !== null && start !== 1 && start <= 1_000_000 && { attrs: { start } }),
                content: items,
              }
            : { type: 'bulletList', content: items },
        );
      } else {
        at += 1;
      }
      continue;
    }

    paragraph.push(line);
    at += 1;
  }
  flush();
  return out;
}

const leading = (line: string) => line.length - line.trimStart().length;

/** Whether the line opens something that ends a paragraph before it. */
function startsBlock(lines: string[], at: number): boolean {
  const line = lines[at]!;
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    isTableStart(lines, at)
  );
}

/** A heading holds text only: its words without bold, italic or links. */
function plain(nodes: InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of nodes) if (node.type === 'text') pushText(out, node.text, []);
  return out;
}

/** The text of blocks nested too deep, in one run. */
function flatText(blocks: BlockNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  const visit = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return;
    const node = value as { type?: string; text?: string; marks?: Mark[]; content?: unknown[] };
    if (node.type === 'text' && node.text) {
      if (out.length > 0) pushText(out, ' ', []);
      pushText(out, node.text, node.marks ?? []);
    }
    for (const child of node.content ?? []) visit(child);
  };
  for (const block of blocks) visit(block);
  return out;
}

/**
 * The rich text of a Markdown text. Always a document rich text accepts as far as its nodes
 * go; the caller still validates it (length, depth) like any saved body.
 */
export function markdownToRichText(source: string, options: MarkdownOptions = {}): RichTextDoc {
  const lines = source
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replaceAll('\u0000', '')
    .replace(/\t/g, '    ')
    .split('\n');
  return { type: 'doc', content: parseBlocks(lines, { options, blocks: 0 }, 0) };
}
