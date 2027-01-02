// Snippets and highlights of search results (docs/adr/0024). The database finds the results;
// this finds where a result's text shows the query words, with the same folding as
// `bluepax_search_fold` done in the smallest pieces that fold on their own — a character with the
// marks and parts that join it — so every folded character knows where it came from in the
// original text (docs/adr/0090). Chinese, Japanese and Korean words match as substrings, Arabic
// words of an Arabic text by their light10 stem (the whole word is marked), other words at the
// start of a word (the whole word is marked when at most 3 letters follow, e.g. plurals). There
// is no Snowball stemming here: a result found only through it has a snippet without highlights.
import type { SearchHighlight } from '@bluepax/cms-client/contract';

/** Combining marks the database removes (accents, Arabic diacritics) and the tatweel. */
const MARKS = /[̀-ͯؐ-ًؚ-ْٖ-ٰٟۖ-ۜ۟-۪ۤۧۨ-ۭـ]/gu;
const SPELLED: Readonly<Record<string, string>> = { ß: 'ss', æ: 'ae', œ: 'oe' };
const TRANSLATED: Readonly<Record<string, string>> = {
  أ: 'ا',
  إ: 'ا',
  آ: 'ا',
  ٱ: 'ا',
  ى: 'ي',
  ة: 'ه',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ħ: 'h',
  ı: 'i',
};
const CJK =
  '\\u3005-\\u3007\\u3040-\\u30ff\\u31f0-\\u31ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff\\u{20000}-\\u{3134f}';
const CJK_CHAR = new RegExp(`[${CJK}]`, 'u');
const CJK_OR_OTHER = new RegExp(`[${CJK}]+|[^${CJK}]+`, 'gu');
const ARABIC_WORD = /[ء-يٱ-ۓ]+/gu;
const ONLY_ARABIC = /^[ء-يٱ-ۓ]+$/u;
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/**
 * Texts longer than this many characters (code points, as PostgreSQL counts them) are only
 * searched in their beginning, like the search vectors.
 */
export const SEARCHED_LENGTH = 40_000;
/** About how long a snippet is, in UTF-16 code units, without the `…`. */
export const SNIPPET_LENGTH = 160;
/** How much of the snippet comes before the first match. */
const LEAD = 50;
/** How far a cut may move to fall on a space. */
const SNAP = 15;
/** Letters that may follow a word's start for it to be marked as a whole (cats, searched). */
const ENDING = 3;

const folds = new Map<string, string>();

/** Kana that fold to something else: marks, and letters that stand for two (ゟ, ヿ). */
const isOddKana = (code: number) => (code >= 0x3099 && code <= 0x309f) || code === 0x30ff;

/** Kana, Han and Hangul syllables, which fold to themselves and join nothing before them. */
function isPlainCjk(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff && !isOddKana(code)) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

/**
 * What can join the character before it once decomposed: marks, the vowels and final consonants
 * of Hangul written in parts, and the tatweel, which is removed.
 */
const JOINING = /^[\p{M}\u1160-\u11ff\u0640]/u;
const joins = new Map<string, boolean>();

/** Whether a character folds together with the one before it (half-width `ﾞ` after `ｶ`). */
function joinsPrevious(char: string): boolean {
  const code = char.codePointAt(0)!;
  if (code < 0x300 || isPlainCjk(code)) return false;
  const known = joins.get(char);
  if (known !== undefined) return known;
  const joining = JOINING.test(char.normalize('NFKD'));
  if (joins.size < 10_000) joins.set(char, joining);
  return joining;
}

/** One piece — a character and what joins it — folded like `bluepax_search_fold`. */
function foldPiece(piece: string): string {
  const code = piece.codePointAt(0)!;
  const single = piece.length === (code > 0xffff ? 2 : 1);
  if (single && code < 0x80) return piece.toLowerCase();
  if (single && isPlainCjk(code)) return piece;
  const known = folds.get(piece);
  if (known !== undefined) return known;
  // Lower case letter by letter: as a word, a final Σ would become ς, which PostgreSQL leaves σ.
  let folded = Array.from(piece.normalize('NFKD'), (c) => c.toLowerCase()).join('');
  folded = folded.replace(MARKS, '').normalize('NFC');
  folded = Array.from(folded, (c) => SPELLED[c] ?? TRANSLATED[c] ?? c).join('');
  if (folds.size < 10_000 && piece.length <= 8) folds.set(piece, folded);
  return folded;
}

