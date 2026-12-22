// Site search (docs/spec/README.md chapter 17, "站内搜索"; docs/adr/0024): the limits of
// `GET /search` and a helper that cuts a result's snippet at its highlights, so a frontend
// renders `<mark>` elements without building HTML. No Zod: the runtime entry and the contract
// share these.

/**
 * Content types `/search` finds, in the order of the `type` filter's documentation. The two of
 * the catalog find nothing while its module is off.
 */
export const SEARCH_TYPES = [
  'page',
  'post',
  'postCategory',
  'tag',
  'author',
  'catalogCategory',
  'catalogItem',
] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

/** Longest query, in UTF-16 code units (what an HTML `maxlength` counts). */
export const SEARCH_MAX_LENGTH = 200;
/** Most words of a query (separated by white space); all of them must match. */
export const SEARCH_MAX_TERMS = 10;
/** Search requests per Delivery Token and minute (not counted against the content limit). */
export const SEARCH_RATE_LIMIT = 600;

/** A matched word in a snippet: UTF-16 offsets, `end` exclusive. */
export interface SearchHighlight {
  start: number;
  end: number;
}

/** One piece of a snippet; `match` pieces are the highlighted words. */
export interface SnippetPart {
  text: string;
  match: boolean;
}

/**
 * The snippet cut into plain and matched pieces, in order. Highlights out of range, overlapping
 * or out of order are clipped or skipped, so any input gives pieces that join to the snippet.
 */
export function snippetParts(
  snippet: string,
  highlights: readonly SearchHighlight[],
): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let at = 0;
  const sorted = [...highlights].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const { start, end } of sorted) {
    const from = Math.max(at, Math.min(snippet.length, Math.trunc(start)));
    const to = Math.min(snippet.length, Math.trunc(end));
    if (!(to > from)) continue;
    if (from > at) parts.push({ text: snippet.slice(at, from), match: false });
    parts.push({ text: snippet.slice(from, to), match: true });
    at = to;
  }
  if (at < snippet.length) parts.push({ text: snippet.slice(at), match: false });
  return parts;
}
