// The `seo` object of page N of a list (docs/spec/README.md chapter 17, "SEO 数据与事件";
// docs/adr/0086). Which page of a list a frontend shows, and how many entries it puts on one, only
// the frontend knows: it says so with `listPage` and `listPageSize` when it asks for what the list
// belongs to (a list page, category, tag, author, catalog type or catalog category). Without them,
// and on page 1, the addresses in `seo` are the content's own, as they always were.
import { schema } from '@bluepax/db';
import { and, count, eq, type SQL } from 'drizzle-orm';
import type { ContentRef } from '../content/routes.ts';
import { DEFAULT_PAGE_SIZE, integerParam, MAX_PAGE, MAX_PAGE_SIZE } from './context.ts';
import type { DeliveryContext } from './context.ts';

/** The query parameter of a frontend list's page number; page 1 has none. */
const PAGE_PARAM = 'page';

/** The page of a list, and the languages whose list is long enough to have it. */
export interface ListingPage {
  page: number;
  locales: ReadonlySet<string>;
}

/** `listPage` / `listPageSize`, or null for page 1, whose address has no page number. */
export function listingParams(params: URLSearchParams): { page: number; pageSize: number } | null {
  const page = integerParam(params, 'listPage', 1, MAX_PAGE);
  const pageSize = integerParam(params, 'listPageSize', DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  return page === 1 ? null : { page, pageSize };
}

/** A list's address on a page. */
export function pagedUrl(url: string, listing: ListingPage | null | undefined): string {
  return listing ? `${url}?${PAGE_PARAM}=${listing.page}` : url;
}

/** How many entries the list of some content has in each language: what the endpoint lists. */
async function totals(
  ctx: DeliveryContext,
  ref: ContentRef,
): Promise<{ locale: string; n: number }[]> {
  const posts = schema.postsTranslations;
  const published = eq(posts.status, 'published');
  /** Published posts linked to a category, tag or author. */
  const linked = (
    link:
      typeof schema.postCategoryLinks | typeof schema.postTagLinks | typeof schema.postAuthorLinks,
    of: SQL,
  ) =>
    ctx.db
      .select({ locale: posts.locale, n: count() })
      .from(posts)
      .innerJoin(link as typeof schema.postTagLinks, eq(link.postId, posts.entityId))
      .where(and(published, of))
      .groupBy(posts.locale);
  /** Published items in the languages their category has a version in, as `/items` lists them. */
  const items = (of: SQL) => {
    const i = schema.catalogItems;
    const it = schema.catalogItemsTranslations;
    const ct = schema.categoriesTranslations;
    return ctx.db
      .select({ locale: it.locale, n: count() })
      .from(it)
      .innerJoin(i, eq(i.id, it.entityId))
      .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, it.locale)))
      .where(and(eq(it.status, 'published'), of))
      .groupBy(it.locale);
  };
  switch (ref.type) {
    case 'postList':
      return ctx.db
        .select({ locale: posts.locale, n: count() })
        .from(posts)
        .where(published)
        .groupBy(posts.locale);
    case 'postCategoryList': {
      const t = schema.postCategoriesTranslations;
      return ctx.db.select({ locale: t.locale, n: count() }).from(t).groupBy(t.locale);
    }
    case 'postCategory':
      return linked(schema.postCategoryLinks, eq(schema.postCategoryLinks.categoryId, ref.id));
    case 'tag':
      return linked(schema.postTagLinks, eq(schema.postTagLinks.tagId, ref.id));
    case 'author':
      return linked(schema.postAuthorLinks, eq(schema.postAuthorLinks.authorId, ref.id));
    case 'catalogType':
      return items(eq(schema.catalogItems.catalogTypeId, ref.id));
    case 'catalogCategory':
      return items(eq(schema.catalogItems.categoryId, ref.id));
    default:
      return [];
  }
}

/** The page of the list of `ref` that a request asks the `seo` object for; null on page 1. */
export async function listingPage(
  ctx: DeliveryContext,
  ref: ContentRef,
  params: URLSearchParams,
): Promise<ListingPage | null> {
  const asked = listingParams(params);
  if (!asked) return null;
  const rows = await totals(ctx, ref);
  return {
    page: asked.page,
    locales: new Set(
      rows.filter((row) => row.n > (asked.page - 1) * asked.pageSize).map((row) => row.locale),
    ),
  };
}
