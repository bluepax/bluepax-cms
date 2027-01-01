// What a frontend path shows (chapter 20, frontend checklist step 2): `/routes/resolve` says what
// the path is, then the matching endpoint gives the content.
import {
  catalogListQuery,
  isCmsError,
  knownBlock,
  type Author,
  type CatalogCategory,
  type CatalogCategoryList,
  type CatalogItem,
  type CatalogItemList,
  type CatalogItemListQuery,
  type CmsClient,
  type CmsErrorKind,
  type ListPage,
  type Page,
  type Post,
  type PostList,
  type Resolution,
  type Site,
  type Term,
  type TermList,
} from '@bluepax/cms-client';
import { error, redirect } from '@sveltejs/kit';

export const POSTS_PER_PAGE = 10;
export const ITEMS_PER_PAGE = 12;
export const CATEGORIES_PER_PAGE = 24;

export type View =
  | { kind: 'page'; page: Page }
  | { kind: 'post'; post: Post }
  | { kind: 'postList'; list: ListPage; posts: PostList }
  | { kind: 'postCategoryList'; list: ListPage; categories: TermList }
  | { kind: 'postCategory' | 'tag'; term: Term; posts: PostList }
  | { kind: 'author'; author: Author; posts: PostList }
  | { kind: 'catalogType'; catalog: CatalogCategoryList; items: CatalogItemList | null }
  | { kind: 'catalogCategory'; category: CatalogCategory; items: CatalogItemList }
  | { kind: 'catalogItem'; item: CatalogItem };

export type Found = Extract<Resolution, { status: 200 }>;

const UNAVAILABLE = new Set<CmsErrorKind>(['network', 'timeout', 'server', 'rate_limited']);

/**
 * Turns a failed CMS call into this frontend's answer: 404 / 410 for content that is not
 * there, 503 with `Retry-After` while the CMS is unreachable (checklist step 7), else a 500.
 */
export function cmsFailure(cause: unknown, locals: App.Locals): never {
  if (isCmsError(cause)) {
    if (cause.kind === 'not_found') error(404, 'Not found', { code: 'not_found' });
    if (cause.kind === 'gone') error(410, 'Gone', { code: 'gone' });
    if (UNAVAILABLE.has(cause.kind)) {
      console.error(`[cms] ${cause.kind} ${cause.code}: ${cause.url}`);
      locals.retryAfter = cause.retryAfter ?? 30;
      error(503, 'Service unavailable', { code: 'unavailable' });
    }
    if (cause.kind === 'unauthorized' || cause.kind === 'forbidden') {
      console.error(`[cms] ${cause.code}: check BLUEPAX_DELIVERY_TOKEN (${cause.message})`);
    }
  }
  throw cause;
}

/** Awaits a CMS call; failures become this frontend's HTTP errors. */
export async function fromCms<T>(call: Promise<T>, locals: App.Locals): Promise<T> {
  try {
    return await call;
  } catch (cause) {
    cmsFailure(cause, locals);
  }
}

/**
 * The site settings in a language. The first path segment is the language under every route
 * template (`{locale}` comes first); other paths (`/`, `/preview`, `/favicon.ico`) get the
 * primary language.
 */
export async function siteFor(client: CmsClient, locale: string | undefined): Promise<Site> {
  if (!locale) return client.getSite();
  try {
    return await client.getSite({ locale });
  } catch (cause) {
    if (isCmsError(cause) && cause.code === 'invalid_locale') return client.getSite();
    throw cause;
  }
}

export function directionOf(site: Site, locale: string): 'ltr' | 'rtl' {
  const lower = locale.toLowerCase();
  return site.languages.content.find((l) => l.code.toLowerCase() === lower)?.dir ?? 'ltr';
}

/** Block types this frontend does not know are skipped; the server log says which (chapter 15). */
export function logUnknownBlocks(page: Page): void {
  for (const block of page.blocks) {
    if (!knownBlock(block)) console.warn(`[cms] unknown block type ${block.type} on ${page.path}`);
  }
}

/**
 * A page of a list; 404 for a page after its last one. Page 1 is always there: an empty list says
 * so itself.
 */
async function pageOf<T extends { items: unknown[]; page: number }>(call: Promise<T>): Promise<T> {
  const list = await call;
  if (list.page > 1 && list.items.length === 0) error(404, 'Not found', { code: 'not_found' });
  return list;
}

/** A page of a catalog type's items; 400 for a filter it does not have (an old address). */
async function catalogItems(
  client: CmsClient,
  type: string,
  query: CatalogItemListQuery,
): Promise<CatalogItemList> {
  const items = client.listCatalogItems(type, { ...query, pageSize: ITEMS_PER_PAGE });
  return pageOf(
    items.catch((cause: unknown) => {
      if (isCmsError(cause) && cause.code === 'invalid_query') {
        error(400, 'Bad request', { code: 'bad_request' });
      }
      throw cause;
    }),
  );
}

