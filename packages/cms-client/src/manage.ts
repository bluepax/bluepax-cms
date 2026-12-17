// `@bluepax/cms-client/manage`: the Management API v1 (docs/spec/README.md chapter 6,
// "Management API" and "健康检查"; docs/adr/0025). Its contract, the Zod schemas of the responses
// from which the CMS generates the Management OpenAPI document and against which its tests parse
// real responses, and a small client for operations and internal systems. Apart from the root
// entry, so frontends never load it. Server-side only, like the Delivery client: a Management
// Token must never reach a browser.
//
// The schemas are registered in `managementRegistry`, not in Zod's global registry, so the
// Delivery document (generated from the global registry) does not list them. The origin check
// (`/storage/check`, docs/adr/0031) joined in M3.
import { z } from 'zod';
import { apiRoot, isBrowser } from './api-root.ts';
import { DEFAULT_TIMEOUT, type FetchLike, type RequestOptions } from './client.ts';
import { CmsError, errorFromResponse } from './errors.ts';

/** Path prefix of the Management API on the CMS. */
export const MANAGEMENT_API_PREFIX = '/api/manage/v1';
/** Requests per Management Token and minute (chapter 13). */
export const MANAGEMENT_RATE_LIMIT = 120;

/**
 * The Management API v1 operations the client calls, keyed by their OpenAPI `operationId`. The
 * CMS's tests compare this table with its own operations table.
 */
export const MANAGEMENT_ENDPOINTS = {
  getSystemStatus: { method: 'GET', path: '/system/status', query: [], scope: 'system:read' },
  startStorageCheck: { method: 'POST', path: '/storage/check', query: [], scope: 'storage:check' },
  getStorageCheck: {
    method: 'GET',
    path: '/storage/checks/{id}',
    query: [],
    scope: 'storage:check',
  },
} as const satisfies Record<
  string,
  { method: 'GET' | 'POST'; path: string; query: readonly string[]; scope: string }
>;

export type ManagementOperationId = keyof typeof MANAGEMENT_ENDPOINTS;

/** The schemas of the Management API, with their component ids. */
export const managementRegistry = z.registry<{ id: string }>();

const isoDate = z.iso.datetime({ offset: true }).describe('ISO 8601, UTC');

export const managementErrorSchema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .register(managementRegistry, { id: 'Error' });

/** States of a check and of the whole system, from best to worst. */
export const CHECK_STATUSES = ['ok', 'warn', 'fail'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

const checkStatus = z
  .enum(CHECK_STATUSES)
  .describe('`ok`, `warn` (look at it soon) or `fail` (act now)');
/** Checks that have nothing to explain yet. */
const noReasons = z.array(z.string()).max(0);
const reasons = <const T extends readonly [string, ...string[]]>(codes: T) =>
  z.array(z.enum(codes)).describe('Why the check is not `ok`; empty when it is');

export const WORKER_REASONS = ['no_worker', 'heartbeat_late'] as const;
export const QUEUES_REASONS = ['jobs_waiting', 'failed_jobs', 'failed_schedules'] as const;
export const BACKUPS_REASONS = [
  'not_configured',
  'disabled',
  'never_succeeded',
  'backup_late',
  'last_failed',
] as const;
export const DISK_REASONS = ['low_space', 'unavailable'] as const;
export const WEBHOOKS_REASONS = ['failed_deliveries', 'failed_inquiry_deliveries'] as const;
export const MAIL_REASONS = ['failed_mails'] as const;
export const STORAGE_SYNC_REASONS = [
  'not_enabled',
  'backfilling',
  'paused',
  'sync_failed',
  'sync_stalled',
  'verify_unrecoverable',
] as const;
export const OFFSITE_REASONS = [
  'not_enabled',
  'backups_disabled',
  'untested',
  'never_succeeded',
  'offsite_late',
  'last_failed',
] as const;
export const ORIGIN_CHECK_REASONS = [
  'never_checked',
  'outdated',
  'check_failed',
  'mismatch',
  'unreachable',
  'stale',
] as const;

export const databaseCheckSchema = z
  .object({
    status: checkStatus,
    reasons: noReasons,
    latencyMs: z.number().nonnegative().describe('Time of `select 1`, in milliseconds'),
  })
  .register(managementRegistry, { id: 'DatabaseCheck' });

export const workerProcessSchema = z
  .object({
    name: z.string().nullable().describe('The roles of the process, e.g. `web,worker`'),
    host: z.string(),
    pid: z.int(),
    queues: z.array(z.string()).describe('The queues it takes jobs from'),
    startedAt: isoDate,
    heartbeatAt: isoDate,
  })
  .register(managementRegistry, { id: 'WorkerProcess' });

export const workerCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(WORKER_REASONS),
    workers: z
      .array(workerProcessSchema)
      .describe('Worker processes that have not stopped, newest heartbeat first'),
    lastHeartbeatAt: isoDate.nullable(),
  })
  .register(managementRegistry, { id: 'WorkerCheck' });

