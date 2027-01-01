// The Delivery API v1 operations the client calls (docs/spec/README.md chapter 17, docs/adr/0013),
// keyed by their OpenAPI `operationId`. The CMS's tests compare this table with its own
// operations table (paths and query parameters), so the client cannot fall behind the API.

/** Path prefix of the Delivery API on the CMS. */
export const DELIVERY_API_PREFIX = '/api/delivery/v1';

export const DELIVERY_ENDPOINTS = {
  getSite: { path: '/site', query: ['locale'] },
  resolveRoute: { path: '/routes/resolve', query: ['path'] },
  getPage: { path: '/pages/{slug}', query: ['locale'] },
  listPosts: {
    path: '/posts',
    query: ['locale', 'page', 'pageSize', 'category', 'tag', 'author'],
  },
  getPost: { path: '/posts/{slug}', query: ['locale'] },
  listPostCategories: {
    path: '/post-categories',
    query: ['locale', 'page', 'pageSize', 'slug', 'listPage', 'listPageSize'],
  },
  getListPage: { path: '/list-pages/{type}', query: ['locale', 'listPage', 'listPageSize'] },
  listTags: {
    path: '/tags',
    query: ['locale', 'page', 'pageSize', 'slug', 'listPage', 'listPageSize'],
  },
  listAuthors: { path: '/authors', query: ['locale', 'page', 'pageSize'] },
  getAuthor: { path: '/authors/{slug}', query: ['locale', 'listPage', 'listPageSize'] },
  listRegions: { path: '/regions', query: ['locale'] },
  listCatalogCategories: {
    path: '/catalog/{type}/categories',
    query: ['locale', 'slug', 'listPage', 'listPageSize'],
  },
  // `spec.{key}` stands for one parameter per filterable spec; see `CatalogItemListQuery.specs`.
  listCatalogItems: {
    path: '/catalog/{type}/items',
    query: [
      'locale',
      'page',
      'pageSize',
      'category',
      'brand',
      'spec.{key}',
      'spec.{key}.min',
      'spec.{key}.max',
      'q',
      'sort',
    ],
  },
  getCatalogItem: { path: '/catalog/{type}/items/{slug}', query: ['locale'] },
  getBlockSchemas: { path: '/schema/blocks', query: [] },
  getNetwork: { path: '/network', query: [] },
  getPreview: { path: '/preview/{token}', query: [] },
  getSitemapIndex: { path: '/seo/sitemap', query: [] },
  getSitemapSegment: { path: '/seo/sitemap/{type}', query: ['page'] },
  getRobots: { path: '/seo/robots', query: [] },
  getCrawlers: { path: '/seo/crawlers', query: [] },
  getLlms: { path: '/seo/llms', query: [] },
  listRedirects: { path: '/seo/redirects', query: ['page', 'pageSize'] },
  getFeed: { path: '/feed', query: ['locale'] },
  search: { path: '/search', query: ['q', 'locale', 'type', 'page', 'pageSize'] },
  reportEvents: { path: '/events', query: [], method: 'POST' },
} as const satisfies Record<
  string,
  { path: string; query: readonly string[]; method?: 'GET' | 'POST' }
>;

export type OperationId = keyof typeof DELIVERY_ENDPOINTS;

/** The OpenAPI 3.1 document; the only path that needs no Delivery Token. */
export const OPENAPI_PATH = '/openapi.json';
