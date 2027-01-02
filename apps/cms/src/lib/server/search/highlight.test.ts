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

  it('composes what was written in parts and keeps where it came from (#22)', () => {
    const kana = foldMapped('xｶﾞｲ');
    expect(kana.text).toBe('xガイ');
    expect([kana.from[1], kana.to[1]]).toEqual([1, 3]);
    expect([kana.from[2], kana.to[2]]).toEqual([3, 4]);
    const hangul = foldMapped('한국'.normalize('NFD'));
    expect(hangul.text).toBe('한국');
    expect(hangul.from).toEqual([0, 3]);
    expect(hangul.to).toEqual([3, 6]);
    // A syllable of two parts, and one whose final consonant follows a whole syllable.
    expect(fold('하\u11ab')).toBe('한');
    // The tatweel and the accents go before the parts are put together.
    expect(fold('\u0648\u0640\u0654')).toBe('\u0624');
    expect(fold('\u1112\u0301\u1161')).toBe('하');
    expect(fold('ゟヿ')).toBe('よりコト');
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

  const snippet = (body: string, term = 'needle', locale = 'en') =>
    snippetOf([body], [body], [term], locale);

  it('searches as many characters as the database, whatever they take in UTF-16 (#23)', () => {
    expect(marked(snippet('.'.repeat(39_991) + ' needle'))).toEqual(['needle']);
    expect(marked(snippet('😀'.repeat(10) + '.'.repeat(39_981) + ' needle'))).toEqual(['needle']);
    expect(marked(snippet('😀'.repeat(39_993) + ' needle'))).toEqual(['needle']);
    // Past the 40,000th character nothing is searched, here as there.
    expect(marked(snippet('😀'.repeat(10) + '.'.repeat(39_990) + ' needle'))).toEqual([]);
    for (const body of [
      '.'.repeat(39_992) + ' needle😀',
      '.'.repeat(39_993) + ' needle😀',
      '😀'.repeat(39_992) + ' needle😀😀',
      '😀'.repeat(300),
    ]) {
      expect(snippet(body).snippet.isWellFormed()).toBe(true);
    }
  });

  it('stays about 160 characters long where matches touch each other (#23)', () => {
    for (const [body, term, locale] of [
      ['搜索'.repeat(500), '搜索', 'zh'],
      ['搜'.repeat(1000), '搜', 'zh'],
      ['搜'.repeat(1000), '搜搜', 'zh'],
      [`${'开头。'.repeat(100)}${'搜索'.repeat(500)}`, '搜索', 'zh'],
      [`${'ガイド'.repeat(400)}`, 'ガイド', 'ja'],
    ] as const) {
      const result = snippet(body, term, locale);
      expect(result.snippet.length).toBeLessThanOrEqual(SNIPPET_LENGTH + 2);
      expect(result.snippet.length).toBeGreaterThan(SNIPPET_LENGTH - 20);
      // The touching matches inside are one highlight.
      expect(result.highlights).toHaveLength(1);
      expect(marked(result)[0]!.length).toBeGreaterThan(50);
    }
  });

  it('highlights text written in parts like text written whole (#22)', () => {
    for (const [locale, query, whole, parts] of [
      ['ja', 'ガイド', 'ガイドブック', 'ｶﾞｲﾄﾞブック'],
      ['ja', 'パン', 'おいしいパンです', 'おいしいﾊﾟﾝです'],
      ['ko', '한국', '한국', '한국'.normalize('NFD')],
      ['ko', '한국', '우리는 한국어를', '우리는 한국어를'.normalize('NFD')],
      ['ar', 'مؤمن', 'مؤمن', 'مؤمن'.normalize('NFD')],
      ['ar', 'آمن', 'هو آمن هنا', 'هو آمن هنا'.normalize('NFD')],
      ['fr', 'café', 'Un café noir', 'Un café noir'.normalize('NFD')],
    ] as const) {
      const term = query.normalize('NFC');
      for (const q of [term, term.normalize('NFD')]) {
        const a = marked(snippet(whole, q, locale));
        const b = marked(snippet(parts, q, locale));
        expect(a, `${q} in ${whole}`).toHaveLength(1);
        expect(b, `${q} in ${parts}`).toHaveLength(1);
        // The same words, in the characters of each original.
        expect(b[0]!.normalize('NFKC')).toBe(a[0]!.normalize('NFKC'));
      }
    }
  });
});
