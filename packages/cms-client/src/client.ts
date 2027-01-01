// Typed client of the BluePax CMS Delivery API v1 (docs/spec/README.md chapter 15 and 17, docs/adr/0013).
// Server-side only: the Delivery Token must never reach a browser. Uses the standard `fetch`, or
// one passed in (SvelteKit's `event.fetch`, a test double, …).
import { apiRoot, isBrowser } from './api-root.ts';
import { CmsError, errorFromResponse } from './errors.ts';
import type { ResponseCache, CachedResponse } from './cache.ts';
import type {
  Author,
  AuthorList,
  BlockSchemas,
  CatalogCategoryList,
  CatalogItem,
  CatalogItemList,
  DeliveryEvent,
  EventsResult,
  Feed,
  ListPage,
  Llms,
  Page,
  Post,
  PostList,
  Preview,
  RedirectList,
  Network,
  RegionList,
  Resolution,
  SearchResults,
  CrawlerList,
  Robots,
  Site,
  SitemapIndex,
  SitemapSegment,
  TermList,
} from './contract.ts';
import {
  DELIVERY_API_PREFIX,
  DELIVERY_ENDPOINTS,
  OPENAPI_PATH,
  type OperationId,
} from './endpoints.ts';
import type { ListPageType } from './routes.ts';
import type { SearchType } from './search.ts';
import type { SitemapType } from './seo-constants.ts';

/** Any `fetch`-compatible function: the global one, SvelteKit's `event.fetch`, undici's, … */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface CmsClientOptions {
  /** The CMS's public URL, e.g. `https://cms.example.com`; the client adds `/api/delivery/v1`. */
  baseUrl: string;
  /** A Delivery Token with the `delivery:read` scope, from the CMS's "接入与 API" page. */
  token: string;
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike | undefined;
  /** Milliseconds before a request is given up (`kind: 'timeout'`); 0 for none. Default 10 000. */
  timeout?: number | undefined;
  /** Keeps responses with their `ETag` and revalidates them with `If-None-Match`. */
  cache?: ResponseCache | undefined;
  /**
   * With a `cache`: when the CMS cannot be reached, times out or answers 5xx, return the cached
   * body of the same request instead of throwing (chapter 20, frontend checklist step 7).
   */
  staleIfError?: boolean | undefined;
  /** Called whenever a stale body is returned instead of an error. */
  onStale?: ((info: { url: string; error: CmsError; storedAt: number }) => void) | undefined;
  /**
   * The client refuses to run where `window` and `document` exist, so a token cannot end up in
   * browser code by accident. Set this only for a trusted non-browser runtime that defines them.
   */
  dangerouslyAllowBrowser?: boolean | undefined;
}

export interface RequestOptions {
  signal?: AbortSignal | undefined;
}

export interface LocaleQuery {
  /** Content language (BCP 47, any case); the primary language when left out. */
  locale?: string | undefined;
}

export interface PagingQuery {
  /** 1–10 000, default 1. */
  page?: number | undefined;
  /** 1–100, default 20. */
  pageSize?: number | undefined;
}

/**
 * For the `seo` object of page N of a list on your frontend (`?page=N`): with these the addresses in
 * `seo` (canonical, `og.url`, hreflang, JSON-LD) are those of that page, without the languages
 * that have no such page. Leave both out while the list is filtered or sorted. A CMS older than
 * this option ignores it.
 */
export interface ListingQuery {
  /** The page of the list your page shows, default 1. */
  listPage?: number | undefined;
  /** How many entries your page shows: the `pageSize` you list with. Default 20. */
  listPageSize?: number | undefined;
}

export interface PostListQuery extends LocaleQuery, PagingQuery {
  /** Only posts in the category with this slug. */
  category?: string | undefined;
  /** Only posts with the tag with this slug. */
  tag?: string | undefined;
  /** Only posts by the author with this slug. */
  author?: string | undefined;
}

/** `listPage` is the page of the posts of the term `slug` names; without `slug` it does nothing. */
export interface TermListQuery extends LocaleQuery, PagingQuery, ListingQuery {
  /** Only the term with this slug (for a category or tag page's `seo`). */
  slug?: string | undefined;
}

export type AuthorListQuery = LocaleQuery & PagingQuery;

