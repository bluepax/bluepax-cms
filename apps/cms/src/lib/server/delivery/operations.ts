// The operations of the Delivery API v1 (docs/spec/README.md chapter 17, docs/adr/0012, 0023,
// 0024). One table drives the router, the OpenAPI document and the admin's API console.
// An endpoint that is not listed answers 404, like the endpoints of a switched-off module.
import { blockJsonSchemas } from '@bluepax/cms-blocks';
import type { ModuleId } from '@bluepax/core';
import type { z } from 'zod';
import { resolvePath } from '../content/routes.ts';
import { blockOffer } from '../modules/pages/blocks.ts';
import { verifyPreviewToken } from '../modules/api/preview.ts';
import {
  authorListSchema,
  authorSchema,
  blockSchemasSchema,
  catalogCategoryListSchema,
  catalogItemListSchema,
  catalogItemSchema,
  crawlerListSchema,
  eventsRequestSchema,
  eventsResultSchema,
  feedSchema,
  listPageSchema,
  llmsSchema,
  pageSchema,
  postListSchema,
  postSchema,
  previewSchema,
  redirectListSchema,
  networkSchema,
  regionListSchema,
  resolutionSchema,
  robotsSchema,
  searchResultsSchema,
  siteSchema,
  sitemapIndexSchema,
  sitemapSegmentSchema,
  termListSchema,
  type Preview,
  MAX_EVENTS_PER_REQUEST,
  SEARCH_MAX_LENGTH,
  SEARCH_MAX_TERMS,
  SEARCH_TYPES,
  SITEMAP_TYPES,
} from '@bluepax/cms-client/contract';
import type { DeliveryScope } from '@bluepax/db';
import { LIST_ROUTE_KINDS } from '@bluepax/presets';
import { recordCrawlerVisits, recordRedirectHits } from '../modules/insights/crawler-stats.ts';
import { recordNotFound } from '../modules/seo/not-found.ts';
import {
  catalogItemForPreview,
  getCatalogItem,
  listCatalogCategories,
  listCatalogItems,
} from './catalog.ts';
import { DeliveryError, notFound, type DeliveryContext } from './context.ts';
import { getListPage } from './list-pages.ts';
import { getPage, pageForPreview } from './pages.ts';
import { getAuthor, getPost, listAuthors, listPosts, listTerms, postForPreview } from './posts.ts';
import { getRegions } from './regions.ts';
import { networkBody } from '../client-address.ts';
import { search } from './search.ts';
import {
  crawlers,
  feed,
  llms,
  redirectList,
  robots,
  sitemapIndex,
  sitemapSegment,
} from './seo-data.ts';
import { getSite } from './site.ts';

export interface ParamSpec {
  name: string;
  in: 'query' | 'path';
  required: boolean;
  description: string;
  schema: Record<string, unknown>;
}

export interface HandlerResult {
  body: unknown;
  lastModified?: Date | null;
}

export interface HandlerArgs {
  query: URLSearchParams;
  path: Record<string, string>;
  /** The parsed JSON body of a POST. */
  body?: unknown;
}

export interface Operation {
  operationId: string;
  method: 'GET' | 'POST';
  /** Path under `/api/delivery/v1`, with `{name}` parameters. */
  path: string;
  /** The module that owns the endpoint; while it is off the endpoint answers 404. */
  module: ModuleId;
  summary: string;
  params: readonly ParamSpec[];
  /** The JSON body a POST takes. */
  requestBody?: z.ZodType;
  response: z.ZodType;
  /** Status of a successful answer; 200 unless given. */
  status?: 200 | 202;
  /** The token scope it needs; `delivery:read` unless given. */
  scope?: DeliveryScope;
  /**
   * The rate limit it counts against: every token's 1200 a minute, the Event API's 120 or the
   * site search's 600.
   */
  limit?: 'delivery' | 'events' | 'search';
  /**
   * Previews must never be cached or indexed (chapter 20, frontend checklist step 5); events are
   * not content.
   */
  cache: 'revalidate' | 'no-store';
  handler: (ctx: DeliveryContext, args: HandlerArgs) => Promise<HandlerResult>;
}

const text = { type: 'string' } as const;
const integer = (max: number, fallback: number) =>
  ({ type: 'integer', minimum: 1, maximum: max, default: fallback }) as const;