export const queueStateSchema = z
  .object({
    name: z
      .string()
      .describe('The queue, e.g. `backup`, `cleanup`, `mail`, `offsite`, `publish` or `webhook`'),
    due: z.int().describe('Jobs whose start time has passed but that no worker has taken yet'),
    oldestDueAt: isoDate.nullable().describe('The earliest start time among them'),
    failed: z.int().describe('Jobs that failed for good in the last 24 hours'),
    served: z
      .boolean()
      .describe(
        'Whether a running worker takes jobs from this queue. While some worker runs, jobs waiting in a queue none of them takes (`backup` and `offsite` in processes without a backups folder) do not count toward `jobs_waiting`',
      ),
  })
  .register(managementRegistry, { id: 'QueueState' });

export const queuesCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(QUEUES_REASONS),
    queues: z.array(queueStateSchema),
    failedSchedules: z.int().describe('Scheduled publications that failed in the last 24 hours'),
  })
  .register(managementRegistry, { id: 'QueuesCheck' });

export const backupsCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(BACKUPS_REASONS).describe(
      'Why the check is not `ok`; `disabled` when an admin switched the daily backup off (its age is not judged then), `never_succeeded` before the first daily backup',
    ),
    lastSuccess: z
      .object({ finishedAt: isoDate, file: z.string().nullable(), bytes: z.int().nullable() })
      .nullable()
      .describe('The latest daily backup that succeeded'),
    lastFailure: z
      .object({ finishedAt: isoDate, error: z.string().nullable() })
      .nullable()
      .describe('The latest daily backup that failed'),
  })
  .register(managementRegistry, { id: 'BackupsCheck' });

export const offsiteCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(OFFSITE_REASONS).describe(
      'Why the check is not `ok`; also `not_enabled`, `backups_disabled` (the daily backup is switched off) and `never_succeeded` (no daily backup in R2 yet, counted from enabling)',
    ),
    enabled: z.boolean().describe('Daily backups are copied to the off-site R2 bucket'),
    bucket: z.string().nullable().describe('The off-site bucket, when one is set up'),
    newest: z
      .object({ file: z.string(), takenAt: isoDate })
      .nullable()
      .describe('The newest daily backup in the bucket, as the latest successful sync left it'),
    lastSuccess: z
      .object({ finishedAt: isoDate, uploaded: z.int() })
      .nullable()
      .describe('The latest sync that succeeded and how many backups it copied'),
    lastFailure: z
      .object({ finishedAt: isoDate, error: z.string().nullable() })
      .nullable()
      .describe('The latest sync that failed'),
  })
  .register(managementRegistry, { id: 'OffsiteCheck' });

export const diskVolumeSchema = z
  .object({
    uses: z
      .array(z.enum(['uploads', 'backups']))
      .describe('What this CMS keeps on the volume: uploaded media, backups'),
    freeBytes: z.int().describe('Space available to the CMS'),
    totalBytes: z.int(),
  })
  .register(managementRegistry, { id: 'DiskVolume' });

export const diskCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(DISK_REASONS),
    volumes: z.array(diskVolumeSchema),
  })
  .register(managementRegistry, { id: 'DiskCheck' });

