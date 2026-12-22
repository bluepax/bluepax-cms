// `GET /search` (docs/spec/README.md chapter 17, "站内搜索"; docs/adr/0024): published content of a
// language whose search vector matches every word of `q` — page and post language versions that
// are published, categories and tags with a translation, authors with a public author page and,
// while the catalog module is on, catalog categories with a version and published catalog items
// of enabled types (their model is not searched: that is `q` of the catalog list, docs/adr/0039)
// — leaving out what the SEO panel marks noindex. Best match first (`ts_rank` with length
// normalisation), then newest; each result with an excerpt, a snippet and the matched words in it.
import {
  SEARCH_TYPES,
  type SearchResult,
  type SearchResults,
  type SearchType,
} from '@bluepax/cms-client/contract';
import { schema, type SeoFields } from '@bluepax/db';
import { sql, type SQL } from 'drizzle-orm';
import { entryPath } from '../content/routes.ts';
import { queryTerms, searchQuery } from '../search/query.ts';
import { SEARCHED_LENGTH, snippetOf } from '../search/highlight.ts';
import { DeliveryError, iso, pagination, requestLocale, type DeliveryContext } from './context.ts';
import type { HandlerResult } from './operations.ts';

/** `type`: a comma-separated list of content types; all of them when left out. */
export function searchTypes(value: string | null): SearchType[] {
  if (value === null || value.trim() === '') return [...SEARCH_TYPES];
  const types = new Set<SearchType>();
  for (const part of value.split(',')) {
    const type = part.trim();
    if (!(SEARCH_TYPES as readonly string[]).includes(type)) {
      throw new DeliveryError(
        400,
        'invalid_query',
        `type must be one of ${SEARCH_TYPES.join(', ')}`,
        {
          parameter: 'type',
          types: SEARCH_TYPES,
        },
      );
    }
    types.add(type as SearchType);
  }
  return SEARCH_TYPES.filter((type) => types.has(type));
}

const ms = (value: SQL) => sql`(extract(epoch from ${value}) * 1000)::float8`;
/** Not set to noindex in the SEO panel. */
const indexed = (seo: SQL) => sql`(${seo} -> 'robots' -> 'index') is distinct from 'false'::jsonb`;
const NONE = {
  isHome: sql`false`,
  body: sql`''`,
  excerpt: sql`''`,
  extra: sql`''`,
  list: sql`'[]'::jsonb`,
  cover: sql`null::uuid`,
  /** Catalog entries: what their address needs besides the slug, and the item's model. */
  typeKey: sql`null::text`,
  category: sql`null::text`,
  model: sql`null::text`,
};

interface Columns {
  type: SearchType;
  id: SQL;
  slug: SQL;
  title: SQL;
  vector: SQL;
  published: SQL | null;
  /** Ties of rank: publication, or the last change for categories, tags and authors. */
  sort: SQL;
  updated: SQL;
  seo: SQL;
  /** The texts of the snippet; what a type does not have is left empty. */
  texts: Partial<typeof NONE>;
}

/**
 * One SELECT of a content type, with the same named columns in every one (the type filter may
 * leave out any of them): the order and the paging need only the first group, the results all.
 */
function select(c: Columns, query: SQL, full: boolean): SQL {
  const t = { ...NONE, ...c.texts };
  const order = SEARCH_TYPES.indexOf(c.type);
  const published = c.published ? ms(c.published) : sql`null::float8`;
  return sql`select ${sql.raw(`'${c.type}'`)} as type, ${sql.raw(String(order))} as type_order,
    ${c.id} as id, ${c.slug} as slug, ${c.title} as title, ts_rank(${c.vector}, ${query}, 1) as rank,
    ${published} as published_ms, ${ms(c.sort)} as sort_ms, ${ms(c.updated)} as updated_ms${
      full
        ? sql`, ${t.isHome} as is_home, ${t.body} as body, ${t.excerpt} as excerpt,
    ${t.extra} as extra, ${c.seo} as seo, ${t.list} as list, ${t.cover} as cover,
    ${t.typeKey} as type_key, ${t.category} as category, ${t.model} as model`
        : sql``
    }`;
}

const capped = (column: SQL) => sql`left(${column}, ${sql.raw(String(SEARCHED_LENGTH))})`;

