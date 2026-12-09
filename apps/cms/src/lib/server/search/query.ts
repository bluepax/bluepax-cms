// The query of `GET /search` (docs/adr/0024): words separated by white space (full-width spaces
// included), all of which must match. Each word becomes a tsquery in the database, through the
// same folding, stemming and splitting as the indexed texts; words that leave nothing (stop
// words, punctuation) are dropped.
import { SEARCH_MAX_LENGTH, SEARCH_MAX_TERMS } from '@bluepax/cms-client/contract';
import type { Executor } from '@bluepax/db';
import { sql } from 'drizzle-orm';
import { DeliveryError } from '../delivery/context.ts';

/** The words of `q`; 400 when it is empty or too long. */
export function queryTerms(q: string | null): string[] {
  const value = (q ?? '').trim();
  if (value === '') {
    throw new DeliveryError(400, 'invalid_query', 'q is required', { parameter: 'q' });
  }
  const terms = value.split(/\s+/u);
  if (value.length > SEARCH_MAX_LENGTH || terms.length > SEARCH_MAX_TERMS) {
    throw new DeliveryError(
      400,
      'query_too_long',
      `q may have at most ${SEARCH_MAX_LENGTH} characters and ${SEARCH_MAX_TERMS} words`,
      { parameter: 'q', maxLength: SEARCH_MAX_LENGTH, maxTerms: SEARCH_MAX_TERMS },
    );
  }
  return terms;
}

export interface SearchTerms {
  /** The words that still mean something, for highlighting. */
  terms: string[];
  /** Their tsqueries joined with `&`, as text; empty when no word is left. */
  query: string;
}

/** The tsquery of the words in a content language. */
export async function searchQuery(
  db: Executor,
  locale: string,
  terms: readonly string[],
): Promise<SearchTerms> {
  const result = await db.execute<{ term: string; query: string }>(sql`
    SELECT u.term, bluepax_search_term(${locale}, u.term)::text AS query
    FROM jsonb_array_elements_text(${JSON.stringify(terms)}::jsonb) WITH ORDINALITY AS u(term, n)
    ORDER BY u.n`);
  const kept = result.rows.filter((row) => row.query !== '');
  return {
    terms: kept.map((row) => row.term),
    query: kept.map((row) => `(${row.query})`).join(' & '),
  };
}