export const webhooksCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(WEBHOOKS_REASONS),
    configured: z.boolean().describe('A webhook URL and secret are set'),
    last24h: z
      .object({ delivered: z.int(), failed: z.int(), pending: z.int() })
      .describe('Deliveries created in the last 24 hours, by state'),
    inquiries: z
      .object({
        addresses: z.int().describe('Enabled push addresses'),
        last24h: z
          .object({ delivered: z.int(), failed: z.int(), pending: z.int() })
          .describe('Pushes of inquiries created in the last 24 hours, by state; tests left out'),
      })
      .nullable()
      .describe(
        'Pushes of inquiries to their own addresses; null while the inquiries module is off',
      ),
  })
  .register(managementRegistry, { id: 'WebhooksCheck' });

export const mailCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(MAIL_REASONS),
    configured: z.boolean().describe('The SMTP settings are saved; without them no mail is sent'),
    last24h: z
      .object({ sent: z.int(), failed: z.int(), pending: z.int() })
      .describe('Mails written in the last 24 hours, by state; test mails do not count'),
  })
  .register(managementRegistry, { id: 'MailCheck' });

export const storageSyncCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(STORAGE_SYNC_REASONS).describe(
      'Why the check is not `ok`; also `not_enabled` (local only) and `backfilling` (older files are still being copied) while it is',
    ),
    mode: z.enum(['local', 'mirror']).describe('`local`, or `mirror` (local + Cloudflare R2)'),
    paused: z
      .boolean()
      .describe('Mirroring is on, but the current R2 settings have not passed a connection test'),
    pending: z.int().describe('Uploads, header rewrites and deletions on R2 still to do'),
    failed: z
      .int()
      .describe('Objects whose upload or deletion failed after every retry; tried again daily'),
    oldestPendingAt: isoDate.nullable(),
    lastSyncedAt: isoDate.nullable().describe('The latest upload to R2 that succeeded'),
    backfill: z
      .object({
        total: z.int().describe('Local objects that existed when mirroring was enabled'),
        synced: z.int().describe('Of those, the ones on R2'),
        completedAt: isoDate.nullable(),
      })
      .nullable()
      .describe('Copying of the files that existed when mirroring was enabled; null while off'),
    origin: z
      .enum(['local', 'r2'])
      .describe('Where media URLs point: the CMS, or R2 for the files synced there'),
    verification: z
      .object({
        at: isoDate.describe('When it finished'),
        status: z.enum(['done', 'failed']),
        unrecoverable: z
          .int()
          .nullable()
          .describe('Files bad both locally and on R2; null when the run failed'),
        orphans: z
          .int()
          .nullable()
          .describe('Objects on R2 the library does not know; null when the run failed'),
      })
      .nullable()
      .describe('The latest full verification of local storage against R2 that finished'),
  })
  .register(managementRegistry, { id: 'StorageSyncCheck' });

const storageEnd = z
  .enum(['local', 'r2'])
  .describe('`local` (the CMS, `/uploads`) or `r2` (the public domain of Cloudflare R2)');

export const storageCheckCountsSchema = z
  .object({
    addresses: z.int().describe('Distinct media addresses found, the skipped ones included'),
    local: z.int().describe('Addresses on the CMS'),
    proxied: z
      .int()
      .describe('Addresses on another domain whose answer carried `X-BluePax-Origin: local`'),
    r2: z.int().describe("Addresses on R2's public domain"),
    other: z.int().describe('Addresses on other domains, the proxied ones included'),
    mismatch: z.int().describe('Files on the other end than the APIs give now'),
    unreachable: z.int().describe('`HEAD` failed or answered other than 2xx (redirects too)'),
    stale: z.int().describe('Local or R2 addresses of files the library no longer has'),
    skipped: z.int().describe('Not checked: over 500 addresses, or the run ran out of time'),
  })
  .register(managementRegistry, { id: 'StorageCheckCounts' });