const locale: ParamSpec = {
  name: 'locale',
  in: 'query',
  required: false,
  description: 'Content language (BCP 47); the primary language when left out',
  schema: text,
};
const paging: ParamSpec[] = [
  {
    name: 'page',
    in: 'query',
    required: false,
    description: 'Page number',
    schema: integer(10_000, 1),
  },
  {
    name: 'pageSize',
    in: 'query',
    required: false,
    description: 'Items per page',
    schema: integer(100, 20),
  },
];
const listing = (what: string): ParamSpec[] => [
  {
    name: 'listPage',
    in: 'query',
    required: false,
    description: `The page of ${what} the frontend shows at this address: from page 2 the addresses in \`seo\` (canonical, \`og.url\`, hreflang, JSON-LD) are those of that page (\`?page=N\`), and languages without it are left out. Leave it out while the list is filtered or sorted`,
    schema: integer(10_000, 1),
  },
  {
    name: 'listPageSize',
    in: 'query',
    required: false,
    description: 'How many entries the frontend shows on a page of that list',
    schema: integer(100, 20),
  },
];
const slugPath = (what: string): ParamSpec => ({
  name: 'slug',
  in: 'path',
  required: true,
  description: `Slug of the ${what} in the requested language`,
  schema: text,
});
const typePath: ParamSpec = {
  name: 'type',
  in: 'path',
  required: true,
  description: 'Key of an enabled catalog type, e.g. `products`',
  schema: text,
};
const slugFilter = (name: string, what: string): ParamSpec => ({
  name,
  in: 'query',
  required: false,
  description: `Only ${what} with this slug`,
  schema: text,
});

async function preview(ctx: DeliveryContext, token: string): Promise<HandlerResult> {
  const secret = await ctx.previewSecret?.();
  if (!secret) throw new DeliveryError(404, 'preview_unavailable', 'No preview secret is set');
  const check = verifyPreviewToken(secret, token, ctx.now);
  if (!check.ok) {
    throw check.reason === 'expired'
      ? new DeliveryError(403, 'preview_expired', 'The preview link has expired')
      : new DeliveryError(403, 'preview_invalid', 'The preview token is not valid');
  }
  const { type, id, locale } = check.target;
  if (!ctx.routing.languages.includes(locale)) throw notFound();
  const expiresAt = check.expiresAt.toISOString();
  let body: Preview;
  if (type === 'page') {
    const found = await pageForPreview(ctx, id, locale);
    if (!found) throw notFound('page');
    body = {
      type,
      expiresAt,
      status: found.status,
      workingCopy: found.workingCopy,
      page: found.page,
    };
  } else if (type === 'post') {
    const found = await postForPreview(ctx, id, locale);
    if (!found) throw notFound('post');
    body = {
      type,
      expiresAt,
      status: found.status,
      workingCopy: found.workingCopy,
      post: found.post,
    };
  } else {
    // Nothing of the catalog is given out while its module is off.
    const found = ctx.active.has('catalog') ? await catalogItemForPreview(ctx, id, locale) : null;
    if (!found) throw notFound('catalog item');
    body = {
      type,
      expiresAt,
      status: found.status,
      workingCopy: found.workingCopy,
      item: found.item,
    };
  }
  return { body };
}

/**
 * `POST /events`: stores the `not_found` events and, while the insights module is on, the
 * `crawler_visit` and `redirect_hit` events (chapter 17; docs/adr/0057). While it is off those
 * two are answered like any other event and dropped, as are the types this version does not
 * know: `accepted` counts every event, `recorded` the stored ones.
 */
