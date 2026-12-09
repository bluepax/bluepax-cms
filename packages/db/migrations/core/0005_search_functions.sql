-- Full-text search (docs/spec/README.md chapter 4, "全文检索"; docs/adr/0024). The generated
-- `search_vector` columns of the translation tables and the query words of `GET /search` go
-- through the same functions, so a text is folded, stemmed and split the same way on both
-- sides. Only built-in functions are used: no extension is needed. All are IMMUTABLE because
-- generated columns require it; changing one later needs a migration that recomputes the
-- columns.
--
-- Folding: compatibility decomposition (full-width letters, Arabic presentation forms, ligatures
-- such as "ﬁ"), lower case, accents and Arabic diacritics and tatweel removed, then recomposed;
-- ß/æ/œ/ø/ł/đ/ħ/ı spelled out; Arabic أ إ آ ٱ → ا, ى → ي, ة → ه. Hamza marks (U+0653–0655) are
-- kept, so ؤ and ئ come back as they were, and so are the Japanese voicing marks.
CREATE FUNCTION bluepax_search_fold(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN translate(
  replace(replace(replace(
    normalize(
      regexp_replace(
        lower(normalize(value, NFKD)),
        '[̀-ͯؐ-ًؚ-ْٖ-ٰٟۖ-ۜ۟-۪ۤۧۨ-ۭـ]',
        '', 'g'),
      NFC),
    U&'\00df', 'ss'), U&'\00e6', 'ae'), U&'\0153', 'oe'),
  U&'\0623\0625\0622\0671\0649\0629\00f8\0142\0111\0127\0131',
  U&'\0627\0627\0627\0627\064a\0647oldhi');
--> statement-breakpoint
-- The text search configuration of a content language, by its primary subtag. Languages without
-- a Snowball configuration on this server (and Arabic, stemmed by bluepax_search_stem, and
-- Chinese, Japanese and Korean, split by bluepax_search_cjk) use `simple`.
CREATE FUNCTION bluepax_search_config(locale text) RETURNS regconfig
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
BEGIN ATOMIC
  SELECT coalesce((
    SELECT c.oid::regconfig
    FROM pg_catalog.pg_ts_config c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.cfgnamespace
    WHERE n.nspname = 'pg_catalog'
      AND c.cfgname = CASE lower(split_part(locale, '-', 1))
        WHEN 'hy' THEN 'armenian' WHEN 'eu' THEN 'basque' WHEN 'ca' THEN 'catalan'
        WHEN 'da' THEN 'danish' WHEN 'nl' THEN 'dutch' WHEN 'en' THEN 'english'
        WHEN 'et' THEN 'estonian' WHEN 'fi' THEN 'finnish' WHEN 'fr' THEN 'french'
        WHEN 'de' THEN 'german' WHEN 'el' THEN 'greek' WHEN 'hi' THEN 'hindi'
        WHEN 'hu' THEN 'hungarian' WHEN 'id' THEN 'indonesian' WHEN 'ga' THEN 'irish'
        WHEN 'it' THEN 'italian' WHEN 'lt' THEN 'lithuanian' WHEN 'ne' THEN 'nepali'
        WHEN 'no' THEN 'norwegian' WHEN 'nb' THEN 'norwegian' WHEN 'nn' THEN 'norwegian'
        WHEN 'pt' THEN 'portuguese' WHEN 'ro' THEN 'romanian' WHEN 'ru' THEN 'russian'
        WHEN 'sr' THEN 'serbian' WHEN 'es' THEN 'spanish' WHEN 'sv' THEN 'swedish'
        WHEN 'ta' THEN 'tamil' WHEN 'tr' THEN 'turkish' WHEN 'yi' THEN 'yiddish'
      END
  ), 'pg_catalog.simple'::regconfig);
END;
--> statement-breakpoint
-- light10 (Larkey et al.; Lucene's ArabicStemmer, Elasticsearch's `arabic` analyzer) on one folded
-- Arabic word: the first prefix that fits, leaving at least 2 letters (the conjunction و at least
-- 3), then each suffix once in this order, leaving at least 2 letters.
CREATE FUNCTION bluepax_search_arabic_word(word text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE
  w text := word;
  affix text;
BEGIN
  FOREACH affix IN ARRAY ARRAY[
    U&'\0627\0644', U&'\0648\0627\0644', U&'\0628\0627\0644', U&'\0643\0627\0644',
    U&'\0641\0627\0644', U&'\0644\0644', U&'\0648'
  ] LOOP
    IF left(w, char_length(affix)) = affix
      AND char_length(w) >= char_length(affix) + (CASE WHEN char_length(affix) = 1 THEN 3 ELSE 2 END) THEN
      w := substr(w, char_length(affix) + 1);
      EXIT;
    END IF;
  END LOOP;
  FOREACH affix IN ARRAY ARRAY[
    U&'\0647\0627', U&'\0627\0646', U&'\0627\062a', U&'\0648\0646', U&'\064a\0646',
    U&'\064a\0647', U&'\064a\0629', U&'\0647', U&'\0629', U&'\064a'
  ] LOOP
    IF right(w, char_length(affix)) = affix AND char_length(w) >= char_length(affix) + 2 THEN
      w := left(w, char_length(w) - char_length(affix));
    END IF;
  END LOOP;
  RETURN w;
END;
$$;
--> statement-breakpoint
-- Stemming done outside the text search configuration: Arabic words of an Arabic text (the rest of
-- the text, and texts in other languages, are left as they are).
CREATE FUNCTION bluepax_search_stem(locale text, value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
BEGIN ATOMIC
  SELECT CASE
    WHEN lower(split_part(locale, '-', 1)) <> 'ar' THEN value
    ELSE (
      SELECT coalesce(string_agg(
        CASE WHEN m.part[1] ~ '^[ء-يٱ-ۓ]'
          THEN bluepax_search_arabic_word(m.part[1])
          ELSE m.part[1] END,
        '' ORDER BY m.n), '')
      FROM regexp_matches(value, '[ء-يٱ-ۓ]+|[^ء-يٱ-ۓ]+', 'g')
        WITH ORDINALITY AS m(part, n)
    )
  END;
END;
--> statement-breakpoint
-- Chinese, Japanese and Korean are not split into words: every run of Han, kana or Hangul becomes
-- its overlapping two-character pieces ("搜索引擎" → "搜索 索引 引擎"); a one-character run stays
-- as it is. Everything else is left for the text search parser.
CREATE FUNCTION bluepax_search_cjk(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
BEGIN ATOMIC
  SELECT coalesce(string_agg(
    CASE
      WHEN m.part[1] !~ '^[々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]'
        THEN m.part[1]
      WHEN char_length(m.part[1]) = 1 THEN m.part[1]
      ELSE (
        SELECT string_agg(substr(m.part[1], i, 2), ' ' ORDER BY i)
        FROM generate_series(1, char_length(m.part[1]) - 1) AS i
      )
    END,
    ' ' ORDER BY m.n), '')
  FROM regexp_matches(value,
    '[々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]+|[^々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]+',
    'g') WITH ORDINALITY AS m(part, n);
END;
--> statement-breakpoint
-- The last character of every run of two or more Han, kana or Hangul characters. Indexed after the
-- pieces, so a one-character query (a prefix) finds every place the character occurs: as the
-- first character of a piece, or as the last character of a run.
CREATE FUNCTION bluepax_search_run_ends(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
BEGIN ATOMIC
  SELECT coalesce(string_agg(right(m.part[1], 1), ' ' ORDER BY m.n), '')
  FROM regexp_matches(value,
    '[々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]{2,}',
    'g') WITH ORDINALITY AS m(part, n);
END;
--> statement-breakpoint
-- The string values of a JSON array, space-separated (SEO keywords, key takeaways).
CREATE FUNCTION bluepax_search_join(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
BEGIN ATOMIC
  SELECT coalesce(string_agg(e.item, ' ' ORDER BY e.n), '')
  FROM jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS e(item, n);
END;
--> statement-breakpoint
-- The search vector of one text in a content language. Only the first 40,000 characters count, so
-- a vector stays well below PostgreSQL's 1 MB limit (positions stop at 16,383 anyway).
CREATE FUNCTION bluepax_search_vector(locale text, value text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN to_tsvector(
    bluepax_search_config(locale),
    bluepax_search_cjk(bluepax_search_stem(locale, bluepax_search_fold(left(coalesce(value, ''), 40000)))))
  || to_tsvector('pg_catalog.simple',
    bluepax_search_run_ends(bluepax_search_fold(left(coalesce(value, ''), 40000))));
--> statement-breakpoint
-- One query word as a tsquery: folded and stemmed like the texts, Han, kana and Hangul as adjacent
-- pieces, a single such character as a prefix (it also matches the pieces it starts), the rest
-- through the language's configuration; the parts of one word form a phrase (<->). Parts without
-- a letter or digit are left out. Empty when nothing is left (only stop words or punctuation).
CREATE FUNCTION bluepax_search_term(locale text, term text) RETURNS tsquery
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
BEGIN ATOMIC
  SELECT to_tsquery(bluepax_search_config(locale), coalesce(string_agg(
    CASE
      WHEN m.part[1] !~ '^[々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]'
        THEN '''' || replace(replace(m.part[1], '\', '\\'), '''', '''''') || ''''
      WHEN char_length(m.part[1]) = 1 THEN '''' || m.part[1] || ''':*'
      ELSE (
        SELECT string_agg('''' || substr(m.part[1], i, 2) || '''', ' <-> ' ORDER BY i)
        FROM generate_series(1, char_length(m.part[1]) - 1) AS i
      )
    END,
    ' <-> ' ORDER BY m.n), ''))
  FROM regexp_matches(bluepax_search_stem(locale, bluepax_search_fold(term)),
    '[々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]+|[^々-〇぀-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿\U00020000-\U0003134f]+',
    'g') WITH ORDINALITY AS m(part, n)
  WHERE m.part[1] ~ '[[:alnum:]]';
END;