/** The search of one content type in a language. */
const PARTS: Record<SearchType, (query: SQL, locale: string, full: boolean) => SQL> = {
  page: (query, locale, full) => {
    const t = schema.pagesTranslations;
    const p = schema.pages;
    const columns: Columns = {
      type: 'page',
      id: sql`${t.entityId}`,
      slug: sql`${t.slug}`,
      title: sql`${t.title}`,
      vector: sql`${t.searchVector}`,
      published: sql`${t.publishedAt}`,
      sort: sql`${t.publishedAt}`,
      updated: sql`${t.updatedAt}`,
      seo: sql`${t.seo}`,
      texts: { isHome: sql`${p.isHome}`, body: capped(sql`${t.bodyText}`) },
    };
    return sql`${select(columns, query, full)}
      from ${t} join ${p} on ${p.id} = ${t.entityId}
      where ${t.locale} = ${locale} and ${t.status} = 'published'
        and ${t.searchVector} @@ ${query} and ${indexed(sql`${t.seo}`)}`;
  },
  post: (query, locale, full) => {
    const t = schema.postsTranslations;
    const p = schema.posts;
    const columns: Columns = {
      type: 'post',
      id: sql`${t.entityId}`,
      slug: sql`${t.slug}`,
      title: sql`${t.title}`,
      vector: sql`${t.searchVector}`,
      published: sql`${t.publishedAt}`,
      sort: sql`${t.publishedAt}`,
      updated: sql`greatest(${t.updatedAt}, ${p.updatedAt})`,
      seo: sql`${t.seo}`,
      texts: {
        body: capped(sql`${t.bodyText}`),
        excerpt: sql`${t.excerpt}`,
        list: sql`${t.keyTakeaways}`,
        cover: sql`${p.cover}`,
      },
    };
    return sql`${select(columns, query, full)}
      from ${t} join ${p} on ${p.id} = ${t.entityId}
      where ${t.locale} = ${locale} and ${t.status} = 'published'
        and ${t.searchVector} @@ ${query} and ${indexed(sql`${t.seo}`)}`;
  },
  postCategory: (query, locale, full) => term('postCategory', query, locale, full),
  tag: (query, locale, full) => term('tag', query, locale, full),
  author: (query, locale, full) => {
    const t = schema.authorsTranslations;
    const a = schema.authors;
    const columns: Columns = {
      type: 'author',
      id: sql`${t.entityId}`,
      slug: sql`${t.slug}`,
      title: sql`${t.name}`,
      vector: sql`${t.searchVector}`,
      published: null,
      sort: sql`${t.updatedAt}`,
      updated: sql`greatest(${t.updatedAt}, ${a.updatedAt})`,
      seo: sql`${t.seo}`,
      texts: { excerpt: sql`${t.bio}`, extra: sql`${t.jobTitle}` },
    };
    return sql`${select(columns, query, full)}
      from ${t} join ${a} on ${a.id} = ${t.entityId}
      where ${t.locale} = ${locale} and ${a.publicPage}
        and ${t.searchVector} @@ ${query} and ${indexed(sql`${t.seo}`)}`;
  },
  catalogCategory: (query, locale, full) => {
    const t = schema.categoriesTranslations;
    const c = schema.categories;
    const types = schema.catalogTypes;
    const columns: Columns = {
      type: 'catalogCategory',
      id: sql`${t.entityId}`,
      slug: sql`${t.slug}`,
      title: sql`${t.name}`,
      vector: sql`${t.searchVector}`,
      published: null,
      sort: sql`${t.updatedAt}`,
      updated: sql`greatest(${t.updatedAt}, ${c.updatedAt}, ${types.updatedAt})`,
      seo: sql`${t.seo}`,
      texts: {
        excerpt: sql`${t.description}`,
        typeKey: sql`${types.key}`,
        category: sql`${t.slug}`,
      },
    };
    return sql`${select(columns, query, full)}
      from ${t} join ${c} on ${c.id} = ${t.entityId}
        join ${types} on ${types.id} = ${c.catalogTypeId}
      where ${t.locale} = ${locale} and ${types.enabled}
        and ${t.searchVector} @@ ${query} and ${indexed(sql`${t.seo}`)}`;
  },
  catalogItem: (query, locale, full) => {
    const t = schema.catalogItemsTranslations;
    const i = schema.catalogItems;
    const ct = schema.categoriesTranslations;
    const types = schema.catalogTypes;
    const columns: Columns = {
      type: 'catalogItem',
      id: sql`${t.entityId}`,
      slug: sql`${t.slug}`,
      title: sql`${t.name}`,
      vector: sql`${t.searchVector}`,
      published: sql`${t.publishedAt}`,
      sort: sql`${t.publishedAt}`,
      updated: sql`greatest(${t.updatedAt}, ${i.updatedAt}, ${ct.updatedAt}, ${types.updatedAt})`,
      seo: sql`${t.seo}`,
      texts: {
        body: capped(sql`${t.descriptionText}`),
        list: sql`${t.applications}`,
        cover: sql`(${i.gallery} ->> 0)::uuid`,
        typeKey: sql`${types.key}`,
        category: sql`${ct.slug}`,
        model: sql`${i.model}`,
      },
    };
    // The category must have a version in the language: the item's address needs its slug.
    return sql`${select(columns, query, full)}
      from ${t} join ${i} on ${i.id} = ${t.entityId}
        join ${ct} on ${ct.entityId} = ${i.categoryId} and ${ct.locale} = ${t.locale}
        join ${types} on ${types.id} = ${i.catalogTypeId}
      where ${t.locale} = ${locale} and ${t.status} = 'published' and ${types.enabled}
        and ${t.searchVector} @@ ${query} and ${indexed(sql`${t.seo}`)}`;
  },
};