/**
 * The content of a resolved path; `page` is the page of a list (all posts, those of a category,
 * tag or author, all categories); it goes along as `listPage`, so that the CMS gives the `seo`
 * object of that page (canonical, hreflang and JSON-LD with `?page=N`). `params` is the address's
 * own query: the filters of a catalog category page. A type this frontend does not know, from a
 * newer CMS, is a 404.
 */
export async function viewOf(
  client: CmsClient,
  route: Found,
  page: number,
  params: URLSearchParams,
): Promise<View> {
  const { locale, slug } = route;
  const paging = { locale, page, pageSize: POSTS_PER_PAGE };
  const listing = { listPage: page, listPageSize: POSTS_PER_PAGE };
  switch (route.type) {
    case 'page': {
      const found = await client.getPage(slug, { locale });
      logUnknownBlocks(found);
      return { kind: 'page', page: found };
    }
    case 'post':
      return { kind: 'post', post: await client.getPost(slug, { locale }) };
    case 'postList': {
      const [list, posts] = await Promise.all([
        client.getListPage('postList', { locale, ...listing }),
        pageOf(client.listPosts(paging)),
      ]);
      return { kind: 'postList', list, posts };
    }
    case 'postCategoryList': {
      const [list, categories] = await Promise.all([
        client.getListPage('postCategoryList', {
          locale,
          listPage: page,
          listPageSize: CATEGORIES_PER_PAGE,
        }),
        pageOf(client.listPostCategories({ locale, page, pageSize: CATEGORIES_PER_PAGE })),
      ]);
      return { kind: 'postCategoryList', list, categories };
    }
    case 'postCategory':
    case 'tag': {
      const [terms, posts] = await Promise.all([
        route.type === 'tag'
          ? client.listTags({ locale, slug, ...listing })
          : client.listPostCategories({ locale, slug, ...listing }),
        pageOf(
          client.listPosts({
            ...paging,
            ...(route.type === 'tag' ? { tag: slug } : { category: slug }),
          }),
        ),
      ]);
      const term = terms.items[0];
      if (!term) error(404, 'Not found', { code: 'not_found' });
      return { kind: route.type, term, posts };
    }
    case 'author': {
      const [author, posts] = await Promise.all([
        client.getAuthor(slug, { locale, ...listing }),
        pageOf(client.listPosts({ ...paging, author: slug })),
      ]);
      return { kind: 'author', author, posts };
    }
    case 'catalogType': {
      const catalog = await client.listCatalogCategories(slug, { locale });
      // The selector bar of a Hero block sends its choice here: a category goes on to that
      // category's page with the filters, filters alone list the matching items of the type.
      const chosen = catalog.categories.find((c) => c.slug === params.get('category'));
      const filters = new URLSearchParams(params);
      filters.delete('category');
      for (const [name, value] of [...filters]) if (value === '') filters.delete(name, value);
      if (chosen) redirect(303, `${chosen.path}${filters.size > 0 ? `?${filters}` : ''}`);
      const query = catalogListQuery(filters);
      // `page` and `sort` alone choose nothing: the address is still that of the categories.
      if (!query.q && !query.brand && !query.specs) {
        return { kind: 'catalogType', catalog, items: null };
      }
      const items = await catalogItems(client, slug, { ...query, locale, page });
      return { kind: 'catalogType', catalog, items };
    }
    case 'catalogCategory': {
      // The filter form uses the API's parameter names, so the address's query passes through.
      const query = catalogListQuery(params);
      // A filtered or sorted list stays a variant of the plain category page: no page of its own.
      const plain = !query.q && !query.brand && !query.specs && !query.sort;
      const [categories, items] = await Promise.all([
        client.listCatalogCategories(route.catalogType!, {
          locale,
          slug,
          ...(plain && { listPage: page, listPageSize: ITEMS_PER_PAGE }),
        }),
        catalogItems(client, route.catalogType!, { ...query, locale, category: slug, page }),
      ]);
      const category = categories.categories[0];
      if (!category) error(404, 'Not found', { code: 'not_found' });
      return { kind: 'catalogCategory', category, items };
    }
    case 'catalogItem':
      return {
        kind: 'catalogItem',
        item: await client.getCatalogItem(route.catalogType!, slug, { locale }),
      };
    default:
      console.warn(`[cms] unknown content type ${(route as Found).type} at ${route.path}`);
      error(404, 'Not found', { code: 'not_found' });
  }
}
