// The rules of the content scan that need no database (docs/spec/README.md chapter 14,
// "内容体检" and "内容就绪度"; docs/adr/0056): how long a text or a title is, which links and
// images a rich text or a block holds, and where a link of the site leads.
import type { BlockContent } from '@bluepax/cms-blocks';
import type { RouteTemplates } from '@bluepax/presets';
import { normalizeSource } from '../seo/paths.ts';

/** Scripts written without spaces between words: counted by character, not by word. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;
const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
/** Characters a search result shows two columns wide. */
const WIDE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

export interface TextSize {
  /** Words of scripts that separate words. */
  words: number;
  /** Characters of scripts that do not. */
  characters: number;
}

export function textSize(text: string): TextSize {
  const characters = text.match(UNSPACED)?.length ?? 0;
  const words = text.replace(UNSPACED, ' ').match(WORD)?.length ?? 0;
  return { words, characters };
}

/**
 * Whether a text is shorter than a limit given in words and in characters: mixed text counts
 * each part against its own limit (150 words and 250 characters are half and half of 300 / 500).
 */
export function isShort(size: TextSize, words: number, characters: number): boolean {
  return size.words / words + size.characters / characters < 1;
}

/** Width of a title as a search result shows it: wide characters count 2. */
export function titleWidth(title: string): number {
  let width = 0;
  for (const char of title.trim()) width += WIDE.test(char) ? 2 : 1;
  return width;
}

