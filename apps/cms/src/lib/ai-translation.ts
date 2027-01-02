// What of a content item AI translates, and how its text travels to the model and back
// (docs/spec/README.md chapter 14, "翻译的范围", "翻译的调用与写入"; docs/adr/0078). Pure and
// without dependencies on the server: the editors use the same list of texts to check the
// figures of a translation while it is edited.
//
// A language version is taken apart into slots — one per text field, and one per paragraph or
// heading of a rich text — on a copy of the content. Only the text of the slots goes to the
// model; everything else (the structure of rich text and blocks, link targets, media, settings)
// stays in the copy and never passes through it. A translated slot is cleaned and written back
// into its place, so the answer of a model can change words and nothing else.
import type { AiTranslationType } from '@bluepax/db';

export type { AiTranslationType };

/** Where a slot belongs, for the list of claims in the editors. */
export type SlotField =
  'title' | 'excerpt' | 'keyTakeaways' | 'body' | 'blocks' | 'applications' | 'seo';

export type SlotKind = 'plain' | 'inline' | 'slug' | 'alt';

export interface Slot {
  /** Stable within one content: its position in it. */
  key: string;
  kind: SlotKind;
  field: SlotField;
  /** The text as the model gets it; marks of inline text are numbered tags. */
  text: string;
  /** The text as a person reads it, for the check of figures. */
  plain: string;
  /** Characters the field takes; 0 for no limit of its own. */
  max: number;
  /**
   * Writes a translated text, as the model gave it, into the copy. False when nothing of it
   * is left after cleaning: the source text stays, and the translation is not complete.
   */
  apply: (answer: string) => boolean;
}

interface Mark {
  type: string;
  attrs?: Record<string, unknown>;
}
interface RichNode {
  type?: string;
  text?: string;
  marks?: Mark[];
  attrs?: Record<string, unknown>;
  content?: RichNode[];
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A text with something to translate: at least one letter. Figures and signs stay as they are. */
export const hasWords = (text: string) => /\p{L}/u.test(text);

// ---------------------------------------------------------------------------------------------
// Cleaning what comes back

const decodeEntities = (text: string) =>
  text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');

/** Removes whatever looks like a tag, and control characters; a lone `<` stays. */
const stripTags = (text: string) =>
  text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-zA-Z!?][^<>]*>/g, ' ')
    // Line breaks and tabs are white space, dealt with by the caller.
    .replace(/[^\P{Cc}\n\t]+/gu, '');

/** Cut at the limit, on a code point, without a dangling space. */
export function cutText(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  let cut = Array.from(text).slice(0, max).join('');
  while (cut.length > max) cut = Array.from(cut).slice(0, -1).join('');
  return cut.trimEnd();
}

/** A translated plain field: one run of text without tags. */
export function cleanPlain(answer: string, max: number, lines = false): string {
  const text = decodeEntities(stripTags(answer.replace(/<br\s*\/?>/gi, '\n')));
  const tidy = lines
    ? text
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : text.replace(/\s+/g, ' ').trim();
  return cutText(tidy, max);
}

/**
 * A legal slug out of whatever the model gave: lower-case a–z and 0–9 with single hyphens;
 * empty when nothing usable is left.
 */
