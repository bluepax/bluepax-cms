// The operations of the Management API v1 (docs/spec/README.md chapter 19, "Management API";
// docs/adr/0025). One table drives routing and the OpenAPI document. M2 serves the system status,
// M3 the origin check of the frontend (docs/adr/0031), M4 reading content and inquiries (docs/adr/
// 0049; read only). There is no endpoint that changes content, inquiries, site settings, robots or
// the verification tags (chapter 19; chapter 28, item 5).
import {
  CONTENT_STATUS_FILTERS,
  INQUIRY_STATUSES,
  MANAGEMENT_API_PREFIX,
  MANAGEMENT_RATE_LIMIT,
  MANAGEMENT_SEARCH_CONCURRENCY,
  MANAGEMENT_SEARCH_RATE_LIMIT,
  SEARCH_TYPES,
  managedInquiryListSchema,
  managedInquirySchema,
  managedItemListSchema,
  managedItemSchema,
  managedPageListSchema,
  managedPageSchema,
  managedPostListSchema,
  managedPostSchema,
  managedSearchSchema,
  storageCheckRequestSchema,
  storageCheckSchema,
  systemStatusSchema,
  type StorageCheck,
  type SystemStatus,
} from '@bluepax/cms-client/manage';
import type { ModuleId } from '@bluepax/core';
import type { Database, ManagementScope } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import type { z } from 'zod';
import { MediaError } from '../modules/media/errors.ts';
import {
  inquiriesBody,
  inquiryBody,
  itemBody,
  itemsBody,
  MAX_PAGE_SIZE,
  pageBody,
  pagesBody,
  postBody,
  postsBody,
  searchBody,
} from './content.ts';
import { ManageError } from './errors.ts';
import {
  CHECK_MAX_URLS,
  startStorageCheck,
  storageCheck,
  type StorageCheckView,
} from '../modules/media/origin-check.ts';

/** What an operation's handler can use. */
export interface ManageContext {
  db: Database;
  jobs: Pick<Jobs, 'send'>;
  /** The CMS's own origin, as the request sees it. */
  origin: string;
  clientIp: string | null;
  /** The Management Token of the request. */
  tokenId: string;
  /** Path parameters, by the names in the operation's path. */
  params: Record<string, string>;
  /** The modules switched on. */
  active: ReadonlySet<ModuleId>;
  request: Request;
  /** The query string. */
  query: URLSearchParams;
  systemStatus: () => Promise<SystemStatus>;
}

/** What an operation answers: a JSON body, 200 unless the operation says otherwise. */
export interface ManageResult {
  body: unknown;
  headers?: Record<string, string>;
}

export { ManageError };

export interface ManageOperation {
  operationId: string;
  method: 'GET' | 'POST';
  /** With `{name}` for a path parameter. */
  path: string;
  summary: string;
  description: string;
  tag: 'system' | 'storage' | 'content' | 'inquiries';
  scope: ManagementScope;
  /** An optional module the operation belongs to: while it is off the operation answers 404. */
  module?: ModuleId;
  parameters?: readonly { name: string; description: string }[];
  /** Query parameters; any other answers 400 `invalid_query`. */
  query?: readonly QueryParameter[];
  /**
   * Answers with an `ETag` and `304` to a matching `If-None-Match` (content and inquiries);
   * still `no-store`: drafts and personal data stay out of shared caches.
   */
  etag?: boolean;
  /**
   * `search`: the admin search, with a lower rate limit and a cap on searches at once
   * (docs/adr/0049), because it reads every language version.
   */
  limit?: 'search';
  /** The JSON body it accepts (optional). */
  requestBody?: z.ZodType;
  /** 200, or 202 for a job that runs later. */
  status: 200 | 202;
  response: z.ZodType;
  /** Errors of this operation besides the ones every operation can answer. */
  errors?: Record<string, string>;
  handler: (ctx: ManageContext) => Promise<ManageResult>;
}

export interface QueryParameter {
  name: string;
  description: string;
  /** JSON Schema of the value; a string by default. */
  schema?: Record<string, unknown>;
  required?: boolean;
}

/** Largest request body read, in bytes. */
const MAX_BODY_BYTES = 64 * 1024;

/** The request's JSON body parsed with `schema`; an empty body is `{}`. */
async function jsonBody<S extends z.ZodType>(request: Request, schema: S): Promise<z.output<S>> {
  const invalid = (message: string) => new ManageError(400, 'invalid_body', message);
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_BODY_BYTES) throw invalid('The request body is too large');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw invalid('The request body is too large');
  let value: unknown = {};
  if (text.trim()) {
    try {
      value = JSON.parse(text);
    } catch {
      throw invalid('The request body is not JSON');
    }
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid('The request body does not match the schema');
  return parsed.data;
}

