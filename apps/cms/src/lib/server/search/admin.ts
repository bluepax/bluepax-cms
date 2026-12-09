// The search box of the admin lists (pages, posts, the post picker, categories, tags;
// docs/adr/0024): the title or name or the slug contains the query. Editors must find versions
// that are not live, so the search vectors (live rows only, no working copies) are not used, but
// both sides go through `bluepax_search_fold`: case, accents and Arabic variants do not matter.
// The query is folded first and then escaped, so a full-width `％` is a literal percent sign too.
import type { AnyColumn, SQL } from 'drizzle-orm';
import { or, sql } from 'drizzle-orm';

/** Any of the columns contains `query`, folded on both sides. */
export function containsFolded(columns: readonly AnyColumn[], query: string): SQL {
  const pattern = sql`'%' || replace(replace(replace(bluepax_search_fold(${query}), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`;
  return or(...columns.map((column) => sql`bluepax_search_fold(${column}) like ${pattern}`))!;
}