/** `listPage` is the page of the items of the type or, with `slug`, of that category. */
export interface CatalogCategoryListQuery extends LocaleQuery, ListingQuery {
  /** Only the category with this slug (for a category page's `seo`). */
  slug?: string | undefined;
}

/** The filter of one spec: option keys of an enum spec (any of them), or bounds of a number. */
export type CatalogSpecFilter =
  | string
  | readonly string[]
  | { min?: number | string | undefined; max?: number | string | undefined };

export interface CatalogItemListQuery extends LocaleQuery, PagingQuery {
  /** Only items of the category with this slug. */
  category?: string | undefined;
  /** Only items of these brands (keys, any of them). */
  brand?: string | readonly string[] | undefined;
  /**
   * Filters by spec key, sent as `spec.<key>`, `spec.<key>.min` and `spec.<key>.max`. Only what
   * the list's `filters` name can be filtered by: the API answers 400 for anything else.
   */
  specs?: Record<string, CatalogSpecFilter | undefined> | undefined;
  /** Model (without case, spaces and punctuation, small typing errors allowed) or name. */
  q?: string | undefined;
  /** `order` (the editors' order, the default), `newest` or `name`; with `q`, best match first. */
  sort?: 'order' | 'newest' | 'name' | undefined;
}

const SPEC_PARAM = /^spec\.([a-z][a-z0-9-]*)(\.min|\.max)?$/;

/**
 * The catalog filters of a frontend page's own query string, for `listCatalogItems`: a page
 * whose filter form uses the API's parameter names (`brand`, `spec.<key>`, `spec.<key>.min`,
 * `spec.<key>.max`, `q`, `sort`, `page`) passes its `url.searchParams` through this. Empty
 * fields and other parameters are left out.
 */
export function catalogListQuery(
  params: Pick<URLSearchParams, 'get' | 'getAll' | 'keys'>,
): CatalogItemListQuery {
  const list = (name: string) =>
    params
      .getAll(name)
      .flatMap((value) => value.split(','))
      .map((value) => value.trim())
      .filter((value) => value !== '');
  const specs: Record<string, CatalogSpecFilter> = {};
  for (const name of new Set(params.keys())) {
    const match = SPEC_PARAM.exec(name);
    if (!match) continue;
    const key = match[1]!;
    if (match[2]) {
      const value = (params.get(name) ?? '').trim();
      if (value === '') continue;
      const current = specs[key];
      const range = typeof current === 'object' && !Array.isArray(current) ? current : {};
      specs[key] = { ...range, [match[2] === '.min' ? 'min' : 'max']: value };
    } else {
      const values = list(name);
      if (values.length > 0) specs[key] = values;
    }
  }
  const brand = list('brand');
  const q = (params.get('q') ?? '').trim();
  const sort = params.get('sort');
  const page = Number(params.get('page'));
  return {
    ...(brand.length > 0 && { brand }),
    ...(Object.keys(specs).length > 0 && { specs }),
    ...(q !== '' && { q }),
    ...((sort === 'order' || sort === 'newest' || sort === 'name') && { sort }),
    ...(Number.isInteger(page) && page > 1 && { page }),
  };
}

export interface SitemapSegmentQuery {
  /** Segment of the type, from 1 (see `getSitemapIndex`). */
  page?: number | undefined;
}

export interface RedirectListQuery {
  page?: number | undefined;
  /** 1–5000, default 1000. */
  pageSize?: number | undefined;
}

export interface SearchQuery extends LocaleQuery, PagingQuery {
  /** The words to find, all of them (at most 200 characters and 10 words). */
  q: string;
  /** Only these content types; all of them when left out or an empty list. */
  type?: SearchType | readonly SearchType[] | undefined;
}

/** A 404 the frontend answered, for `reportNotFound`. */
export interface NotFoundReport {
  /** The requested path, with its query if any. */
  path: string;
  /** The visitor's `Referer`, if any. */
  referrer?: string | null | undefined;
  /** The visitor's `User-Agent`, if any. */
  userAgent?: string | null | undefined;
}

/** A request of a crawler the frontend answered, for `reportCrawlerVisit`. */
export interface CrawlerVisitReport {
  /** The requested path, with its query if any. */
  path: string;
  /** The status code of the answer. */
  status: number;
  /** The request's `User-Agent`. */
  userAgent: string;
  /** The address the request came from (`createClientAddressResolver`), if known. */
  ip?: string | null | undefined;
  /** When it happened; now unless given. */
  at?: Date | string | undefined;
}