/** A check as the Management API gives it (`StorageCheck`). */
export function storageCheckBody(view: StorageCheckView): StorageCheck {
  const iso = (value: Date | null) => value?.toISOString() ?? null;
  const result = view.result;
  return {
    id: view.id,
    status: view.status,
    source: view.source,
    urls: view.urls,
    phase: view.phase,
    total: view.total,
    checked: view.checked,
    error: view.error,
    createdAt: view.createdAt.toISOString(),
    startedAt: iso(view.startedAt),
    finishedAt: iso(view.finishedAt),
    basis: result?.basis ?? null,
    counts: result?.counts ?? null,
    pages: result?.pages ?? null,
    addresses: result?.addresses ?? null,
  };
}

const PAGE_PARAMS: readonly QueryParameter[] = [
  { name: 'page', description: 'From 1', schema: { type: 'integer', minimum: 1, maximum: 10000 } },
  {
    name: 'pageSize',
    description: `Default 20, at most ${MAX_PAGE_SIZE}`,
    schema: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE },
  },
];

const LIST_QUERY: readonly QueryParameter[] = [
  { name: 'locale', description: 'A content language; the primary one when left out' },
  {
    name: 'status',
    description:
      'Only language versions in this state; `in_review` also lists working copies in review, ' +
      '`scheduled` those with a scheduled publication (failed ones too), `missing` the items ' +
      'without a version in `locale`',
    schema: { type: 'string', enum: [...CONTENT_STATUS_FILTERS] },
  },
  { name: 'q', description: 'Part of the title or slug (at most 200 characters)' },
  ...PAGE_PARAMS,
];

const ID = [{ name: 'id', description: 'UUID' }] as const;
const LIST_ERRORS = {
  '400': '`invalid_query` (`details.parameter`: unknown, repeated or invalid) or `invalid_locale`',
};

