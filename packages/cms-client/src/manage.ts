// `@bluepax/cms-client/manage`: the Management API v1 (docs/spec/README.md chapter 6,
// "Management API" and "健康检查"; docs/adr/0025). Its contract, the Zod schemas of the responses
// from which the CMS generates the Management OpenAPI document and against which its tests parse
// real responses, and a small client for operations and internal systems. Apart from the root
// entry, so frontends never load it. Server-side only, like the Delivery client: a Management
// Token must never reach a browser.
//
// The schemas are registered in `managementRegistry`, not in Zod's global registry, so the
// Delivery document (generated from the global registry) does not list them.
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
  getSystemStatus: { path: '/system/status', query: [], scope: 'system:read' },
} as const satisfies Record<string, { path: string; query: readonly string[]; scope: string }>;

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
  'never_succeeded',
  'backup_late',
  'last_failed',
] as const;
export const DISK_REASONS = ['low_space', 'unavailable'] as const;
export const WEBHOOKS_REASONS = ['failed_deliveries'] as const;
export const STORAGE_SYNC_REASONS = [
  'not_enabled',
  'backfilling',
  'paused',
  'sync_failed',
  'sync_stalled',
  'verify_unrecoverable',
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
    name: z.string().describe('`backup`, `cleanup`, `publish` or `webhook`'),
    due: z.int().describe('Jobs whose start time has passed but that no worker has taken yet'),
    oldestDueAt: isoDate.nullable().describe('The earliest start time among them'),
    failed: z.int().describe('Jobs that failed for good in the last 24 hours'),
    served: z
      .boolean()
      .describe(
        'Whether a running worker takes jobs from this queue. While some worker runs, jobs waiting in a queue none of them takes (`backup` in processes without a backups folder) do not count toward `jobs_waiting`',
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
    reasons: reasons(BACKUPS_REASONS),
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
  })
  .register(managementRegistry, { id: 'WebhooksCheck' });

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
      disk: diskCheckSchema,
      webhooks: webhooksCheckSchema,
      storageSync: storageSyncCheckSchema,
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
export type DiskVolume = z.infer<typeof diskVolumeSchema>;
export type DiskCheck = z.infer<typeof diskCheckSchema>;
export type WebhooksCheck = z.infer<typeof webhooksCheckSchema>;
export type StorageSyncCheck = z.infer<typeof storageSyncCheckSchema>;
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

  /** `GET /openapi.json`: the OpenAPI 3.1 document of the Management API (no token needed). */
  getOpenApi(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.#request('/openapi.json', options, false);
  }

  async #request<T>(path: string, options: RequestOptions | undefined, auth: boolean): Promise<T> {
    const url = `${this.#root}${path}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${this.#token}`;
    const signals: AbortSignal[] = [];
    if (options?.signal) signals.push(options.signal);
    const timer = this.#timeout > 0 ? AbortSignal.timeout(this.#timeout) : undefined;
    if (timer) signals.push(timer);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, { method: 'GET', headers, ...(signal && { signal }) });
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
