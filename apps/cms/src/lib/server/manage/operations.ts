// The operations of the Management API v1 (docs/spec/README.md chapter 6, "Management API";
// docs/adr/0025). One table drives routing and the OpenAPI document. M2 serves the system status,
// M3 the origin check of the frontend (docs/adr/0031); reading content and inquiries follow with
// M4. There is no endpoint that changes site settings, robots or the verification tags (chapter
// 12, item 5).
import {
  MANAGEMENT_API_PREFIX,
  storageCheckRequestSchema,
  storageCheckSchema,
  systemStatusSchema,
  type StorageCheck,
  type SystemStatus,
} from '@bluepax/cms-client/manage';
import type { Database, ManagementScope } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import type { z } from 'zod';
import { MediaError } from '../modules/media/errors.ts';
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
  request: Request;
  systemStatus: () => Promise<SystemStatus>;
}

/** What an operation answers: a JSON body, 200 unless the operation says otherwise. */
export interface ManageResult {
  body: unknown;
  headers?: Record<string, string>;
}

/** A refusal with its status, code and details, answered as `{ error }`. */
export class ManageError extends Error {
  override name = 'ManageError';
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ManageOperation {
  operationId: string;
  method: 'GET' | 'POST';
  /** With `{name}` for a path parameter. */
  path: string;
  summary: string;
  description: string;
  tag: 'system' | 'storage';
  scope: ManagementScope;
  parameters?: readonly { name: string; description: string }[];
  /** The JSON body it accepts (optional). */
  requestBody?: z.ZodType;
  /** 200, or 202 for a job that runs later. */
  status: 200 | 202;
  response: z.ZodType;
  /** Errors of this operation besides the ones every operation can answer. */
  errors?: Record<string, string>;
  handler: (ctx: ManageContext) => Promise<ManageResult>;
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