const CONTENT_OPERATIONS: readonly ManageOperation[] = [
  {
    operationId: 'listPages',
    method: 'GET',
    path: '/pages',
    summary: 'Pages in every state',
    description:
      'The pages in one content language, the home page first, then the latest change first: ' +
      'drafts, versions in review, published and taken offline, each with the state of its ' +
      'working copy and scheduled publication and the states of the other languages.',
    tag: 'content',
    scope: 'content:read',
    query: LIST_QUERY,
    etag: true,
    status: 200,
    response: managedPageListSchema,
    errors: LIST_ERRORS,
    handler: async (ctx) => ({ body: await pagesBody(ctx.db, ctx.query) }),
  },
  {
    operationId: 'getPage',
    method: 'GET',
    path: '/pages/{id}',
    summary: 'A page with every language, working copy and schedule',
    description:
      'Every language version as stored (`content`: the live one when published) with its ' +
      'unpublished changes (`workingCopy`) and scheduled publication. Blocks come as stored: ' +
      'media and other content are named by their IDs.',
    tag: 'content',
    scope: 'content:read',
    parameters: ID,
    etag: true,
    status: 200,
    response: managedPageSchema,
    errors: { '404': 'Unknown endpoint, or no such page' },
    handler: async (ctx) => ({ body: await pageBody(ctx.db, ctx.params.id ?? '') }),
  },
  {
    operationId: 'listPosts',
    method: 'GET',
    path: '/posts',
    summary: 'Posts in every state',
    description: 'Like `/pages`, the latest change first, with the categories of each post.',
    tag: 'content',
    scope: 'content:read',
    query: LIST_QUERY,
    etag: true,
    status: 200,
    response: managedPostListSchema,
    errors: LIST_ERRORS,
    handler: async (ctx) => ({ body: await postsBody(ctx.db, ctx.query) }),
  },
  {
    operationId: 'getPost',
    method: 'GET',
    path: '/posts/{id}',
    summary: 'A post with its shared fields and every language',
    description:
      'The live shared fields (cover, categories, tags, authors, related catalog items) and ' +
      'their working copy, and every language version with its working copy and schedule. ' +
      'Rich text comes as stored (Tiptap JSON).',
    tag: 'content',
    scope: 'content:read',
    parameters: ID,
    etag: true,
    status: 200,
    response: managedPostSchema,
    errors: { '404': 'Unknown endpoint, or no such post' },
    handler: async (ctx) => ({ body: await postBody(ctx.db, ctx.params.id ?? '') }),
  },
  {
    operationId: 'listCatalogItems',
    method: 'GET',
    path: '/catalog/items',
    summary: 'Catalog items in every state',
    description:
      'Like `/pages`, in the order of the admin list; `q` also looks in model numbers, `type` ' +
      'keeps one catalog type (an unknown key lists nothing). 404 while the catalog is off.',
    tag: 'content',
    scope: 'content:read',
    module: 'catalog',
    query: [...LIST_QUERY, { name: 'type', description: 'Key of a catalog type' }],
    etag: true,
    status: 200,
    response: managedItemListSchema,
    errors: LIST_ERRORS,
    handler: async (ctx) => ({ body: await itemsBody(ctx.db, ctx.query) }),
  },
  {
    operationId: 'getCatalogItem',
    method: 'GET',
    path: '/catalog/items/{id}',
    summary: 'A catalog item with its shared fields and every language',
    description:
      'The live shared fields (category, model, brand, gallery, downloads, related items, spec ' +
      'values) and their working copy, and every language version with its working copy and ' +
      'schedule. 404 while the catalog is off.',
    tag: 'content',
    scope: 'content:read',
    module: 'catalog',
    parameters: ID,
    etag: true,
    status: 200,
    response: managedItemSchema,
    errors: { '404': 'Unknown endpoint, no such item, or the catalog is off' },
    handler: async (ctx) => ({ body: await itemBody(ctx.db, ctx.params.id ?? '') }),
  },
  {
    operationId: 'searchContent',
    method: 'GET',
    path: '/search',
    summary: 'Search content in every state',
    description:
      'Language versions of pages, posts and catalog items whose title, slug (or model number) ' +
      'contains `q` — case, accents and Arabic variants do not matter — in every state and every ' +
      'language unless `locale` is given; the latest change first. Like the admin lists, it ' +
      'looks at the language versions, not at their working copies. Catalog items only while ' +
      'the catalog is on.',
    tag: 'content',
    scope: 'content:read',
    query: [
      { name: 'q', description: 'At most 200 characters', required: true },
      { name: 'locale', description: 'Only this content language' },
      {
        name: 'type',
        description: `Comma-separated: ${SEARCH_TYPES.join(', ')}; all when left out`,
      },
      ...PAGE_PARAMS,
    ],
    etag: true,
    status: 200,
    limit: 'search',
    response: managedSearchSchema,
    errors: {
      ...LIST_ERRORS,
      '429':
        `Rate limit reached: ${MANAGEMENT_RATE_LIMIT} requests and ` +
        `${MANAGEMENT_SEARCH_RATE_LIMIT} searches a minute per token, at most ` +
        `${MANAGEMENT_SEARCH_CONCURRENCY} searches at once; see Retry-After`,
    },
    handler: async (ctx) => ({ body: await searchBody(ctx.db, ctx.query, ctx.active) }),
  },
  {
    operationId: 'listInquiries',
    method: 'GET',
    path: '/inquiries',
    summary: 'Inquiries',
    description:
      'The newest first, like the admin list: without spam unless `status` is `spam` or `all`. ' +
      'Read only. 404 while inquiries are off.',
    tag: 'inquiries',
    scope: 'content:read',
    module: 'inquiries',
    query: [
      {
        name: 'status',
        description: 'Only this status, or `all`; every status but spam when left out',
        schema: { type: 'string', enum: [...INQUIRY_STATUSES, 'all'] },
      },
      { name: 'businessType', description: 'Key of a business type' },
      { name: 'assignee', description: 'An account ID, or `none` for inquiries nobody follows up' },
      {
        name: 'from',
        description: 'First day, YYYY-MM-DD in the site time zone',
        schema: { type: 'string', format: 'date' },
      },
      { name: 'to', description: 'Last day, included', schema: { type: 'string', format: 'date' } },
      {
        name: 'q',
        description: 'Part of the name, e-mail, phone, company, city or message',
      },
      ...PAGE_PARAMS,
    ],
    etag: true,
    status: 200,
    response: managedInquiryListSchema,
    errors: { '400': '`invalid_query` (`details.parameter`)' },
    handler: async (ctx) => ({ body: await inquiriesBody(ctx.db, ctx.query) }),
  },
  {
    operationId: 'getInquiry',
    method: 'GET',
    path: '/inquiries/{id}',
    summary: 'An inquiry with its notes and visitor',
    description:
      'Everything the visitor sent, where they came from, the notes, who follows it up, and the ' +
      "visitor's address and browser (personal data). Read only. 404 while inquiries are off.",
    tag: 'inquiries',
    scope: 'content:read',
    module: 'inquiries',
    parameters: ID,
    etag: true,
    status: 200,
    response: managedInquirySchema,
    errors: { '404': 'Unknown endpoint, no such inquiry, or inquiries are off' },
    handler: async (ctx) => ({ body: await inquiryBody(ctx.db, ctx.params.id ?? '') }),
  },
];

