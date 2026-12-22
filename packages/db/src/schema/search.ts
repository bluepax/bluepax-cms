// Full-text search columns (docs/spec/README.md chapter 24, "全文检索"; docs/adr/0024). Every
// routable translation table has a stored generated `search_vector` with a GIN index. It is
// computed by the database functions of the core migration `0005_search_functions`, which also
// prepare the query words, so the text is folded and split the same way on both sides.
// No tables here: the columns belong to the module tables.
import { sql, type SQL } from 'drizzle-orm';
import { customType } from 'drizzle-orm/pg-core';

/** PostgreSQL's `tsvector`; the application never writes it, the database generates it. */
export const tsvector = customType<{ data: string }>({
  dataType: () => 'tsvector',
});

/** Text fields of one weight: plain text columns or SQL expressions. */
type Fields = readonly string[];

/** One text column by name, `''` when NULL; `seo` keys are read from the JSONB column. */
function field(name: string): string {
  if (name.startsWith('seo.')) {
    const key = name.slice(4);
    return key === 'keywords'
      ? `bluepax_search_join("seo"->'keywords')`
      : `coalesce("seo"->>'${key}', '')`;
  }
  // JSONB arrays of short texts.
  if (name === 'key_takeaways' || name === 'applications') return `bluepax_search_join("${name}")`;
  return `coalesce("${name}", '')`;
}

function weighted(fields: Fields, weight: 'A' | 'B' | 'C'): string {
  const text = fields.map(field).join(` || ' ' || `);
  return `setweight(bluepax_search_vector("locale", ${text}), '${weight}')`;
}

/**
 * The generation expression of a `search_vector`: A = title or name, B = summaries, C = body
 * text. Column names are those of the table it is used on (the row's own `locale` picks the
 * text search configuration).
 */
export function searchVectorOf(weights: { a: Fields; b: Fields; c?: Fields }): SQL {
  const parts = [weighted(weights.a, 'A'), weighted(weights.b, 'B')];
  if (weights.c) parts.push(weighted(weights.c, 'C'));
  return sql.raw(parts.join(' || '));
}

/** The SEO texts every translation table adds to its B weight. */
export const SEO_SEARCH_FIELDS = ['seo.metaDescription', 'seo.summary', 'seo.keywords'] as const;