/** The form two titles are compared in: case, spaces and Unicode forms do not tell them apart. */
export function titleKey(title: string): string {
  return title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export interface ContentRefs {
  /** Link targets as written, in order, repeated ones once. */
  links: string[];
  /** Media IDs of images shown with the text, repeated ones once. */
  images: string[];
  /** Whether it shows other content of the site by itself: lists, entries, item cards. */
  lists: boolean;
}

function emptyRefs(): ContentRefs {
  return { links: [], images: [], lists: false };
}

function push(list: string[], value: unknown): void {
  if (typeof value === 'string' && value !== '' && !list.includes(value)) list.push(value);
}

function walkRichText(node: unknown, refs: ContentRefs): void {
  if (!node || typeof node !== 'object') return;
  const { type, attrs, marks, content } = node as {
    type?: unknown;
    attrs?: Record<string, unknown>;
    marks?: unknown;
    content?: unknown;
  };
  if (type === 'image') push(refs.images, attrs?.mediaId);
  if (type === 'catalogItem') refs.lists = true;
  if (Array.isArray(marks)) {
    for (const mark of marks as { type?: unknown; attrs?: Record<string, unknown> }[]) {
      if (mark?.type === 'link') push(refs.links, mark.attrs?.href);
    }
  }
  if (Array.isArray(content)) for (const child of content) walkRichText(child, refs);
}

/** Links, images and item cards of a rich text (a post's body, an item's description). */
export function richTextRefs(doc: unknown, into: ContentRefs = emptyRefs()): ContentRefs {
  walkRichText(doc, into);
  return into;
}

/**
 * Links and images of a page's blocks. Images are the ones that carry meaning: the picture of a
 * text block and the images in rich text. Backgrounds, card icons and logos are not judged for
 * alternative text (a logo has its name next to it). Blocks that list posts or catalog content
 * link to them without a written link.
 */
export function blockRefs(
  blocks: readonly BlockContent[],
  into: ContentRefs = emptyRefs(),
): ContentRefs {
  for (const block of blocks) {
    switch (block.type) {
      case 'hero':
        for (const button of block.data.buttons) push(into.links, button.url);
        if (block.data.selector) into.lists = true;
        break;
      case 'text-media':
        push(into.images, block.data.image);
        push(into.links, block.data.button?.url);
        richTextRefs(block.data.body, into);
        break;
      case 'cards':
        for (const card of block.data.cards) push(into.links, card.url);
        break;
      case 'logos':
        for (const logo of block.data.logos) push(into.links, logo.url);
        break;
      case 'contact-cta':
        push(into.links, block.data.link?.url);
        break;
      case 'rich-text':
        richTextRefs(block.data.body, into);
        break;
      case 'category-entry':
        if (block.data.catalogType) into.lists = true;
        break;
      case 'catalog-list':
        if (block.data.mode === 'manual' ? block.data.itemIds.length > 0 : block.data.categoryId) {
          into.lists = true;
        }
        break;
      case 'featured-posts':
        if (block.data.mode === 'latest' || block.data.postIds.length > 0) into.lists = true;
        break;
      case 'latest-posts':
        into.lists = true;
        break;
      default:
        break;
    }
  }
  return into;
}

/** What the scan knows about the site's addresses. */
export interface LinkMap {
  /** The frontend's base URL, e.g. `https://www.example.com`. */
  baseUrl: string;
  /** Lowercase paths live content answers at. */
  paths: ReadonlySet<string>;
  /** Every path above one of them (`/en/blog` of `/en/blog/post`): sections of the frontend. */
  sections: ReadonlySet<string>;
  /** The redirect table by source path. */
  redirects: ReadonlyMap<string, { status: number; to: string | null }>;
  templates: RouteTemplates;
  /** Lowercase codes of the content languages. */
  languages: ReadonlySet<string>;
  /** `frontend.reservedSlugs`: fixed sections of the frontend. */
  reserved: ReadonlySet<string>;
  /** The address `/` leads to: the home page of the primary language, when it is live. */
  home?: string | null;
}

export type LinkTarget =
  /** Another site, mail, phone: not judged. */
  | { kind: 'external' }
  /** Live content, or the root, which leads to the home page. */
  | { kind: 'content'; path: string }
  /** A section the frontend serves by itself (lists, files, reserved slugs): not judged. */
  | { kind: 'frontend'; path: string }
  /** An old address the redirect table sends on. */
  | { kind: 'redirected'; path: string; to: string }
  /** Deleted on purpose (410) or unknown (404). */
  | { kind: 'broken'; path: string; status: 404 | 410 };

/** The path of a link on the site itself, or null for anything else. */
function sitePath(url: string, baseUrl: string): string | null {
  const value = url.trim();
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const target = new URL(value);
    const base = new URL(baseUrl);
    if (target.host.toLowerCase() !== base.host.toLowerCase()) return null;
    const prefix = base.pathname.replace(/\/+$/u, '');
    if (prefix && target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`)) {
      return null;
    }
    return target.pathname.slice(prefix.length) || '/';
  } catch {
    return null;
  }
}

/** Whether a path is the start of a route template: `/{locale}/blog` of `/{locale}/blog/{slug}`. */
function templateSection(path: string, map: LinkMap): boolean {
  const segments = path.split('/').slice(1);
  return Object.values(map.templates).some((template) => {
    const parts = template.split('/').slice(1);
    if (segments.length >= parts.length) return false;
    return segments.every((segment, i) => {
      const part = parts[i]!;
      if (part === '{locale}') return map.languages.has(segment);
      return !part.includes('{') && part.toLowerCase() === segment;
    });
  });
}

/**
 * Where a link leads, judged from local data only: the addresses of live content first, then
 * the redirect table, like the frontend's own resolution (chapter 16). The query and the
 * fragment are ignored. What only the frontend knows is never called broken.
 */
export function linkTarget(url: string, map: LinkMap): LinkTarget {
  const written = sitePath(url, map.baseUrl);
  if (written === null) return { kind: 'external' };
  const cut = written.search(/[?#]/u);
  const bare = cut === -1 ? written : written.slice(0, cut);
  if (/^\/+$/u.test(bare)) return { kind: 'content', path: '/' };
  const path = normalizeSource(bare);
  if (path === null) {
    // No path content could answer at (a space, written `%20`, among other things). With an
    // extension it is a file of the frontend's all the same, and those are never called
    // broken (docs/adr/0056, 0062): `/downloads/Product%20Sheet.pdf`.
    return isFile(bare)
      ? { kind: 'frontend', path: bare }
      : { kind: 'broken', path: bare, status: 404 };
  }
  if (map.paths.has(path)) return { kind: 'content', path };
  const redirect = map.redirects.get(path);
  if (redirect) {
    return redirect.status === 301 && redirect.to !== null
      ? { kind: 'redirected', path, to: redirect.to }
      : { kind: 'broken', path, status: 410 };
  }
  const segments = path.split('/').slice(1);
  const last = segments.at(-1) ?? '';
  const own = map.languages.has(segments[0] ?? '') ? segments[1] : segments[0];
  const section =
    last.includes('.') ||
    (own !== undefined && map.reserved.has(own)) ||
    templateSection(path, map) ||
    map.sections.has(path);
  return section ? { kind: 'frontend', path } : { kind: 'broken', path, status: 404 };
}

/** Whether the last part of a path has an extension: a file, not a page. */
function isFile(path: string): boolean {
  const last = path.replace(/\/+$/u, '').split('/').at(-1) ?? '';
  return /\.[^./]+$/u.test(last);
}

/**
 * Whether a link counts as an internal link of the content at `own` (chapter 14, "没有内链":
 * a link to other content of the site; docs/adr/0062). Not: a broken link, a link to the
 * content itself — also by its old address, which the redirect table sends back to it, and
 * by `/` for the home page of the primary language —, an old address that leads to another
 * site, and a file (`/sitemap.xml`, a PDF).
 */
export function isInnerLink(
  target: LinkTarget,
  own: string | undefined,
  map: LinkMap,
  hops = 0,
): boolean {
  switch (target.kind) {
    case 'external':
    case 'broken':
      return false;
    case 'frontend':
      return !isFile(target.path);
    case 'content':
      return (target.path === '/' ? (map.home ?? '/') : target.path) !== own;
    case 'redirected': {
      // Judged by where it leads, through a few old addresses in a row at most.
      return hops >= 5 || isInnerLink(linkTarget(target.to, map), own, map, hops + 1);
    }
  }
}

/** The paths above the given ones, for `LinkMap.sections`. */
export function sectionsOf(paths: Iterable<string>): Set<string> {
  const sections = new Set<string>();
  for (const path of paths) {
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      sections.add(path.slice(0, cut));
    }
  }
  return sections;
}