export function cleanSlug(answer: string, max: number): string {
  return decodeEntities(stripTags(answer))
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

// ---------------------------------------------------------------------------------------------
// Inline text: a paragraph or heading with its marks

const escapeText = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const sameMarks = (a: Mark[], b: Mark[]) => JSON.stringify(a) === JSON.stringify(b);

interface Encoded {
  text: string;
  plain: string;
  /** The mark sets the numbered tags stand for; index 0 is tag `m1`. */
  marks: Mark[][];
  /** How often each numbered tag stands in the text: equal marks apart share a number. */
  uses: number[];
}

/** The inline content of a paragraph or heading as text with numbered tags. */
export function encodeInline(content: readonly RichNode[]): Encoded {
  const marks: Mark[][] = [];
  const uses: number[] = [];
  let text = '';
  let plain = '';
  for (const node of content) {
    if (node.type === 'hardBreak') {
      text += '<br>';
      plain += '\ufffc';
      continue;
    }
    if (node.type !== 'text' || typeof node.text !== 'string') {
      plain += '\ufffc';
      continue;
    }
    plain += node.text;
    const own = node.marks ?? [];
    if (own.length === 0) {
      text += escapeText(node.text);
      continue;
    }
    let index = marks.findIndex((known) => sameMarks(known, own));
    if (index < 0) index = marks.push(own) - 1;
    uses[index] = (uses[index] ?? 0) + 1;
    text += `<m${index + 1}>${escapeText(node.text)}</m${index + 1}>`;
  }
  return { text, plain, marks, uses };
}

/**
 * Inline content out of a translated text: the numbered tags get the marks they stood for in
 * the source — a link keeps its address, whatever the answer says — and any other tag is
 * removed.
 *
 * The numbered tags have to come back as they went (docs/adr/0081): every number as often as
 * the source has it, none it has not, each tag closed by its own closing tag before the next
 * opens, and around some text. Where they stand is the translator's: words change places
 * between languages. An answer that does not keep to this gives nothing — empty, like an
 * answer without text — so a link is never dropped, doubled or stretched over other words
 * without anyone noticing.
 */
export function decodeInline(answer: string, source: Pick<Encoded, 'marks' | 'uses'>): RichNode[] {
  const { marks } = source;
  const nodes: RichNode[] = [];
  let current: Mark[] | null = null;
  /** The number of the tag that is open, 0 for none; whether it has text yet. */
  let open = 0;
  let filled = false;
  let broken = false;
  const seen = marks.map(() => 0);
  const push = (raw: string) => {
    const text = decodeEntities(stripTags(raw)).replace(/\s+/g, ' ');
    if (text === '') return;
    if (open > 0 && text.trim() !== '') filled = true;
    const last = nodes.at(-1);
    const own = current ?? [];
    if (last?.type === 'text' && sameMarks(last.marks ?? [], own)) {
      last.text = `${last.text ?? ''}${text}`.replace(/ {2,}/g, ' ');
      return;
    }
    nodes.push({ type: 'text', text, ...(own.length > 0 && { marks: clone(own) }) });
  };
  let at = 0;
  // Attributes a model adds to a tag are ignored with it: `<m2 href="…">` is `<m2>`.
  for (const tag of answer.matchAll(/<(\/?)(m(\d{1,3})|br)(?:\s[^<>]*)?\/?>/gi)) {
    push(answer.slice(at, tag.index));
    at = tag.index + tag[0].length;
    if (tag[2]!.toLowerCase() === 'br') {
      if (nodes.length > 0) nodes.push({ type: 'hardBreak' });
      continue;
    }
    const number = Number(tag[3]);
    if (tag[1] === '/') {
      if (open !== number || !filled) broken = true;
      open = 0;
      current = null;
    } else {
      const known = marks[number - 1];
      if (open !== 0 || !known || tag[0].endsWith('/>')) broken = true;
      else seen[number - 1]! += 1;
      open = number;
      filled = false;
      current = known ?? null;
    }
  }
  push(answer.slice(at));
  if (broken || open !== 0 || seen.some((count, index) => count !== (source.uses[index] ?? 0))) {
    return [];
  }
  // No space and no break at either end of the block.
  for (;;) {
    const first = nodes[0];
    if (first?.type === 'text') first.text = (first.text ?? '').trimStart();
    if (first && (first.type === 'hardBreak' || first.text === '')) nodes.shift();
    else break;
  }
  for (;;) {
    const last = nodes.at(-1);
    if (last?.type === 'text') last.text = (last.text ?? '').trimEnd();
    if (last && (last.type === 'hardBreak' || last.text === '')) nodes.pop();
    else break;
  }
  return nodes;
}

// ---------------------------------------------------------------------------------------------
// Collecting the slots

interface Collector {
  slots: Slot[];
  /** Every text of the content as a person reads it, with or without letters, in order. */
  texts: string[];
  /** The same texts as they are written, line breaks included. */
  written: string[];
  /** A text that is never translated but is part of what the content says: a figure. */
  figure: (value: unknown) => void;
  plain: (
    key: string,
    field: SlotField,
    holder: Record<string, unknown> | unknown[],
    name: string | number,
    max: number,
    lines?: boolean,
  ) => void;
  rich: (key: string, field: SlotField, doc: unknown) => void;
}

function collector(): Collector {
  const slots: Slot[] = [];
  const texts: string[] = [];
  const written: string[] = [];
  // Without marks, with single spaces, and nothing for a text that is empty (docs/adr/0081).
  const note = (value: unknown) => {
    if (typeof value !== 'string') return;
    const text = value.replaceAll('\ufffc', ' ').replace(/\s+/g, ' ').trim();
    if (text === '') return;
    texts.push(text);
    written.push(value);
  };
  return {
    slots,
    texts,
    written,
    figure: note,
    plain(key, field, holder, name, max, lines = false) {
      const bag = holder as Record<string | number, unknown>;
      const value = bag[name];
      note(value);
      if (typeof value !== 'string' || !hasWords(value)) return;
      slots.push({
        key,
        kind: 'plain',
        field,
        text: value,
        plain: value,
        max,
        apply: (answer) => {
          const text = cleanPlain(answer, max, lines);
          if (text !== '') bag[name] = text;
          return text !== '';
        },
      });
    },
    rich(key, field, doc) {
      let n = 0;
      const walk = (node: RichNode) => {
        if (node.type === 'paragraph' || node.type === 'heading') {
          const index = n++;
          const content = node.content ?? [];
          const encoded = encodeInline(content);
          note(encoded.plain);
          if (!hasWords(encoded.plain)) return;
          slots.push({
            key: `${key}.${index}`,
            kind: 'inline',
            field,
            text: encoded.text,
            plain: encoded.plain,
            max: 0,
            apply: (answer) => {
              const translated = decodeInline(answer, encoded);
              if (translated.length > 0) node.content = translated;
              return translated.length > 0;
            },
          });
          return;
        }
        for (const child of node.content ?? []) walk(child);
      };
      if (doc && typeof doc === 'object') walk(doc as RichNode);
    },
  };
}

interface SeoLike {
  metaTitle?: unknown;
  metaDescription?: unknown;
  ogTitle?: unknown;
  ogDescription?: unknown;
  summary?: unknown;
  keywords?: unknown;
}

function seoSlots(c: Collector, seo: unknown): void {
  if (!seo || typeof seo !== 'object') return;
  const bag = seo as Record<string, unknown> & SeoLike;
  c.plain('seo.metaTitle', 'seo', bag, 'metaTitle', 200);
  c.plain('seo.metaDescription', 'seo', bag, 'metaDescription', 500);
  c.plain('seo.ogTitle', 'seo', bag, 'ogTitle', 200);
  c.plain('seo.ogDescription', 'seo', bag, 'ogDescription', 500);
  c.plain('seo.summary', 'seo', bag, 'summary', 500);
  if (Array.isArray(bag.keywords)) {
    bag.keywords.forEach((_, i) =>
      c.plain(`seo.keywords.${i}`, 'seo', bag.keywords as unknown[], i, 100),
    );
  }
}

type Bag = Record<string, unknown>;
const list = (value: unknown): Bag[] =>
  Array.isArray(value) ? value.filter((v): v is Bag => !!v && typeof v === 'object') : [];

/** The texts of one block; what a block has besides (media, links, settings) is not a slot. */
function blockSlots(c: Collector, key: string, type: string, data: Bag): void {
  const plain = (name: string, max: number, holder: Bag = data, path = name) =>
    c.plain(`${key}.${path}`, 'blocks', holder, name, max);
  switch (type) {
    case 'hero':
      plain('title', 200);
      plain('subtitle', 500);
      list(data.buttons).forEach((button, i) => plain('label', 80, button, `buttons.${i}.label`));
      break;
    case 'text-media':
      plain('title', 200);
      c.rich(`${key}.body`, 'blocks', data.body);
      if (data.button && typeof data.button === 'object') {
        plain('label', 80, data.button as Bag, 'button.label');
      }
      break;
    case 'cards':
      plain('title', 200);
      list(data.cards).forEach((card, i) => {
        plain('title', 200, card, `cards.${i}.title`);
        plain('description', 1000, card, `cards.${i}.description`);
      });
      break;
    case 'steps':
      plain('title', 200);
      list(data.steps).forEach((step, i) => {
        plain('title', 200, step, `steps.${i}.title`);
        plain('description', 1000, step, `steps.${i}.description`);
      });
      break;
    case 'stats':
      // The value is a figure and stays; its unit and label are words.
      list(data.items).forEach((item, i) => {
        c.figure(item.value);
        plain('unit', 20, item, `items.${i}.unit`);
        plain('label', 200, item, `items.${i}.label`);
      });
      break;
    case 'logos':
    case 'service-network':
      plain('title', 200);
      break;
    case 'contact-cta':
      plain('title', 200);
      plain('description', 1000);
      if (data.link && typeof data.link === 'object') {
        plain('label', 80, data.link as Bag, 'link.label');
      }
      break;
    case 'rich-text':
      plain('title', 200);
      c.rich(`${key}.body`, 'blocks', data.body);
      break;
    default:
      // Blocks that only name other content (catalog lists, posts) have no text of their own.
      break;
  }
}

export interface Collected<T> {
  /** A copy of the content; applying the slots turns it into the translation. */
  content: T;
  slots: Slot[];
  /**
   * Every text of the source, in order: the slots' and those without a word, which no model gets
   * and the translation takes over as they are. A figure of the translation that stands in one
   * of them was not made up (docs/adr/0090).
   */
  sources: string[];
}

/**
 * Takes the content of one language apart. `content` is the module's own shape — PostContent,
 * PageContent or ItemContent; unknown or missing parts are skipped, so stored content of an
 * older form does no harm.
 */
export function collectSlots<T>(type: AiTranslationType, content: T): Collected<T> {
  const { content: copy, slots, sources } = collect(type, content);
  return { content: copy, slots, sources };
}

/**
 * What "possibly out of date" compares (chapter 14, "可能已过时"; docs/adr/0081): the texts of a
 * content as a person reads them, in the order of the document. Texts without a letter are
 * among them — a figure in a table cell, the value of a stats block — though no model ever
 * gets them. Bold, italic and links are not, nor is white space: around a text, repeated
 * inside it, or a paragraph that is empty. So a figure that changed or paragraphs that changed
 * places make another list, and a word set in bold does not.
 */
export function fingerprintTexts(type: AiTranslationType, content: unknown): string[] {
  return collect(type, content).texts;
}

function collect<T>(type: AiTranslationType, content: T): Collected<T> & { texts: string[] } {
  const copy = clone(content) as T & Bag;
  const c = collector();
  if (type === 'post') {
    c.plain('title', 'title', copy, 'title', 200);
    c.plain('excerpt', 'excerpt', copy, 'excerpt', 1000, true);
    if (Array.isArray(copy.keyTakeaways)) {
      copy.keyTakeaways.forEach((_, i) =>
        c.plain(`keyTakeaways.${i}`, 'keyTakeaways', copy.keyTakeaways as unknown[], i, 300),
      );
    }
    c.rich('body', 'body', copy.body);
  } else if (type === 'page') {
    c.plain('title', 'title', copy, 'title', 200);
    list(copy.blocks).forEach((block, i) => {
      if (typeof block.type === 'string' && block.data && typeof block.data === 'object') {
        blockSlots(c, `blocks.${i}`, block.type, block.data as Bag);
      }
    });
  } else {
    c.plain('name', 'title', copy, 'name', 200);
    c.rich('description', 'body', copy.description);
    if (Array.isArray(copy.applications)) {
      copy.applications.forEach((_, i) =>
        c.plain(`applications.${i}`, 'applications', copy.applications as unknown[], i, 200),
      );
    }
  }
  seoSlots(c, copy.seo);
  return { content: copy, slots: c.slots, sources: c.written, texts: c.texts };
}

/** The texts of a content with their fields, for the check of figures and standard numbers. */
export function checkedTexts(
  type: AiTranslationType,
  content: unknown,
): { field: SlotField; text: string }[] {
  return collectSlots(type, content).slots.map((slot) => ({ field: slot.field, text: slot.plain }));
}

// ---------------------------------------------------------------------------------------------
// The wire format

export interface Unit {
  /** The number the field has in the prompt and must have in the answer. */
  id: string;
  kind: SlotKind;
  text: string;
}

/** The fields as the prompt carries them: `<field id="1">…</field>`, one per line. */
export function renderFields(units: readonly Unit[]): string {
  return units
    .map(
      (unit) =>
        `<field id="${unit.id}"${unit.kind === 'slug' || unit.kind === 'alt' ? ` kind="${unit.kind}"` : ''}>${
          unit.kind === 'inline' ? unit.text : escapeText(unit.text)
        }</field>`,
    )
    .join('\n');
}

/** The fields of an answer by their number; the first of a number twice, text around them ignored. */
export function parseFields(answer: string): Map<string, string> {
  const fields = new Map<string, string>();
  const pattern = /<field\s+id\s*=\s*["']?([0-9]{1,5})["']?[^<>]*>([\s\S]*?)<\/field\s*>/gi;
  for (const match of answer.matchAll(pattern)) {
    if (!fields.has(match[1]!)) fields.set(match[1]!, match[2]!);
  }
  return fields;
}

/** Units in batches of about `room` characters; a unit longer than that is a batch of its own. */
export function batchUnits<T extends { text: string }>(units: readonly T[], room: number): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const unit of units) {
    const length = unit.text.length + 24;
    if (current.length > 0 && size + length > room) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(unit);
    size += length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