async function events(ctx: DeliveryContext, body: unknown): Promise<HandlerResult> {
  const parsed = eventsRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new DeliveryError(422, 'invalid_body', 'The body is not a list of events', {
      maxEvents: MAX_EVENTS_PER_REQUEST,
      issues: parsed.error.issues.slice(0, 20).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const list = parsed.data.events;
  const of = (type: string) => list.filter((event) => event.type === type);
  let recorded = await recordNotFound(ctx.db, of('not_found'), ctx.now);
  if (ctx.active.has('insights')) {
    recorded += await recordCrawlerVisits(ctx.db, of('crawler_visit'), { now: ctx.now });
    recorded += await recordRedirectHits(ctx.db, of('redirect_hit'), ctx.now);
  }
  return { body: { accepted: list.length, recorded } };
}

export const OPERATIONS: readonly Operation[] = [
  {
    operationId: 'getSite',
    method: 'GET',
    path: '/site',
    module: 'site',
    summary: 'Site settings, publisher, navigation, route templates and media origin',
    params: [locale],
    response: siteSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => getSite(ctx, query),
  },
  {
    operationId: 'resolveRoute',
    method: 'GET',
    path: '/routes/resolve',
    module: 'api',
    summary: 'What a frontend path is: content with its addresses, a 301 or a 404',
    params: [
      {
        name: 'path',
        in: 'query',
        required: true,
        description: 'Frontend path, e.g. `/en/blog/hello`',
        schema: text,
      },
    ],
    response: resolutionSchema,
    cache: 'revalidate',
    handler: async (ctx, { query }) => {
      const path = query.get('path');
      if (!path)
        throw new DeliveryError(400, 'invalid_query', 'path is required', { parameter: 'path' });
      return { body: await resolvePath(ctx.db, ctx.routing, path) };
    },
  },
  {
    operationId: 'getPage',
    method: 'GET',
    path: '/pages/{slug}',
    module: 'pages',
    summary: 'A published block page',
    params: [slugPath('page'), locale],
    response: pageSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => getPage(ctx, path.slug!, query),
  },
  {
    operationId: 'listPosts',
    method: 'GET',
    path: '/posts',
    module: 'posts',
    summary: 'Published posts, newest first',
    params: [
      locale,
      ...paging,
      slugFilter('category', 'posts in the category'),
      slugFilter('tag', 'posts with the tag'),
      slugFilter('author', 'posts by the author'),
    ],
    response: postListSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => listPosts(ctx, query),
  },
  {
    operationId: 'getPost',
    method: 'GET',
    path: '/posts/{slug}',
    module: 'posts',
    summary: 'A published post',
    params: [slugPath('post'), locale],
    response: postSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => getPost(ctx, path.slug!, query),
  },
  {
    operationId: 'listPostCategories',
    method: 'GET',
    path: '/post-categories',
    module: 'posts',
    summary: 'Post categories in the editor’s order',
    params: [
      locale,
      ...paging,
      slugFilter('slug', 'the category'),
      ...listing('the posts of the category `slug` names'),
    ],
    response: termListSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => listTerms(ctx, 'postCategory', query),
  },
  {
    operationId: 'getListPage',
    method: 'GET',
    path: '/list-pages/{type}',
    module: 'posts',
    summary:
      'The page of all posts or of all post categories: title, description, address and `seo`; 404 in a language with nothing to list',
    params: [
      {
        name: 'type',
        in: 'path',
        required: true,
        description:
          '`postList` (all posts) or `postCategoryList` (all post categories); what they list comes from `/posts` and `/post-categories`',
        schema: { type: 'string', enum: [...LIST_ROUTE_KINDS] },
      },
      locale,
      ...listing('the list'),
    ],
    response: listPageSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => getListPage(ctx, path.type!, query),
  },
  {
    operationId: 'listTags',
    method: 'GET',
    path: '/tags',
    module: 'posts',
    summary: 'Tags by name',
    params: [
      locale,
      ...paging,
      slugFilter('slug', 'the tag'),
      ...listing('the posts of the tag `slug` names'),
    ],
    response: termListSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => listTerms(ctx, 'tag', query),
  },
  {
    operationId: 'listAuthors',
    method: 'GET',
    path: '/authors',
    module: 'posts',
    summary: 'Authors with a public author page, by name',
    params: [locale, ...paging],
    response: authorListSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => listAuthors(ctx, query),
  },
  {
    operationId: 'getAuthor',
    method: 'GET',
    path: '/authors/{slug}',
    module: 'posts',
    summary: 'An author with a public author page',
    params: [slugPath('author'), locale, ...listing('the author’s posts')],
    response: authorSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => getAuthor(ctx, path.slug!, query),
  },
  {
    operationId: 'listRegions',
    method: 'GET',
    path: '/regions',
    module: 'regions',
    summary: 'Regions with their offices, and the relation types of offices',
    params: [locale],
    response: regionListSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => getRegions(ctx, query),
  },
  {
    operationId: 'listCatalogCategories',
    method: 'GET',
    path: '/catalog/{type}/categories',
    module: 'catalog',
    summary: 'A catalog type and its categories in the editor’s order (not paged)',
    params: [
      typePath,
      locale,
      slugFilter('slug', 'the category'),
      ...listing('the items of the type, or of the category `slug` names,'),
    ],
    response: catalogCategoryListSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => listCatalogCategories(ctx, path.type!, query),
  },
  {
    operationId: 'listCatalogItems',
    method: 'GET',
    path: '/catalog/{type}/items',
    module: 'catalog',
    summary:
      'Published items of a catalog type as cards, with spec and brand filters and what the list can be filtered by',
    params: [
      typePath,
      locale,
      ...paging,
      slugFilter('category', 'items of the category'),
      {
        name: 'brand',
        in: 'query',
        required: false,
        description:
          'Only items of these brands: brand keys, comma-separated or given several times (any of them)',
        schema: text,
      },
      {
        name: 'spec.{key}',
        in: 'query',
        required: false,
        description:
          'Only items with one of these options of a filterable enum spec: option keys, comma-separated or given several times, e.g. `spec.material=steel,copper`. Different specs must all match. A parameter that names no filterable enum spec answers 400',
        schema: text,
      },
      {
        name: 'spec.{key}.min',
        in: 'query',
        required: false,
        description:
          'Only items whose value of a filterable number spec is at least this, e.g. `spec.flow.min=10`',
        schema: { type: 'number' },
      },
      {
        name: 'spec.{key}.max',
        in: 'query',
        required: false,
        description: 'Only items whose value of a filterable number spec is at most this',
        schema: { type: 'number' },
      },
      {
        name: 'q',
        in: 'query',
        required: false,
        description: `Only items whose model or name matches: the model without case, spaces and punctuation (\`a100\` finds \`A-100\`) and with small typing errors, the name by every word (at most ${SEARCH_MAX_LENGTH} characters and ${SEARCH_MAX_TERMS} words)`,
        schema: { type: 'string', maxLength: SEARCH_MAX_LENGTH },
      },
      {
        name: 'sort',
        in: 'query',
        required: false,
        description:
          '`order`: the editor’s order (the default); `newest`: by publication; `name`: by name. With `q` and no `sort`, the best match comes first',
        schema: { type: 'string', enum: ['order', 'newest', 'name'] },
      },
    ],
    response: catalogItemListSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => listCatalogItems(ctx, path.type!, query),
  },
  {
    operationId: 'getCatalogItem',
    method: 'GET',
    path: '/catalog/{type}/items/{slug}',
    module: 'catalog',
    summary: 'A published catalog item with its specs, downloads and related items',
    params: [typePath, slugPath('item'), locale],
    response: catalogItemSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => getCatalogItem(ctx, path.type!, path.slug!, query),
  },
  {
    operationId: 'getNetwork',
    method: 'GET',
    path: '/network',
    module: 'api',
    summary: "Cloudflare's address ranges, by which a frontend tells the visitor's address",
    params: [],
    response: networkSchema,
    cache: 'revalidate',
    handler: async () => ({ body: networkBody() }),
  },
  {
    operationId: 'getBlockSchemas',
    method: 'GET',
    path: '/schema/blocks',
    module: 'api',
    summary: 'JSON Schemas of the blocks this instance offers and of rich text',
    params: [],
    response: blockSchemasSchema,
    cache: 'revalidate',
    handler: async (ctx) => ({
      body: blockJsonSchemas(blockOffer(ctx.config, ctx.registry, ctx.active).blocks),
    }),
  },
  {
    operationId: 'getPreview',
    method: 'GET',
    path: '/preview/{token}',
    module: 'api',
    summary:
      'A page, post or catalog item language version with its unpublished changes, from a signed preview link',
    params: [
      {
        name: 'token',
        in: 'path',
        required: true,
        description: 'The `token` of the preview link (valid for one hour)',
        schema: text,
      },
    ],
    response: previewSchema,
    cache: 'no-store',
    handler: (ctx, { path }) => preview(ctx, path.token!),
  },
  {
    operationId: 'getSitemapIndex',
    method: 'GET',
    path: '/seo/sitemap',
    module: 'seo',
    summary: 'The sitemap index: non-empty segments by content type',
    params: [],
    response: sitemapIndexSchema,
    cache: 'revalidate',
    handler: (ctx) => sitemapIndex(ctx),
  },
  {
    operationId: 'getSitemapSegment',
    method: 'GET',
    path: '/seo/sitemap/{type}',
    module: 'seo',
    summary: 'One segment of the sitemap: indexable language versions of a content type',
    params: [
      {
        name: 'type',
        in: 'path',
        required: true,
        description: 'Content type of the segment',
        schema: { type: 'string', enum: [...SITEMAP_TYPES] },
      },
      {
        name: 'page',
        in: 'query',
        required: false,
        description: 'Segment of the type',
        schema: integer(10_000, 1),
      },
    ],
    response: sitemapSegmentSchema,
    cache: 'revalidate',
    handler: (ctx, { path, query }) => sitemapSegment(ctx, path.type!, query),
  },
  {
    operationId: 'getRobots',
    method: 'GET',
    path: '/seo/robots',
    module: 'seo',
    summary: 'robots settings and the finished robots.txt',
    params: [],
    response: robotsSchema,
    cache: 'revalidate',
    handler: (ctx) => robots(ctx),
  },
  {
    operationId: 'getCrawlers',
    method: 'GET',
    path: '/seo/crawlers',
    module: 'seo',
    summary: 'The crawlers whose visits are counted, and whether to report them now',
    params: [],
    response: crawlerListSchema,
    cache: 'revalidate',
    handler: (ctx) => crawlers(ctx),
  },
  {
    operationId: 'getLlms',
    method: 'GET',
    path: '/seo/llms',
    module: 'seo',
    summary: 'What llms.txt lists per language, and the finished file',
    params: [],
    response: llmsSchema,
    cache: 'revalidate',
    handler: (ctx) => llms(ctx),
  },
  {
    operationId: 'listRedirects',
    method: 'GET',
    path: '/seo/redirects',
    module: 'seo',
    summary: 'The redirect table: 301 and 410 entries by source',
    params: [
      {
        name: 'page',
        in: 'query',
        required: false,
        description: 'Page number',
        schema: integer(10_000, 1),
      },
      {
        name: 'pageSize',
        in: 'query',
        required: false,
        description: 'Entries per page',
        schema: integer(5000, 1000),
      },
    ],
    response: redirectListSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => redirectList(ctx, query),
  },
  {
    operationId: 'getFeed',
    method: 'GET',
    path: '/feed',
    module: 'seo',
    summary: 'The latest 20 posts of a language, for RSS',
    params: [locale],
    response: feedSchema,
    cache: 'revalidate',
    handler: (ctx, { query }) => feed(ctx, query),
  },
  {
    operationId: 'search',
    method: 'GET',
    path: '/search',
    module: 'api',
    summary: 'Site search: published content matching every word, best match first',
    params: [
      {
        name: 'q',
        in: 'query',
        required: true,
        description: `Words to find, separated by spaces; all must match (at most ${SEARCH_MAX_LENGTH} characters and ${SEARCH_MAX_TERMS} words)`,
        schema: { type: 'string', minLength: 1, maxLength: SEARCH_MAX_LENGTH },
      },
      locale,
      {
        name: 'type',
        in: 'query',
        required: false,
        description: `Only these content types, comma-separated: ${SEARCH_TYPES.join(', ')}`,
        schema: text,
      },
      ...paging,
    ],
    response: searchResultsSchema,
    limit: 'search',
    cache: 'revalidate',
    handler: (ctx, { query }) => search(ctx, query),
  },
  {
    operationId: 'reportEvents',
    method: 'POST',
    path: '/events',
    module: 'seo',
    summary:
      'Event API: frontend events — 404s, visits of crawlers, hits of 301 entries (at most 100 per request)',
    params: [],
    requestBody: eventsRequestSchema,
    response: eventsResultSchema,
    status: 202,
    scope: 'events:write',
    limit: 'events',
    cache: 'no-store',
    handler: (ctx, { body }) => events(ctx, body),
  },
];

/** The operation for a method and path under `/api/delivery/v1`, with its path parameters. */
export function matchOperation(
  method: string,
  path: string,
): { operation: Operation; params: Record<string, string> } | { methods: string[] } | null {
  const segments = path.split('/').filter(Boolean);
  const methods: string[] = [];
  for (const operation of OPERATIONS) {
    const pattern = operation.path.split('/').filter(Boolean);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < pattern.length; i++) {
      const part = pattern[i]!;
      const segment = segments[i]!;
      if (part.startsWith('{') && part.endsWith('}')) {
        let value: string;
        try {
          value = decodeURIComponent(segment);
        } catch {
          matched = false;
          break;
        }
        params[part.slice(1, -1)] = value;
      } else if (part !== segment) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    if (operation.method === method || (method === 'HEAD' && operation.method === 'GET')) {
      return { operation, params };
    }
    methods.push(operation.method);
  }
  return methods.length > 0 ? { methods } : null;
}