export const storageCheckPageSchema = z
  .object({
    url: z.string(),
    finalUrl: z.string().nullable().describe('Where the redirects ended; null when not fetched'),
    status: z.int().nullable(),
    error: z
      .string()
      .nullable()
      .describe(
        'Why the page could not be read: `timeout`, `dns_failed`, `address_not_allowed`, `http_<status>`, `not_html`, `redirect_foreign`, `too_many_redirects`…',
      ),
    truncated: z.boolean().describe('Only the first 2 MB were read'),
    addresses: z.int().describe('Media addresses found on the page'),
  })
  .register(managementRegistry, { id: 'StorageCheckPage' });

export const storageCheckAddressSchema = z
  .object({
    url: z.string(),
    source: z.enum(['local', 'r2', 'other']),
    proxied: z.boolean().describe('Another domain whose answer carried `X-BluePax-Origin: local`'),
    key: z.string().nullable().describe('The object key of a local or R2 address'),
    mediaId: z.string().nullable().describe('Null when the library does not know the key'),
    expected: storageEnd
      .nullable()
      .describe('Where the APIs point this file now; null for other domains and unknown keys'),
    problems: z.array(z.enum(['mismatch', 'unreachable', 'stale'])),
    method: z
      .enum(['HEAD', 'GET'])
      .nullable()
      .describe('`GET` when the server refused `HEAD`; null when not checked'),
    status: z.int().nullable(),
    error: z.string().nullable().describe('A network error, or `skipped`'),
    headers: z
      .record(z.string(), z.string())
      .describe(
        'Recorded response headers (lower case): content-type, content-length, cache-control, x-robots-tag, x-bluepax-origin, location, cf-cache-status, age, server',
      ),
    pages: z.array(z.int()).describe('Indexes into `pages`'),
  })
  .register(managementRegistry, { id: 'StorageCheckAddress' });

export const storageCheckRequestSchema = z
  .object({
    urls: z
      .array(z.string())
      .optional()
      .describe(
        'Pages to check, at most 20: absolute addresses or paths (from the frontend base URL) on the origin of the frontend base URL; without it, the default pages',
      ),
  })
  .register(managementRegistry, { id: 'StorageCheckRequest' });

export const storageCheckSchema = z
  .object({
    id: z.uuid(),
    status: z
      .enum(['queued', 'running', 'done', 'failed'])
      .describe('`done` also when addresses have problems; `failed` when no page could be read'),
    source: z.enum(['admin', 'api']).describe('Started on the storage page or with a token'),
    urls: z.array(z.string()).nullable().describe('The pages asked for; null for the defaults'),
    phase: z.enum(['pages', 'addresses']).nullable().describe('While running'),
    total: z.int().nullable().describe('Addresses to check, once the pages are read'),
    checked: z.int(),
    error: z
      .string()
      .nullable()
      .describe('Why it failed: `no_pages`, `timeout`, `interrupted` or `error`'),
    createdAt: isoDate,
    startedAt: isoDate.nullable(),
    finishedAt: isoDate.nullable(),
    basis: z
      .object({
        origin: storageEnd.describe('The media origin when the run started'),
        localBaseUrl: z.string(),
        r2BaseUrl: z.string().nullable(),
        allowPrivate: z.boolean().describe('Loopback and private network addresses were allowed'),
      })
      .nullable()
      .describe('What the addresses were judged by; null until the run starts'),
    counts: storageCheckCountsSchema.nullable(),
    pages: z.array(storageCheckPageSchema).nullable(),
    addresses: z
      .array(storageCheckAddressSchema)
      .nullable()
      .describe('Every address found (at most 500), problems or not'),
  })
  .register(managementRegistry, { id: 'StorageCheck' });

export const originCheckCheckSchema = z
  .object({
    status: checkStatus,
    reasons: reasons(ORIGIN_CHECK_REASONS).describe(
      'Why the check is not `ok`; also `never_checked`, and `outdated` when the media origin changed since the latest check',
    ),
    running: z.boolean().describe('A check is queued or running'),
    latest: z
      .object({
        id: z.uuid(),
        at: isoDate.describe('When it finished'),
        status: z.enum(['done', 'failed']),
        origin: storageEnd.nullable().describe('The media origin it judged by'),
        pages: z.int(),
        pagesFailed: z.int(),
        error: z.string().nullable(),
        counts: storageCheckCountsSchema.nullable(),
      })
      .nullable()
      .describe('The latest origin check of the frontend that finished'),
  })
  .register(managementRegistry, { id: 'OriginCheckCheck' });