/** A request the frontend answered with a 301 from the redirect table, for `reportRedirectHit`. */
export interface RedirectHitReport {
  /** The requested path (the entry's `from`). */
  path: string;
  /** When it happened; now unless given. */
  at?: Date | string | undefined;
}

/** The event of a crawler's request, for batches sent with `reportEvents`. */
export function crawlerVisitEvent(report: CrawlerVisitReport): DeliveryEvent {
  return {
    type: 'crawler_visit',
    path: report.path.slice(0, 2000),
    status: report.status,
    userAgent: report.userAgent.slice(0, 1000),
    ip: report.ip ?? null,
    at: new Date(report.at ?? Date.now()).toISOString(),
  };
}

/** The event of a hit of a 301 entry, for batches sent with `reportEvents`. */
export function redirectHitEvent(report: RedirectHitReport): DeliveryEvent {
  return {
    type: 'redirect_hit',
    path: report.path.slice(0, 2000),
    at: new Date(report.at ?? Date.now()).toISOString(),
  };
}

type Query = Record<string, string | number | undefined>;

export const DEFAULT_TIMEOUT = 10_000;

function hasNoStore(response: Response): boolean {
  const value = response.headers.get('cache-control');
  return value !== null && value.split(',').some((d) => d.trim().toLowerCase() === 'no-store');
}

interface Shared {
  root: string;
  token: string;
  timeout: number;
  cache: ResponseCache | undefined;
  staleIfError: boolean;
  onStale: CmsClientOptions['onStale'];
}

export class CmsClient {
  readonly #options: CmsClientOptions;
  readonly #shared: Shared;
  readonly #fetch: FetchLike;

