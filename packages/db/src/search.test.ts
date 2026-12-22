// The full-text search functions of core migration 0005 (docs/spec/README.md chapter 24; chapter 28:
// "搜索对大小写、重音符号、阿拉伯文变体做归一化"; docs/adr/0024).
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, createPool, type Database, type Pool } from './index.ts';
import { migrationSets, runMigrations } from './migrate.ts';
import { freshTestDatabase } from './testing.ts';

// Integration test: needs a PostgreSQL server; TEST_DATABASE_URL names a database it may create others next to.
const baseUrl = process.env.TEST_DATABASE_URL;
const root = fileURLToPath(new URL('../migrations', import.meta.url));

describe.skipIf(!baseUrl)('search functions', { timeout: 30_000 }, () => {
  let pool: Pool;
  let db: Database;

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'search_functions'), 2);
    await runMigrations(pool, migrationSets(root, ['pages', 'posts']));
    db = createDatabase(pool);
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function value<T>(query: ReturnType<typeof sql>): Promise<T> {
    const result = await db.execute<{ value: T }>(sql`select ${query} as value`);
    return result.rows[0]!.value;
  }

  const fold = (text: string) => value<string>(sql`bluepax_search_fold(${text})`);
  const config = (locale: string) => value<string>(sql`bluepax_search_config(${locale})::text`);
  /** Whether `query` (words separated by spaces, all required) finds `text` in `locale`. */
  const finds = (locale: string, text: string, query: string) =>
    value<boolean>(
      sql`bluepax_search_vector(${locale}, ${text}) @@ (${sql.join(
        query.split(' ').map((term) => sql`bluepax_search_term(${locale}, ${term})`),
        sql` && `,
      )})`,
    );

  describe('folding', () => {
    it('ignores case and accents and spells out ligatures', async () => {
      expect(await fold('Café ÅNGSTRÖM Straße Ærø Œuvre Łódź İstanbul')).toBe(
        'cafe angstrom strasse aero oeuvre lodz istanbul',
      );
      expect(await fold('Ⅻ ﬁle ²')).toBe('xii file 2');
    });

    it('folds full-width and half-width forms', async () => {
      expect(await fold('ＢｌｕｅＰａｘ　１２３')).toBe('bluepax 123');
      expect(await fold('ｶﾞｲﾄﾞ')).toBe('ガイド');
    });

    it('keeps the Japanese voicing marks and Hangul syllables', async () => {
      expect(await fold('が ぱ 한국어')).toBe('が ぱ 한국어');
    });

    it('folds the Arabic variants of the spec and nothing more', async () => {
      // Diacritics and tatweel go; أ إ آ → ا, ى → ي, ة → ه.
      expect(await fold('كِتَابٌ')).toBe('كتاب');
      expect(await fold('كتــــاب')).toBe('كتاب');
      expect(await fold('أحمد إسلام آمال')).toBe('احمد اسلام امال');
      expect(await fold('مستشفى')).toBe('مستشفي');
      expect(await fold('مدرسة')).toBe('مدرسه');
      // Presentation forms are compatibility characters (ﻻ = lam-alef).
      expect(await fold('ﻻ')).toBe('لا');
      // Hamza on waw and yeh is kept.
      expect(await fold('سُؤال رئيس')).toBe('سؤال رئيس');
    });

    it('leaves Chinese as it is', async () => {
      expect(await fold('搜索引擎，繁體')).toBe('搜索引擎,繁體');
    });
  });

  it('picks a text search configuration by the primary language subtag', async () => {
    expect(await config('en')).toBe('english');
    expect(await config('en-GB')).toBe('english');
    expect(await config('pt-BR')).toBe('portuguese');
    expect(await config('NB')).toBe('norwegian');
    expect(await config('de-CH')).toBe('german');
    // Arabic is stemmed by light10 instead; Chinese, Japanese and Korean are split in pieces.
    expect(await config('ar')).toBe('simple');
    expect(await config('zh-CN')).toBe('simple');
    expect(await config('ja')).toBe('simple');
    expect(await config('xx')).toBe('simple');
  });

  it('stems Arabic words with light10 only in Arabic', async () => {
    const stem = (locale: string, text: string) =>
      value<string>(sql`bluepax_search_stem(${locale}, bluepax_search_fold(${text}))`);
    expect(await stem('ar', 'المدرسة مدرسة مدرسه المدرسه')).toBe('مدرس مدرس مدرس مدرس');
    expect(await stem('ar', 'والكتاب بالقلم للطلاب المعلمون')).toBe('كتاب قلم طلاب معلم');
    // Too short to lose an affix.
    expect(await stem('ar', 'هو في')).toBe('هو في');
    expect(await stem('ar-EG', 'الشركة')).toBe('شرك');
    expect(await stem('en', 'الشركة')).toBe('الشركه');
  });

  it('splits Han, kana and Hangul into two-character pieces', async () => {
    const cjk = (text: string) => value<string>(sql`bluepax_search_cjk(${text})`);
    expect(await cjk('搜索引擎')).toBe('搜索 索引 引擎');
    expect(await cjk('m2芯片 猫')).toBe('m2 芯片   猫');
    expect(await cjk('ガイド')).toBe('ガイ イド');
    const ends = (text: string) => value<string>(sql`bluepax_search_run_ends(${text})`);
    expect(await ends('黑猫，狗跑 m2芯片')).toBe('猫 跑 片');
  });

  describe('matching', () => {
    it('finds English regardless of case, accents and word forms', async () => {
      expect(await finds('en', 'The CAFÉ runs daily', 'cafe')).toBe(true);
      expect(await finds('en', 'The CAFÉ runs daily', 'Running Café')).toBe(true);
      expect(await finds('en', 'The CAFÉ runs daily', 'tea')).toBe(false);
      expect(await finds('en', 'Straße', 'strasse')).toBe(true);
      expect(await finds('en', 'ＢｌｕｅＰａｘ CMS', 'bluepax')).toBe(true);
    });

    it('finds Chinese text that contains the query', async () => {
      const text = '我们的搜索引擎支持中文。北京，大学生。M2芯片很快';
      expect(await finds('zh-CN', text, '搜索引擎')).toBe(true);
      expect(await finds('zh-CN', text, '索引')).toBe(true);
      expect(await finds('zh-CN', text, '引擎 中文')).toBe(true);
      // The pieces must be adjacent: no match across punctuation or out of order.
      expect(await finds('zh-CN', text, '北京大学')).toBe(false);
      expect(await finds('zh-CN', text, '擎引')).toBe(false);
      // Mixed with Latin letters, in either order.
      expect(await finds('zh-CN', text, 'm2芯片')).toBe(true);
      expect(await finds('zh-CN', '芯片M2', '芯片m2')).toBe(true);
    });

    it('finds a single Chinese character wherever it occurs', async () => {
      expect(await finds('zh-CN', '我们的黑猫。', '猫')).toBe(true);
      expect(await finds('zh-CN', '猫很可爱', '猫')).toBe(true);
      expect(await finds('zh-CN', '小猫咪', '猫')).toBe(true);
      expect(await finds('zh-CN', '小狗', '猫')).toBe(false);
    });

    it('finds Chinese inside texts of other languages', async () => {
      expect(await finds('en', 'Our 搜索引擎 guide', '搜索')).toBe(true);
    });

    it('finds Japanese and Korean the same way', async () => {
      expect(await finds('ja', 'ｶﾞｲﾄﾞブック', 'ガイド')).toBe(true);
      expect(await finds('ko', '한국어 검색엔진', '검색')).toBe(true);
    });

    it('finds Arabic regardless of diacritics, alef forms, ى, ة and the article', async () => {
      expect(await finds('ar', 'ذهب أحمد إلى المدرسة', 'احمد مدرسه')).toBe(true);
      expect(await finds('ar', 'ذهب أحمد إلى المدرسة', 'مدرسة')).toBe(true);
      expect(await finds('ar', 'كِتَابُ الطَّالِبِ', 'كتاب')).toBe(true);
      expect(await finds('ar', 'المستشفى الكبير', 'مستشفي')).toBe(true);
      expect(await finds('ar', 'كتــــاب جديد', 'كتاب')).toBe(true);
      expect(await finds('ar', 'ذهب أحمد إلى المدرسة', 'سيارة')).toBe(false);
    });

    it('finds nothing for punctuation or stop words alone', async () => {
      const empty = (locale: string, term: string) =>
        value<string>(sql`bluepax_search_term(${locale}, ${term})::text`);
      expect(await empty('en', '!!!')).toBe('');
      expect(await empty('en', 'the')).toBe('');
      expect(await finds('en', 'The cat', 'the')).toBe(false);
    });

    it('reads quotes and backslashes in a query as text', async () => {
      expect(await finds('en', "O'Brien wrote it", "o'brien")).toBe(true);
      await expect(finds('en', 'a\\b', 'a\\b')).resolves.toBe(true);
      await expect(finds('en', 'x', "'&|!<->:*()")).resolves.toBe(false);
    });
  });

  it('keeps very long bodies below the size limit of a vector', async () => {
    // 60,000 distinct-looking Chinese characters: only the first 40,000 are indexed.
    let text = '';
    for (let i = 0; i < 60_000; i++) text += String.fromCodePoint(0x4e00 + ((i * 7919) % 20_000));
    const size = await value<number>(sql`pg_column_size(bluepax_search_vector('zh-CN', ${text}))`);
    expect(size).toBeLessThan(1_000_000);
  });

  it('generates the columns of the translation tables', async () => {
    const columns = await db.execute<{ table_name: string }>(sql`
      select table_name from information_schema.columns
      where column_name = 'search_vector' and is_generated = 'ALWAYS' order by table_name`);
    expect(columns.rows.map((r) => r.table_name)).toEqual([
      'authors_translations',
      'pages_translations',
      'post_categories_translations',
      'posts_translations',
      'tags_translations',
    ]);
  });
});