export const modulesCheckSchema = z
  .object({
    status: checkStatus,
    reasons: noReasons,
    enabled: z.array(z.string()).describe('IDs of the enabled modules'),
  })
  .register(managementRegistry, { id: 'ModulesCheck' });

export const systemStatusSchema = z
  .object({
    status: checkStatus.describe('The worst status of the checks'),
    checkedAt: isoDate,
    version: z.string(),
    build: z.int(),
    commit: z.string(),
    checks: z.object({
      database: databaseCheckSchema,
      worker: workerCheckSchema,
      queues: queuesCheckSchema,
      backups: backupsCheckSchema,
      offsite: offsiteCheckSchema,
      disk: diskCheckSchema,
      webhooks: webhooksCheckSchema,
      mail: mailCheckSchema,
      storageSync: storageSyncCheckSchema,
      originCheck: originCheckCheckSchema,
      modules: modulesCheckSchema,
    }),
  })
  .register(managementRegistry, { id: 'SystemStatus' });

export type ManagementErrorBody = z.infer<typeof managementErrorSchema>;
export type DatabaseCheck = z.infer<typeof databaseCheckSchema>;
export type WorkerProcess = z.infer<typeof workerProcessSchema>;
export type WorkerCheck = z.infer<typeof workerCheckSchema>;
export type QueueState = z.infer<typeof queueStateSchema>;
export type QueuesCheck = z.infer<typeof queuesCheckSchema>;
export type BackupsCheck = z.infer<typeof backupsCheckSchema>;
export type OffsiteCheck = z.infer<typeof offsiteCheckSchema>;
export type DiskVolume = z.infer<typeof diskVolumeSchema>;
export type DiskCheck = z.infer<typeof diskCheckSchema>;
export type WebhooksCheck = z.infer<typeof webhooksCheckSchema>;
export type MailCheck = z.infer<typeof mailCheckSchema>;
export type StorageSyncCheck = z.infer<typeof storageSyncCheckSchema>;
export type StorageCheckCounts = z.infer<typeof storageCheckCountsSchema>;
export type StorageCheckPage = z.infer<typeof storageCheckPageSchema>;
export type StorageCheckAddress = z.infer<typeof storageCheckAddressSchema>;
export type StorageCheck = z.infer<typeof storageCheckSchema>;
export type OriginCheckCheck = z.infer<typeof originCheckCheckSchema>;
export type ModulesCheck = z.infer<typeof modulesCheckSchema>;
export type SystemStatus = z.infer<typeof systemStatusSchema>;
export type SystemCheckName = keyof SystemStatus['checks'];

/** The worse of two states. */
export function worseStatus(a: CheckStatus, b: CheckStatus): CheckStatus {
  return CHECK_STATUSES.indexOf(a) >= CHECK_STATUSES.indexOf(b) ? a : b;
}

export interface ManagementClientOptions {
  /** The CMS's public URL, e.g. `https://cms.example.com`; the client adds `/api/manage/v1`. */
  baseUrl: string;
  /** A Management Token from the CMS's "接入与 API" page. */
  token: string;
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike | undefined;
  /** Milliseconds before a request is given up (`kind: 'timeout'`); 0 for none. Default 10 000. */
  timeout?: number | undefined;
  /** See `CmsClientOptions.dangerouslyAllowBrowser`. */
  dangerouslyAllowBrowser?: boolean | undefined;
}

export class ManagementClient {
  readonly #root: string;
  readonly #token: string;
  readonly #timeout: number;
  readonly #fetch: FetchLike;