  constructor(options: CmsClientOptions) {
    this.#options = options;
    if (isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new Error(
        'The BluePax CMS client runs on the server only: a Delivery Token must never reach a browser',
      );
    }
    if (typeof options.token !== 'string' || options.token.trim() === '') {
      throw new TypeError('token is required (a Delivery Token from the CMS)');
    }
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('timeout must be >= 0');
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') throw new TypeError('no fetch function is available');
    this.#fetch = fetchFn;
    this.#shared = {
      root: apiRoot(options.baseUrl, DELIVERY_API_PREFIX),
      token: options.token.trim(),
      timeout,
      cache: options.cache,
      staleIfError: options.staleIfError ?? false,
      onStale: options.onStale,
    };
  }

  /**
   * A client that sends its requests through `fetch` (e.g. SvelteKit's `event.fetch`), with this
   * one's settings and the same cache.
   */
  withFetch(fetch: FetchLike): CmsClient {
    return new CmsClient({ ...this.#options, fetch });
  }

  /** The API root, e.g. `https://cms.example.com/api/delivery/v1`. */
  get apiUrl(): string {
    return this.#shared.root;
  }

  /** `GET /site`: site settings, publisher, navigation, route templates and media origin. */
  getSite(query: LocaleQuery = {}, options?: RequestOptions): Promise<Site> {
    return this.#call('getSite', {}, { ...query }, options);
  }

  /**
   * `GET /routes/resolve`: what a frontend path is. Always resolves when the API answers; the
   * outcome is in `status` (200 with the content, 301 with `location`, 410 for deleted content,
   * 404).
   */
  resolveRoute(path: string, options?: RequestOptions): Promise<Resolution> {
    return this.#call('resolveRoute', {}, { path }, options);
  }

  /** `GET /pages/{slug}`: a published block page. */
  getPage(slug: string, query: LocaleQuery = {}, options?: RequestOptions): Promise<Page> {
    return this.#call('getPage', { slug }, { ...query }, options);
  }

  /** `GET /posts`: published posts, newest first, optionally of one category, tag or author. */
  listPosts(query: PostListQuery = {}, options?: RequestOptions): Promise<PostList> {
    return this.#call('listPosts', {}, { ...query }, options);
  }

  /** `GET /posts/{slug}`: a published post. */
  getPost(slug: string, query: LocaleQuery = {}, options?: RequestOptions): Promise<Post> {
    return this.#call('getPost', { slug }, { ...query }, options);
  }

  /** `GET /post-categories`: categories in the editors' order. */
  listPostCategories(query: TermListQuery = {}, options?: RequestOptions): Promise<TermList> {
    return this.#call('listPostCategories', {}, { ...query }, options);
  }

  /**
   * `GET /list-pages/{type}`: the title, address and `seo` of the page of all posts (`postList`)
   * or of all post categories (`postCategoryList`), which `resolveRoute` names without an ID.
   * What it lists comes from `listPosts` and `listPostCategories`. 404 in a language without such
   * a page, and for one whose route template is empty.
   */
  getListPage(
    type: ListPageType,
    query: LocaleQuery & ListingQuery = {},
    options?: RequestOptions,
  ): Promise<ListPage> {
    return this.#call('getListPage', { type }, { ...query }, options);
  }

  /** `GET /tags`: tags by name. */
  listTags(query: TermListQuery = {}, options?: RequestOptions): Promise<TermList> {
    return this.#call('listTags', {}, { ...query }, options);
  }

  /** `GET /authors`: authors with a public author page, by name. */
  listAuthors(query: AuthorListQuery = {}, options?: RequestOptions): Promise<AuthorList> {
    return this.#call('listAuthors', {}, { ...query }, options);
  }

  /** `GET /authors/{slug}`: an author with a public author page. */
  getAuthor(
    slug: string,
    query: LocaleQuery & ListingQuery = {},
    options?: RequestOptions,
  ): Promise<Author> {
    return this.#call('getAuthor', { slug }, { ...query }, options);
  }

  /**
   * `GET /regions`: the regions with their offices and the relation types, in one language.
   * 404 while the regions module is off.
   */
  listRegions(query: LocaleQuery = {}, options?: RequestOptions): Promise<RegionList> {
    return this.#call('listRegions', {}, { ...query }, options);
  }

  /**
   * `GET /catalog/{type}/categories`: a catalog type (by its key, e.g. `products`) and its
   * categories in a language, in the editors' order. 404 for a type that is not enabled and
   * while the catalog module is off.
   */
  listCatalogCategories(
    type: string,
    query: CatalogCategoryListQuery = {},
    options?: RequestOptions,
  ): Promise<CatalogCategoryList> {
    return this.#call('listCatalogCategories', { type }, { ...query }, options);
  }

  /**
   * `GET /catalog/{type}/items`: published items of a catalog type as cards, optionally of one
   * category and filtered by brand, specs and `q`; `filters` in the answer says what the list
   * can be filtered by. Lists with `q` are not kept in the response cache.
   */
  listCatalogItems(
    type: string,
    query: CatalogItemListQuery = {},
    options?: RequestOptions,
  ): Promise<CatalogItemList> {
    const { brand, specs, ...rest } = query;
    const extra: [string, string][] = [];
    for (const [key, filter] of Object.entries(specs ?? {})) {
      if (filter === undefined) continue;
      if (typeof filter === 'string' || Array.isArray(filter)) {
        const keys = [filter].flat().filter((value) => value !== '');
        if (keys.length > 0) extra.push([`spec.${key}`, keys.join(',')]);
      } else {
        const range = filter as { min?: number | string; max?: number | string };
        for (const bound of ['min', 'max'] as const) {
          const value = range[bound];
          if (value !== undefined && value !== '') extra.push([`spec.${key}.${bound}`, `${value}`]);
        }
      }
    }
    // In a fixed order, so the same filters are the same cache entry.
    extra.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const brands = typeof brand === 'string' ? brand : brand?.join(',');
    return this.#call(
      'listCatalogItems',
      { type },
      { ...rest, brand: brands || undefined },
      options,
      { cache: !rest.q, extra },
    );
  }

  /** `GET /catalog/{type}/items/{slug}`: a published catalog item with everything of it. */
  getCatalogItem(
    type: string,
    slug: string,
    query: LocaleQuery = {},
    options?: RequestOptions,
  ): Promise<CatalogItem> {
    return this.#call('getCatalogItem', { type, slug }, { ...query }, options);
  }

  /** `GET /schema/blocks`: JSON Schemas of the blocks this instance offers and of rich text. */
  getBlockSchemas(options?: RequestOptions): Promise<BlockSchemas> {
    return this.#call('getBlockSchemas', {}, {}, options);
  }

  /**
   * `GET /network`: Cloudflare's address ranges as the CMS knows them (it reads the official
   * list daily). `createClientAddressResolver` calls this; see the README, "The visitor's address".
   */
  getNetwork(options?: RequestOptions): Promise<Network> {
    return this.#call('getNetwork', {}, {}, options);
  }

  /**
   * `GET /preview/{token}`: the page, post or catalog item of a preview link, whatever its status. Never
   * cached. Render it with `noindex` and `Cache-Control: no-store`.
   */
  getPreview(token: string, options?: RequestOptions): Promise<Preview> {
    return this.#call('getPreview', { token }, {}, options, { cache: false });
  }

  /**
   * `GET /seo/sitemap`: the sitemap index, the non-empty segments by content type. Serve it as
   * `/sitemap.xml` with `sitemapIndexXml`, each segment with `sitemapXml`.
   */
  getSitemapIndex(options?: RequestOptions): Promise<SitemapIndex> {
    return this.#call('getSitemapIndex', {}, {}, options);
  }

  /** `GET /seo/sitemap/{type}`: one segment of the sitemap (5 000 entries at most). */
  getSitemapSegment(
    type: SitemapType,
    query: SitemapSegmentQuery = {},
    options?: RequestOptions,
  ): Promise<SitemapSegment> {
    return this.#call('getSitemapSegment', { type }, { ...query }, options);
  }

  /** `GET /seo/robots`: the robots settings and the finished robots.txt in `text`. */
  getRobots(options?: RequestOptions): Promise<Robots> {
    return this.#call('getRobots', {}, {}, options);
  }

  /**
   * `GET /seo/crawlers`: the crawlers whose visits the CMS counts, and whether it records
   * `crawler_visit` and `redirect_hit` events now. `createCrawlerMatcher` reads it for you.
   */
  getCrawlers(options?: RequestOptions): Promise<CrawlerList> {
    return this.#call('getCrawlers', {}, {}, options);
  }

  /** `GET /seo/llms`: what llms.txt lists, and the finished file in `text`. */
  getLlms(options?: RequestOptions): Promise<Llms> {
    return this.#call('getLlms', {}, {}, options);
  }

  /**
   * `GET /seo/redirects`: the redirect table, for frontends that apply it themselves (e.g. at
   * the edge). `resolveRoute` already answers with its entries.
   */
  listRedirects(query: RedirectListQuery = {}, options?: RequestOptions): Promise<RedirectList> {
    return this.#call('listRedirects', {}, { ...query }, options);
  }

  /** `GET /feed`: the latest posts of a language for RSS; render it with `rssXml`. */
  getFeed(query: LocaleQuery = {}, options?: RequestOptions): Promise<Feed> {
    return this.#call('getFeed', {}, { ...query }, options);
  }

  /**
   * `GET /search`: published content of a language that matches every word of `q`, best match
   * first, each with a snippet and the matched words' positions in it (render them with
   * `snippetParts`). Its own limit of 600 calls a minute per token. Not kept in the response
   * cache: visitors' queries rarely repeat and would push content out of it.
   */
  search(query: SearchQuery, options?: RequestOptions): Promise<SearchResults> {
    const { type, ...rest } = query;
    const types = typeof type === 'string' ? type : type?.join(',');
    return this.#call('search', {}, { ...rest, type: types || undefined }, options, {
      cache: false,
    });
  }

  /**
   * `POST /events` (Event API): reports frontend events, at most 100 per call. Needs a token
   * with the `events:write` scope; 120 calls a minute per token. Never cached or retried.
   */
  reportEvents(events: DeliveryEvent[], options?: RequestOptions): Promise<EventsResult> {
    return this.#request(`${this.#shared.root}${DELIVERY_ENDPOINTS.reportEvents.path}`, options, {
      auth: true,
      cache: false,
      body: JSON.stringify({ events }),
    });
  }

  /** Reports one 404 for the CMS's 404 log (`reportEvents` with a `not_found` event). */
  reportNotFound(report: NotFoundReport, options?: RequestOptions): Promise<EventsResult> {
    return this.reportEvents(
      [
        {
          type: 'not_found',
          path: report.path,
          referrer: report.referrer ?? null,
          userAgent: report.userAgent ?? null,
        },
      ],
      options,
    );
  }

  /**
   * Reports one request of a crawler (`reportEvents` with a `crawler_visit` event). Find out
   * whether a request is a crawler's with `createCrawlerMatcher`.
   */
  reportCrawlerVisit(report: CrawlerVisitReport, options?: RequestOptions): Promise<EventsResult> {
    return this.reportEvents([crawlerVisitEvent(report)], options);
  }

  /** Reports one hit of a 301 entry (`reportEvents` with a `redirect_hit` event). */
  reportRedirectHit(report: RedirectHitReport, options?: RequestOptions): Promise<EventsResult> {
    return this.reportEvents([redirectHitEvent(report)], options);
  }

  /** `GET /openapi.json`: the OpenAPI 3.1 document of the Delivery API (no token needed). */
  getOpenApi(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#request(`${this.#shared.root}${OPENAPI_PATH}`, options, {
      auth: false,
      cache: true,
    });
  }

  #call<T>(
    operation: OperationId,
    params: Record<string, string>,
    query: Query,
    options: RequestOptions | undefined,
    flags: { cache: boolean; extra?: readonly (readonly [string, string])[] } = { cache: true },
  ): Promise<T> {
    const endpoint = DELIVERY_ENDPOINTS[operation];
    let path: string = endpoint.path;
    for (const [name, value] of Object.entries(params)) {
      if (typeof value !== 'string' || value === '') {
        return Promise.reject(new TypeError(`${name} must be a non-empty string`));
      }
      path = path.replace(`{${name}}`, encodeURIComponent(value));
    }
    const search = new URLSearchParams();
    for (const name of endpoint.query as readonly string[]) {
      const value = query[name];
      if (value !== undefined && value !== '') search.set(name, String(value));
    }
    for (const [name, value] of flags.extra ?? []) search.set(name, value);
    const qs = search.toString();
    const url = `${this.#shared.root}${path}${qs ? `?${qs}` : ''}`;
    return this.#request(url, options, { auth: true, cache: flags.cache });
  }

  async #request<T>(
    url: string,
    options: RequestOptions | undefined,
    flags: { auth: boolean; cache: boolean; body?: string },
  ): Promise<T> {
    const { cache, timeout, token } = this.#shared;
    const useCache = flags.cache && flags.body === undefined && cache !== undefined;
    const cached = useCache ? await cache.get(url) : undefined;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (flags.auth) headers.Authorization = `Bearer ${token}`;
    if (cached) headers['If-None-Match'] = cached.etag;
    if (flags.body !== undefined) headers['Content-Type'] = 'application/json';

    const signals: AbortSignal[] = [];
    if (options?.signal) signals.push(options.signal);
    const timer = timeout > 0 ? AbortSignal.timeout(timeout) : undefined;
    if (timer) signals.push(timer);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, {
        method: flags.body === undefined ? 'GET' : 'POST',
        headers,
        ...(flags.body !== undefined && { body: flags.body }),
        ...(signal && { signal }),
      });
      if (response.status === 304 && cached) return JSON.parse(cached.body) as T;
      if (!response.ok) {
        const error = await errorFromResponse(response, url);
        if (error.kind === 'server') return this.#stale(url, cached, error);
        throw error;
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof CmsError) throw error;
      // The caller's own abort is not a CMS failure: pass it on unchanged.
      if (options?.signal?.aborted) throw error;
      const timedOut = timer?.aborted === true;
      const failure = new CmsError(
        {
          kind: timedOut ? 'timeout' : 'network',
          status: 0,
          code: timedOut ? 'timeout' : 'network_error',
          message: timedOut
            ? `The CMS did not answer within ${timeout} ms`
            : 'The CMS could not be reached',
          url,
        },
        { cause: error },
      );
      return this.#stale(url, cached, failure);
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw new CmsError(
        {
          kind: 'invalid_response',
          status: response.status,
          code: 'invalid_response',
          message: 'The CMS answered with something that is not JSON',
          url,
        },
        { cause: error },
      );
    }
    const etag = response.headers.get('etag');
    if (useCache && etag && !hasNoStore(response)) {
      await cache.set(url, { etag, body: text, storedAt: Date.now() });
    }
    return body as T;
  }

  #stale<T>(url: string, cached: CachedResponse | undefined, error: CmsError): T {
    if (!cached || !this.#shared.staleIfError) throw error;
    this.#shared.onStale?.({ url, error, storedAt: cached.storedAt });
    return JSON.parse(cached.body) as T;
  }
}

/** A Delivery API client; see `CmsClientOptions`. */
export function createCmsClient(options: CmsClientOptions): CmsClient {
  return new CmsClient(options);
}
