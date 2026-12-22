// The media addresses on one frontend page (docs/spec/README.md chapter 10, "前台源站检查";
// docs/adr/0031). The page is parsed with jsdom, which neither runs its scripts nor loads anything
// it refers to. Media are what the usual media places hold (images, sources, video, audio, icons,
// share images), wherever they point, and any attribute value or JSON-LD string that starts with
// the CMS's or R2's address prefix (links to files, lazy-loading attributes, structured data).
import { JSDOM } from 'jsdom';

type Kind = 'url' | 'srcset';

/** Elements and attributes that hold media wherever they point. */
const MEDIA_PLACES: readonly [selector: string, attribute: string, kind: Kind][] = [
  ['img', 'src', 'url'],
  ['img', 'srcset', 'srcset'],
  ['source', 'src', 'url'],
  ['source', 'srcset', 'srcset'],
  ['video', 'src', 'url'],
  ['video', 'poster', 'url'],
  ['audio', 'src', 'url'],
  ['input[type="image" i]', 'src', 'url'],
  ['embed', 'src', 'url'],
  ['object', 'data', 'url'],
];

/** `<link rel>` values whose `href` is an image. */
const ICON_RELS = new Set([
  'icon',
  'apple-touch-icon',
  'apple-touch-icon-precomposed',
  'mask-icon',
]);

/** `<meta property|name>` values whose `content` is a media address. */
const MEDIA_META = new Set([
  'og:image',
  'og:image:url',
  'og:image:secure_url',
  'og:video',
  'og:video:url',
  'og:video:secure_url',
  'og:audio',
  'og:audio:url',
  'og:audio:secure_url',
  'twitter:image',
  'twitter:image:src',
]);

const isSpace = (c: string | undefined) =>
  c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

/** The URLs of a `srcset` (HTML's candidate list: a URL, then descriptors up to a comma). */
export function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(value[i]) || value[i] === ',')) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !isSpace(value[i])) i++;
    let url = value.slice(start, i);
    if (url.endsWith(',')) {
      // No descriptors: the commas end the candidate.
      let end = url.length;
      while (end > 0 && url[end - 1] === ',') end--;
      url = url.slice(0, end);
    } else {
      // Descriptors (`480w`, `2x`) run to the next comma outside parentheses.
      let depth = 0;
      while (i < n) {
        const c = value[i++];
        if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if (c === ',' && depth === 0) break;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

/** Characters that end an address found inside a longer value. */
const ADDRESS_END = new Set([' ', '\t', '\n', '\r', '\f', '"', "'", '(', ')', '<', '>', ',', '\\']);

/** Every address in `value` that starts with one of `prefixes` (each ends with `/`). */
export function prefixedAddresses(value: string, prefixes: readonly string[]): string[] {
  const found: string[] = [];
  for (const prefix of prefixes) {
    let from = 0;
    for (;;) {
      const at = value.indexOf(prefix, from);
      if (at < 0) break;
      let end = at + prefix.length;
      while (end < value.length && !ADDRESS_END.has(value[end]!)) end++;
      if (end > at + prefix.length) found.push(value.slice(at, end));
      from = end;
    }
  }
  return found;
}

/** Every string in a JSON value. */
function jsonStrings(value: unknown, into: string[], depth = 0): void {
  if (depth > 32) return;
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item, into, depth + 1);
  else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) jsonStrings(item, into, depth + 1);
  }
}

/**
 * The media addresses of an HTML page, absolute (resolved against the page's address or its
 * `<base href>`), http(s) only, without fragments, each once: place by place (images, then
 * sources…, then icons and share images, then what only the prefixes find), each in document
 * order. `prefixes` are the CMS's and R2's address prefixes, each ending with `/`.
 */
export function mediaAddresses(
  html: string,
  pageUrl: string,
  prefixes: readonly string[],
): string[] {
  const dom = new JSDOM(html, { url: pageUrl, contentType: 'text/html' });
  try {
    const { document } = dom.window;
    const base = document.baseURI;
    const seen = new Set<string>();
    const add = (raw: string | null | undefined) => {
      const value = raw?.trim();
      if (!value) return;
      let url: URL;
      try {
        url = new URL(value, base);
      } catch {
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      url.hash = '';
      seen.add(url.href);
    };
    const addAll = (raw: string | null, kind: Kind) => {
      if (raw === null) return;
      if (kind === 'srcset') for (const url of srcsetUrls(raw)) add(url);
      else add(raw);
    };

    for (const [selector, attribute, kind] of MEDIA_PLACES) {
      for (const element of document.querySelectorAll(selector)) {
        addAll(element.getAttribute(attribute), kind);
      }
    }
    for (const link of document.querySelectorAll('link[rel]')) {
      const rels = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      const preloadsImage =
        rels.includes('preload') && (link.getAttribute('as') ?? '').toLowerCase() === 'image';
      if (preloadsImage || rels.some((rel) => ICON_RELS.has(rel))) {
        addAll(link.getAttribute('href'), 'url');
        addAll(link.getAttribute('imagesrcset'), 'srcset');
      }
    }
    for (const meta of document.querySelectorAll('meta[content]')) {
      const name = (meta.getAttribute('property') ?? meta.getAttribute('name') ?? '').toLowerCase();
      if (MEDIA_META.has(name)) add(meta.getAttribute('content'));
    }

    if (prefixes.length > 0) {
      // Anything else that names a file on the CMS or on R2.
      for (const element of document.querySelectorAll('*')) {
        for (const attribute of element.attributes) {
          for (const url of prefixedAddresses(attribute.value, prefixes)) add(url);
        }
      }
      for (const script of document.querySelectorAll('script[type="application/ld+json" i]')) {
        const text = script.textContent ?? '';
        const strings: string[] = [];
        try {
          jsonStrings(JSON.parse(text), strings);
        } catch {
          strings.push(text);
        }
        for (const value of strings) {
          for (const url of prefixedAddresses(value, prefixes)) add(url);
        }
      }
    }
    return [...seen];
  } finally {
    dom.window.close();
  }
}

/** The charset of a `Content-Type` header, if it names one. */
function charsetOf(contentType: string | null): string | null {
  for (const part of (contentType ?? '').split(';').slice(1)) {
    const [name, value] = part.split('=');
    if (name?.trim().toLowerCase() === 'charset' && value) {
      return value.trim().replaceAll('"', '');
    }
  }
  return null;
}

/** The text of a page's body in the charset its headers name (UTF-8 otherwise). */
export function decodeBody(body: Uint8Array, contentType: string | null): string {
  const charset = charsetOf(contentType);
  if (charset) {
    try {
      return new TextDecoder(charset).decode(body);
    } catch {
      // An unknown charset: read it as UTF-8.
    }
  }
  return new TextDecoder().decode(body);
}

/** Whether a `Content-Type` is an HTML page. */
export function isHtml(contentType: string | null): boolean {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  return type === 'text/html' || type === 'application/xhtml+xml';
}