export const MANAGE_OPERATIONS: readonly ManageOperation[] = [
  {
    operationId: 'getSystemStatus',
    method: 'GET',
    path: '/system/status',
    summary:
      'System status: database, worker, queues, backups, disk, webhooks, storage and modules',
    description:
      'Every check with its status (`ok`, `warn`, `fail`), the reasons for it and its values; ' +
      '`status` is the worst of them. Always 200 with the result, also when a check fails; 503 ' +
      'only when the database cannot be reached. Worked out afresh on every call, never cached.',
    tag: 'system',
    scope: 'system:read',
    status: 200,
    response: systemStatusSchema,
    handler: async (ctx) => ({ body: await ctx.systemStatus() }),
  },
  {
    operationId: 'startStorageCheck',
    method: 'POST',
    path: '/storage/check',
    summary: 'Start an origin check of the frontend',
    description:
      "Queues a check that reads the frontend's pages, takes the media addresses on them and " +
      'sends each a `HEAD`: where the media come from (this CMS, R2, other domains) and which ' +
      'addresses differ from the settings, cannot be reached or are of files that are gone. ' +
      'Without `urls` it reads the home page of every content language and the 5 most recently ' +
      `published or updated items (at most 10 pages); \`urls\` (at most ${CHECK_MAX_URLS}) are ` +
      'absolute addresses or paths on the origin of the frontend base URL. One check at a time; ' +
      'the worker runs it. Answers 202 with the queued check; read the result at `Location`.',
    tag: 'storage',
    scope: 'storage:check',
    requestBody: storageCheckRequestSchema,
    status: 202,
    response: storageCheckSchema,
    errors: {
      '400':
        '`invalid_body` (not JSON or not the schema) or `check_urls` (`details.invalid`, ' +
        '`details.foreign`: the lines at fault; `details.tooMany`: the limit)',
      '409': '`check_running`: another check is queued or running (`details.id`)',
    },
    handler: async (ctx) => {
      const { urls } = await jsonBody(ctx.request, storageCheckRequestSchema);
      try {
        const check = await startStorageCheck(ctx.db, ctx.jobs, {
          requester: { source: 'api', tokenId: ctx.tokenId, ip: ctx.clientIp },
          lines: urls ?? [],
          cmsOrigin: ctx.origin,
        });
        return {
          body: storageCheckBody(check),
          headers: { Location: `${MANAGEMENT_API_PREFIX}/storage/checks/${check.id}` },
        };
      } catch (error) {
        if (!(error instanceof MediaError)) throw error;
        if (error.code === 'check_running') {
          throw new ManageError(409, 'check_running', 'Another origin check is queued or running', {
            id: error.details.id,
          });
        }
        if (error.code === 'check_urls') {
          throw new ManageError(400, 'check_urls', 'Some page addresses are not accepted', {
            ...error.details,
          });
        }
        throw error;
      }
    },
  },
  {
    operationId: 'getStorageCheck',
    method: 'GET',
    path: '/storage/checks/{id}',
    summary: 'Read an origin check of the frontend',
    description:
      'One check by its ID, or `latest` for the newest whatever its state. A queued or running ' +
      'check has its progress (`phase`, `total`, `checked`); a finished one the whole report: ' +
      'every page read and every address found (at most 500) with where it points, where the ' +
      'APIs point its file now, the answer and the recorded headers. The 20 latest checks are ' +
      'kept.',
    tag: 'storage',
    scope: 'storage:check',
    parameters: [{ name: 'id', description: 'The UUID of a check, or `latest`' }],
    status: 200,
    response: storageCheckSchema,
    errors: { '404': 'Unknown endpoint, or no such check' },
    handler: async (ctx) => {
      const check = await storageCheck(ctx.db, ctx.params.id ?? '');
      if (!check) throw new ManageError(404, 'not_found', 'No such origin check');
      return { body: storageCheckBody(check) };
    },
  },
  ...CONTENT_OPERATIONS,
];

/** The path parameters of `path` when it matches the template, else null. */
function matchPath(template: string, path: string): Record<string, string> | null {
  const want = template.split('/');
  const got = path.split('/');
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (const [i, part] of want.entries()) {
    const value = got[i]!;
    if (part.startsWith('{') && part.endsWith('}')) {
      if (!value) return null;
      try {
        params[part.slice(1, -1)] = decodeURIComponent(value);
      } catch {
        return null;
      }
    } else if (part !== value) {
      return null;
    }
  }
  return params;
}

/** The operation for a request, the methods the path allows, or null for an unknown path. */
export function matchManageOperation(
  method: string,
  path: string,
): { operation: ManageOperation; params: Record<string, string> } | { methods: string[] } | null {
  const onPath = MANAGE_OPERATIONS.flatMap((operation) => {
    const params = matchPath(operation.path, path);
    return params ? [{ operation, params }] : [];
  });
  if (onPath.length === 0) return null;
  const wanted = method === 'HEAD' ? 'GET' : method;
  const found = onPath.find(({ operation }) => operation.method === wanted);
  if (found) return found;
  const methods = onPath.map(({ operation }) => operation.method);
  return { methods: methods.includes('GET') ? [...methods, 'HEAD'] : methods };
}