/** `bluepax_search_fold` of a whole text, without the positions. */
export function fold(text: string): string {
  return foldMapped(text).text;
}

export interface Folded {
  text: string;
  /** For every UTF-16 unit of `text`: where its piece starts and ends in the original. */
  from: number[];
  to: number[];
}

export function foldMapped(original: string): Folded {
  let text = '';
  const from: number[] = [];
  const to: number[] = [];
  let start = 0;
  const endPiece = (end: number) => {
    if (end === start) return;
    const folded = foldPiece(original.slice(start, end));
    for (let i = 0; i < folded.length; i++) {
      from.push(start);
      to.push(end);
    }
    text += folded;
    start = end;
  };
  let at = 0;
  for (const char of original) {
    if (!joinsPrevious(char)) endPiece(at);
    at += char.length;
  }
  endPiece(at);
  return { text, from, to };
}

const PREFIXES = ['ال', 'وال', 'بال', 'كال', 'فال', 'لل', 'و'];
const SUFFIXES = ['ها', 'ان', 'ات', 'ون', 'ين', 'يه', 'ية', 'ه', 'ة', 'ي'];

/** light10 of one folded Arabic word, as `bluepax_search_arabic_word` does it. */
export function arabicStem(word: string): string {
  let w = word;
  for (const prefix of PREFIXES) {
    if (w.startsWith(prefix) && w.length >= prefix.length + (prefix.length === 1 ? 3 : 2)) {
      w = w.slice(prefix.length);
      break;
    }
  }
  for (const suffix of SUFFIXES) {
    if (w.endsWith(suffix) && w.length >= suffix.length + 2) w = w.slice(0, -suffix.length);
  }
  return w;
}

const isArabicLocale = (locale: string) => locale.split('-')[0]!.toLowerCase() === 'ar';

/** A letter or digit that is part of a word for the text search parser (not CJK). */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && WORD_CHAR.test(char) && !CJK_CHAR.test(char);
}

/** The pieces of a query word to look for: CJK and other runs, without edge punctuation. */
export function termPieces(term: string): string[] {
  const pieces: string[] = [];
  for (const [run] of fold(term).matchAll(CJK_OR_OTHER)) {
    const piece = CJK_CHAR.test(run) ? run : run.replace(EDGE_PUNCTUATION, '');
    if (piece) pieces.push(piece);
  }
  return pieces;
}

/** Ranges of the folded text where the query words show, those that touch or overlap as one. */
export function matchRanges(
  folded: string,
  terms: readonly string[],
  locale: string,
): [number, number][] {
  return merge(findMatches(folded, terms, locale));
}

/** Every single place where a query word shows, in order. */
function findMatches(folded: string, terms: readonly string[], locale: string): [number, number][] {
  const ranges: [number, number][] = [];
  const arabic = isArabicLocale(locale);
  let arabicWords: { start: number; end: number; stem: string }[] | undefined;
  for (const term of terms) {
    for (const piece of termPieces(term)) {
      if (CJK_CHAR.test(piece)) {
        for (let i = folded.indexOf(piece); i !== -1; i = folded.indexOf(piece, i + 1)) {
          ranges.push([i, i + piece.length]);
        }
      } else if (arabic && ONLY_ARABIC.test(piece)) {
        arabicWords ??= Array.from(folded.matchAll(ARABIC_WORD), (m) => ({
          start: m.index,
          end: m.index + m[0].length,
          stem: arabicStem(m[0]),
        }));
        const stem = arabicStem(piece);
        for (const word of arabicWords) {
          if (word.stem === stem) ranges.push([word.start, word.end]);
        }
      } else {
        for (let i = folded.indexOf(piece); i !== -1; i = folded.indexOf(piece, i + 1)) {
          if (isWordChar(folded[i - 1])) continue;
          let end = i + piece.length;
          let after = end;
          while (after < folded.length && isWordChar(folded[after])) after++;
          if (after - end <= ENDING) end = after;
          else if (isWordChar(folded[end])) continue;
          ranges.push([i, end]);
        }
      }
    }
  }
  return ranges.sort(inOrder);
}