  constructor(options: ManagementClientOptions) {
    if (isBrowser() && !options.dangerouslyAllowBrowser) {
      throw new Error(
        'The BluePax Management client runs on the server only: a Management Token must never reach a browser',
      );
    }
    if (typeof options.token !== 'string' || options.token.trim() === '') {
      throw new TypeError('token is required (a Management Token from the CMS)');
    }
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('timeout must be >= 0');
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') throw new TypeError('no fetch function is available');
    this.#fetch = fetchFn;
    this.#root = apiRoot(options.baseUrl, MANAGEMENT_API_PREFIX);
    this.#token = options.token.trim();
    this.#timeout = timeout;
  }

  /** The API root, e.g. `https://cms.example.com/api/manage/v1`. */
  get apiUrl(): string {
    return this.#root;
  }

  /**
   * `GET /system/status` (scope `system:read`): every check with its state, reasons and values,
   * and the worst state as `status`. A `fail` is still a 200; only an unreachable database makes
   * it a 503 (`kind: 'server'`). Never cached.
   */
  getSystemStatus(options?: RequestOptions): Promise<SystemStatus> {
    return this.#request(MANAGEMENT_ENDPOINTS.getSystemStatus.path, options, true);
  }

  /**
   * `POST /storage/check` (scope `storage:check`): starts an origin check of the frontend — of the
   * default pages, or of up to 20 pages on the frontend's origin. Answers at once (202) with the
   * queued check; read its result with `getStorageCheck`. Another check still running is a 409
   * (`check_running`), pages that are no addresses or on another origin a 400 (`check_urls`).
   */
  startStorageCheck(
    urls?: readonly string[] | undefined,
    options?: RequestOptions,
  ): Promise<StorageCheck> {
    return this.#request(MANAGEMENT_ENDPOINTS.startStorageCheck.path, options, true, {
      method: 'POST',
      body: JSON.stringify(urls ? { urls } : {}),
    });
  }

  /**
   * `GET /storage/checks/{id}` (scope `storage:check`): one origin check with its progress or
   * result; `latest` for the most recent one. 404 when there is none.
   */
  getStorageCheck(id: string, options?: RequestOptions): Promise<StorageCheck> {
    return this.#request(
      MANAGEMENT_ENDPOINTS.getStorageCheck.path.replace('{id}', encodeURIComponent(id)),
      options,
      true,
    );
  }

  /** `GET /openapi.json`: the OpenAPI 3.1 document of the Management API (no token needed). */
  getOpenApi(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#request('/openapi.json', options, false);
  }

  async #request<T>(
    path: string,
    options: RequestOptions | undefined,
    auth: boolean,
    send: { method: 'POST'; body: string } | undefined = undefined,
  ): Promise<T> {
    const url = `${this.#root}${path}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${this.#token}`;
    if (send) headers['Content-Type'] = 'application/json';
    const signals: AbortSignal[] = [];
    if (options?.signal) signals.push(options.signal);
    const timer = this.#timeout > 0 ? AbortSignal.timeout(this.#timeout) : undefined;
    if (timer) signals.push(timer);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, {
        method: send?.method ?? 'GET',
        headers,
        ...(send && { body: send.body }),
        ...(signal && { signal }),
      });
      if (!response.ok) throw await errorFromResponse(response, url);
      text = await response.text();
    } catch (error) {
      if (error instanceof CmsError) throw error;
      if (options?.signal?.aborted) throw error;
      const timedOut = timer?.aborted === true;
      throw new CmsError(
        {
          kind: timedOut ? 'timeout' : 'network',
          status: 0,
          code: timedOut ? 'timeout' : 'network_error',
          message: timedOut
            ? `The CMS did not answer within ${this.#timeout} ms`
            : 'The CMS could not be reached',
          url,
        },
        { cause: error },
      );
    }
    try {
      return JSON.parse(text) as T;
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
  }
}

/** A Management API client; see `ManagementClientOptions`. */
export function createManagementClient(options: ManagementClientOptions): ManagementClient {
  return new ManagementClient(options);
}

export { CmsError, isCmsError, type CmsErrorKind } from './errors.ts';
export type { FetchLike, RequestOptions } from './client.ts';
