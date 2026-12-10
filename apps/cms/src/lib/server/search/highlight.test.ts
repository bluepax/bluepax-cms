import { snippetParts } from '@bluepax/cms-client';
import { describe, expect, it } from 'vitest';
import {
  arabicStem,
  fold,
  foldMapped,
  matchRanges,
  SNIPPET_LENGTH,
  snippetOf,
  termPieces,
} from './highlight.ts';

/** The highlighted words of a snippet. */
const marked = (snippet: { snippet: string; highlights: { start: number; end: number }[] }) =>
  snippetParts(snippet.snippet, snippet.highlights)
    .filter((part) => part.match)
    .map((part) => part.text);

describe('folding', () => {
  it('folds like bluepax_search_fold', () => {
    expect(fold('Café CRÈME Straße Æsir Œuvre')).toBe('cafe creme strasse aesir oeuvre');
    expect(fold('ＡＢＣ１２３ ｶﾀｶﾅ')).toBe('abc123 カタカナ');
    expect(fold('Øre Łódź İstanbul')).toBe('ore lodz istanbul');
    expect(fold('أحمد إسلام آمن ٱلله مستشفى مدرسة')).toBe('احمد اسلام امن الله مستشفي مدرسه');
    expect(fold('مَدْرَسَةٌ كـــتاب')).toBe('مدرسه كتاب');
    expect(fold('搜索引擎が')).toBe('搜索引擎が');
  });

  it('keeps where every folded character came from', () => {
    const text = 'Café ﬁne 𠀋x';
    const folded = foldMapped(text);
    expect(folded.text).toBe('cafe fine 𠀋x');
    // "é" written as e + combining accent: both characters of the original map to "e".
    expect(text.slice(folded.from[3], folded.to[3])).toBe('é');
    // "ﬁ" becomes two characters that both come from the ligature.
    expect(folded.from[5]).toBe(6);
    expect(folded.to[6]).toBe(7);
    // A character outside the BMP keeps both of its UTF-16 units.
    const x = folded.text.indexOf('x');
    expect(text.slice(folded.from[x - 2], folded.to[x - 1])).toBe('𠀋');
  });

  it('stems Arabic words with light10', () => {
    for (const word of ['مدرسة', 'المدرسة', 'مدرسه', 'المدرسه']) {
      expect(arabicStem(fold(word))).toBe('مدرس');
    }
    expect(arabicStem('والكتاب')).toBe('كتاب');
    // Too short to lose the conjunction or the article.
    expect(arabicStem('ولد')).toBe('ولد');
    expect(arabicStem('الم')).toBe('الم');
  });

  it('splits a query word into CJK and other pieces', () => {
    expect(termPieces('M2芯片')).toEqual(['m2', '芯片']);
    expect(termPieces('“Hello,”')).toEqual(['hello']);
    expect(termPieces('!!!')).toEqual([]);
  });
});

describe('matching', () => {
  it('finds CJK words as substrings and others at word starts', () => {
    const text = fold('搜索引擎 Search searching researchers cats category');
    const words = (terms: string[], locale = 'en') =>
      matchRanges(text, terms, locale).map(([s, e]) => text.slice(s, e));
    expect(words(['引擎'])).toEqual(['引擎']);
    expect(words(['索'])).toEqual(['索']);
    expect(words(['search'])).toEqual(['search', 'searching']);
    expect(words(['cat'])).toEqual(['cats']);
    expect(words(['SEARCH', '搜索'])).toEqual(['搜索', 'search', 'searching']);
  });

  it('matches Arabic words of an Arabic text by their stem', () => {
    const text = fold('زرت المدرسة ومدرستي والمدارس');
    const words = (terms: string[], locale: string) =>
      matchRanges(text, terms, locale).map(([s, e]) => text.slice(s, e));
    expect(words(['مدرسه'], 'ar')).toEqual(['المدرسه']);
    expect(words(['المدرسة'], 'ar-EG')).toEqual(['المدرسه']);
    // In another language Arabic words match at their start only.
    expect(words(['المدرسة'], 'en')).toEqual(['المدرسه']);
    expect(words(['مدرسه'], 'en')).toEqual([]);
  });
});

describe('snippets', () => {
  it('shows the first match with the words around it', () => {
    const before = 'Lorem ipsum dolor sit amet. '.repeat(10);
    const after = ' Consectetur adipiscing elit.'.repeat(10);
    const result = snippetOf([`${before}The Café menu${after}`], [], ['cafe'], 'en');
    expect(result.snippet.startsWith('…')).toBe(true);
    expect(result.snippet.endsWith('…')).toBe(true);
    expect(result.snippet.length).toBeLessThanOrEqual(SNIPPET_LENGTH + 2);
    expect(marked(result)).toEqual(['Café']);
    // Cuts fall on spaces in texts that have them.
    expect(result.snippet[1]).not.toBe(' ');
    expect(result.snippet).toMatch(/^…\S/u);
    expect(result.snippet).toMatch(/\S…$/u);
  });

  it('highlights every match inside the snippet, in original characters', () => {
    const result = snippetOf(
      ['搜索引擎让站内搜索更快。Ａｐｐ search 搜索'],
      [],
      ['搜索', 'app'],
      'zh-CN',
    );
    expect(result.snippet).toBe('搜索引擎让站内搜索更快。Ａｐｐ search 搜索');
    expect(marked(result)).toEqual(['搜索', '搜索', 'Ａｐｐ', '搜索']);
  });

  it('takes the next text when the first does not show the words', () => {
    const result = snippetOf(['Nothing here', 'A matching excerpt'], [], ['matching'], 'en');
    expect(result.snippet).toBe('A matching excerpt');
    expect(marked(result)).toEqual(['matching']);
  });

  it('falls back to the beginning without highlights', () => {
    const long = 'word '.repeat(100);
    const result = snippetOf(['no match'], ['', long], ['absent'], 'en');
    expect(result.highlights).toEqual([]);
    expect(result.snippet.endsWith('word…')).toBe(true);
    expect(snippetOf([], [], ['x'], 'en')).toEqual({ snippet: '', highlights: [] });
  });

  it('collapses white space and never cuts a character in two', () => {
    const text = `${'𠀋'.repeat(120)}\n\n  目标  ${'𠀋'.repeat(120)}`;
    const result = snippetOf([text], [], ['目标'], 'zh-CN');
    // With the u flag only lone surrogates match.
    expect(result.snippet).not.toMatch(/[\ud800-\udfff]/u);
    expect(result.snippet).toContain(' 目标 ');
    expect(marked(result)).toEqual(['目标']);
  });
});