function term(type: 'postCategory' | 'tag', query: SQL, locale: string, full: boolean): SQL {
  const t = type === 'tag' ? schema.tagsTranslations : schema.postCategoriesTranslations;
  const columns: Columns = {
    type,
    id: sql`${t.entityId}`,
    slug: sql`${t.slug}`,
    title: sql`${t.name}`,
    vector: sql`${t.searchVector}`,
    published: null,
    sort: sql`${t.updatedAt}`,
    updated: sql`${t.updatedAt}`,
    seo: sql`${t.seo}`,
    texts: { excerpt: sql`${t.description}` },
  };
  return sql`${select(columns, query, full)}
    from ${t}
    where ${t.locale} = ${locale}
      and ${t.searchVector} @@ ${query} and ${indexed(sql`${t.seo}`)}`;
}

type Row = {
  type: SearchType;
  id: string;
  slug: string;
  title: string;
  rank: number;
  published_ms: number | null;
  is_home: boolean;
  body: string | null;
  excerpt: string;
  extra: string;
  seo: SeoFields;
  list: unknown;
  cover: string | null;
  type_key: string | null;
  category: string | null;
  model: string | null;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** What a result shows as its excerpt, and the texts its snippet is taken from. */
function textsOf(row: Row): { excerpt: string; texts: string[]; fallbacks: string[] } {
  const seo = row.seo;
  const description = seo.metaDescription ?? '';
  const summary = seo.summary ?? '';
  const body = row.body ?? '';
  switch (row.type) {
    case 'page': {
      const excerpt = description || summary;
      return { excerpt, texts: [body, description, summary], fallbacks: [excerpt, body] };
    }
    case 'post': {
      const excerpt = row.excerpt || description;
      return {
        excerpt,
        texts: [body, row.excerpt, description, summary, strings(row.list).join(' ')],
        fallbacks: [excerpt, body],
      };
    }
    case 'catalogItem': {
      const excerpt = summary || description;
      return {
        excerpt,
        texts: [body, summary, description, strings(row.list).join(' ')],
        fallbacks: [excerpt, body],
      };
    }
    case 'postCategory':
    case 'tag':
    case 'catalogCategory':
      return {
        excerpt: row.excerpt,
        texts: [row.excerpt, description, summary],
        fallbacks: [row.excerpt, description],
      };
    case 'author': {
      const excerpt = row.excerpt || row.extra;
      return {
        excerpt,
        texts: [row.excerpt, row.extra, description, summary],
        fallbacks: [excerpt, description],
      };
    }
  }
}

export async function search(
  ctx: DeliveryContext,
  params: URLSearchParams,
): Promise<HandlerResult> {
  const terms = queryTerms(params.get('q'));
  const locale = requestLocale(ctx, params.get('locale'));
  // The catalog's types find nothing while its module is off.
  const types = searchTypes(params.get('type')).filter(
    (type) => ctx.active.has('catalog') || (type !== 'catalogCategory' && type !== 'catalogItem'),
  );
  const { page, pageSize, offset } = pagination(params);
  const empty: SearchResults = { items: [], page, pageSize, total: 0 };

  const words = await searchQuery(ctx.db, locale, terms);
  if (!words.query || types.length === 0) return { body: empty, lastModified: null };
  const query = sql`${words.query}::tsquery`;
  const union = (full: boolean) =>
    sql.join(
      types.map((type) => sql`(${PARTS[type](query, locale, full)})`),
      sql` union all `,
    );

  const counted = await ctx.db.execute<{ n: number; latest: number | null }>(
    sql`select count(*)::int as n, max(updated_ms) as latest from (${union(false)}) r`,
  );
  const total = counted.rows[0]?.n ?? 0;
  const latest = counted.rows[0]?.latest ?? null;
  const lastModified = latest === null ? null : new Date(latest);
  if (total === 0 || offset >= total) {
    return { body: { ...empty, total }, lastModified };
  }

  const found = await ctx.db.execute<Row>(sql`select * from (${union(true)}) r
    order by rank desc, sort_ms desc nulls last, type_order, id
    limit ${pageSize} offset ${offset}`);
  const rows = found.rows;
  await ctx.media.load(rows.map((row) => row.cover));
  const items = rows.map((row): SearchResult => {
    const { excerpt, texts, fallbacks } = textsOf(row);
    const { snippet, highlights } = snippetOf(texts, fallbacks, words.terms, locale);
    const route = row.type === 'page' && row.is_home ? 'home' : row.type;
    return {
      type: row.type,
      id: row.id,
      locale,
      slug: row.slug,
      path: entryPath(ctx.routing.templates, {
        type: row.type,
        route,
        id: row.id,
        locale,
        slug: row.slug,
        ...(row.type_key !== null && { typeKey: row.type_key }),
        ...(row.category !== null && { category: row.category }),
      }),
      title: row.title,
      excerpt,
      snippet,
      highlights,
      publishedAt: iso(row.published_ms === null ? null : new Date(row.published_ms)),
      cover: ctx.media.get(row.cover),
      model: row.type === 'catalogItem' ? (row.model ?? '') : null,
    };
  });
  return { body: { items, page, pageSize, total }, lastModified };
}