const inOrder = (a: [number, number], b: [number, number]) => a[0] - b[0] || a[1] - b[1];

/** Ranges in order, those that touch or overlap as one. */
function merge(ranges: [number, number][]): [number, number][] {
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

/** Whitespace runs as single spaces, trimmed. */
export function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** The characters of a text that are searched: as many as `left(text, 40000)` keeps. */
function searched(text: string): string {
  if (text.length <= SEARCHED_LENGTH) return text;
  let at = 0;
  for (let n = 0; n < SEARCHED_LENGTH && at < text.length; n++) {
    at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  }
  return text.slice(0, at);
}

/** Moves a cut off the second half of a surrogate pair. */
function onCharacter(text: string, at: number): number {
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

/** A cut moved forward (start) or back (end) to a nearby space, so words stay whole. */
function snap(text: string, at: number, forward: boolean): number {
  if (forward) {
    const space = text.indexOf(' ', at);
    return space !== -1 && space - at < SNAP ? space + 1 : at;
  }
  const space = text.lastIndexOf(' ', at);
  return space !== -1 && at - space < SNAP ? space : at;
}

export interface Snippet {
  snippet: string;
  highlights: SearchHighlight[];
}

/**
 * The part of `text` from `start` to `end`, with `…` where it is cut and the matches in it, those
 * that touch or overlap as one highlight.
 */
function cut(text: string, start: number, end: number, matches: [number, number][]): Snippet {
  let from = start;
  let to = end;
  while (from < to && text[from] === ' ') from++;
  while (to > from && text[to - 1] === ' ') to--;
  const before = from > 0 ? '…' : '';
  const snippet = before + text.slice(from, to) + (to < text.length ? '…' : '');
  const highlights = merge(matches.filter(([s, e]) => s >= from && e <= to)).map(([s, e]) => ({
    start: s - from + before.length,
    end: e - from + before.length,
  }));
  return { snippet, highlights };
}

/** The beginning of a text, as a snippet without highlights. */
function beginning(text: string): Snippet {
  if (text.length <= SNIPPET_LENGTH) return { snippet: text, highlights: [] };
  const end = snap(text, onCharacter(text, SNIPPET_LENGTH), false);
  return cut(text, 0, end, []);
}

/**
 * The snippet of a result: around the first match in the first text that shows one, else the
 * beginning of the first non-empty fallback.
 */
export function snippetOf(
  texts: readonly string[],
  fallbacks: readonly string[],
  terms: readonly string[],
  locale: string,
): Snippet {
  for (const value of texts) {
    const text = collapse(searched(value));
    if (!text) continue;
    const folded = foldMapped(text);
    const matches = findMatches(folded.text, terms, locale).map(([s, e]): [number, number] => [
      folded.from[s]!,
      folded.to[e - 1]!,
    ]);
    if (matches.length === 0) continue;
    // The window is laid around one match, not around all that touch it: a word repeated without
    // a space would otherwise make the whole text the snippet (docs/adr/0090).
    const [first, firstEnd] = matches[0]!;
    let start = Math.max(0, first - LEAD);
    let end = Math.min(text.length, start + SNIPPET_LENGTH);
    if (end === text.length) start = Math.max(0, end - SNIPPET_LENGTH);
    start = onCharacter(text, start);
    end = onCharacter(text, end);
    if (start > 0) start = Math.min(snap(text, start, true), first);
    if (end < text.length) end = Math.max(snap(text, end, false), firstEnd);
    return cut(text, start, end, matches);
  }
  for (const value of fallbacks) {
    const text = collapse(searched(value));
    if (text) return beginning(text);
  }
  return { snippet: '', highlights: [] };
}
