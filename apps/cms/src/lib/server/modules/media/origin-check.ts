// The origin check of the frontend (docs/spec/README.md chapter 5, "前台源站检查"; docs/adr/0031).
// An admin on the storage page or a Management Token starts one; the worker's `origin-check` queue
// reads the frontend's pages, takes the media addresses from them and sends each a `HEAD`. Every
// address on the CMS or on R2 is judged file by file against the end the APIs give for that file
// now; the report says where the frontend's media come from and which addresses are on the wrong
// end, unreachable, or of files the library no longer has. A check changes no data.
import {
  allQueries,
  schema,
  type Database,
  type Executor,
  type StorageCheckAddress,
  type StorageCheckEnd,
  type StorageCheckPage,
  type StorageCheckResult,
} from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { absoluteUrl } from '@bluepax/presets';
import { and, desc, eq, gt, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { isUuid } from '../../content/status.ts';
import { entryPath, publishedAddresses, routingSetup } from '../../content/routes.ts';
import { exportInstanceConfig } from '../../instance.ts';
import { log } from '../../log.ts';
import { fetchChecked, headerValue, type OutboundResult } from '../../security/outbound.ts';
import type { Resolver } from '../../webhooks/target.ts';
import { webhookState } from '../api/webhooks.ts';
import { MediaError } from './errors.ts';
import { UPLOADS_PATH } from './files.ts';
import type { Actor } from './library.ts';
import { LOCAL_DRIVER, MIRROR_DRIVER } from './mirror.ts';
import { mediaDistribution } from './origin.ts';
import { decodeBody, isHtml, mediaAddresses } from './origin-check-html.ts';
import { r2PublicBaseUrl } from './r2.ts';
import { eachLimited } from './verification.ts';

/** A queued or running check without progress for this long counts as interrupted. */
export const CHECK_STALE_MS = 10 * 60_000;
/** Checks kept; older ones are removed when a new one starts. */
const KEEP = 20;
/** Pages an admin or a token may name. */
export const CHECK_MAX_URLS = 20;
/** Longest page address accepted. */
const MAX_URL_LENGTH = 2000;
/** Default pages: the home pages, then the most recent content, at most this many in all. */
const DEFAULT_PAGES = 10;
const RECENT_CONTENT = 5;
/** Time per page and per address. */
const TIMEOUT_MS = 10_000;
/** Pages read side by side, each up to this size. */
const PAGE_CONCURRENCY = 2;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Redirects followed per page, and only to the frontend's own origin. */
const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Distinct addresses checked per run; the rest are counted as skipped. */
export const CHECK_MAX_ADDRESSES = 500;
/** Addresses checked side by side. */
const HEAD_CONCURRENCY = 4;
/** A run stops checking addresses after this long (pg-boss ends the job at 15 minutes). */
const RUN_LIMIT_MS = 10 * 60_000;
/** Progress is written at least this often while a run works. */
const HEARTBEAT_MS = 5_000;
/** Response headers kept per address, each cut to HEADER_MAX characters. */
const RECORDED_HEADERS = [
  'content-type',
  'content-length',
  'cache-control',
  'x-robots-tag',
  'x-bluepax-origin',
  'location',
  'cf-cache-status',
  'age',
  'server',
] as const;
const HEADER_MAX = 200;
/** Keys looked up in the library per query. */
const KEY_CHUNK = 1000;

const CHECK_LOCK = 'media.storage_check';
const SVG = 'image/svg+xml';

export type StorageCheckStatus = 'queued' | 'running' | 'done' | 'failed';
export type StorageCheckPhase = 'pages' | 'addresses';
export type StorageCheckCounts = StorageCheckResult['counts'];

/** One origin check; a queued or running one without progress reads as failed `interrupted`. */
export interface StorageCheckView {
  id: string;
  status: StorageCheckStatus;
  source: 'admin' | 'api';
  /** The pages asked for; null for the default pages. */
  urls: string[] | null;
  phase: StorageCheckPhase | null;
  total: number | null;
  checked: number;
  /** Why it failed: `no_pages`, `timeout`, `interrupted` or `error`. */
  error: string | null;
  requestedBy: string | null;
  tokenId: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  result: StorageCheckResult | null;
}

type Row = typeof schema.storageChecks.$inferSelect;

const isActive = (status: string) => status === 'queued' || status === 'running';

function viewOf(row: Row, now = Date.now()): StorageCheckView {
  const active = isActive(row.status);
  const stale = active && now - row.updatedAt.getTime() > CHECK_STALE_MS;
  return {
    id: row.id,
    status: stale ? 'failed' : (row.status as StorageCheckStatus),
    source: row.source as StorageCheckView['source'],
    urls: row.urls ?? null,
    phase: active && !stale ? (row.phase as StorageCheckPhase | null) : null,
    total: row.total,
    checked: row.checked,
    error: stale ? 'interrupted' : row.error,
    requestedBy: row.requestedBy,
    tokenId: row.tokenId,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    result: row.result ?? null,
  };
}

/** A check without its addresses, for lists and the system status. */
export interface StorageCheckSummary {
  id: string;
  status: StorageCheckStatus;
  source: 'admin' | 'api';
  /** Pages asked for; 0 for the default pages. */
  urls: number;
  phase: StorageCheckPhase | null;
  total: number | null;
  checked: number;
  error: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  /** The media origin it judged by; null when it did not get that far. */
  origin: StorageCheckEnd | null;
  pages: number;
  pagesFailed: number;
  counts: StorageCheckCounts | null;
}

function summaryColumns() {
  const c = schema.storageChecks;
  return {
    id: c.id,
    status: c.status,
    source: c.source,
    urls: sql<number>`coalesce(jsonb_array_length(${c.urls}), 0)::int`,
    phase: c.phase,
    total: c.total,
    checked: c.checked,
    error: c.error,
    createdAt: c.createdAt,
    finishedAt: c.finishedAt,
    updatedAt: c.updatedAt,
    origin: sql<StorageCheckEnd | null>`${c.result} -> 'basis' ->> 'origin'`,
    pages: sql<number>`coalesce(jsonb_array_length(${c.result} -> 'pages'), 0)::int`,
    pagesFailed: sql<number>`(select count(*)::int from jsonb_array_elements(${c.result} -> 'pages') as p
                              where p ->> 'error' is not null)`,
    counts: sql<StorageCheckCounts | null>`${c.result} -> 'counts'`,
  };
}

const summaries = (db: Executor) => db.select(summaryColumns()).from(schema.storageChecks);
type SummaryRow = Awaited<ReturnType<typeof summaries>>[number];

function summaryOf(row: SummaryRow, now = Date.now()): StorageCheckSummary {
  const active = isActive(row.status);
  const stale = active && now - row.updatedAt.getTime() > CHECK_STALE_MS;
  return {
    id: row.id,
    status: stale ? 'failed' : (row.status as StorageCheckStatus),
    source: row.source as StorageCheckSummary['source'],
    urls: row.urls,
    phase: active && !stale ? (row.phase as StorageCheckPhase | null) : null,
    total: row.total,
    checked: row.checked,
    error: stale ? 'interrupted' : row.error,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    origin: row.origin,
    pages: row.pages,
    pagesFailed: row.pagesFailed,
    counts: row.counts,
  };
}

/** The kept checks, newest first. */
export async function storageCheckHistory(db: Executor): Promise<StorageCheckSummary[]> {
  const c = schema.storageChecks;
  const rows = await summaries(db).orderBy(desc(c.createdAt)).limit(KEEP);
  return rows.map((row) => summaryOf(row));
}

/** The latest check that finished (done or failed), without its addresses. */
export async function latestFinishedCheck(db: Executor): Promise<StorageCheckSummary | null> {
  const c = schema.storageChecks;
  const [row] = await summaries(db)
    .where(isNotNull(c.finishedAt))
    .orderBy(desc(c.finishedAt))
    .limit(1);
  return row ? summaryOf(row) : null;
}

/** Whether a check is queued or running and still makes progress. */
export async function checkRunning(db: Executor): Promise<boolean> {
  const c = schema.storageChecks;
  const [row] = await db
    .select({ id: c.id })
    .from(c)
    .where(and(inArray(c.status, ['queued', 'running']), fresh()))
    .limit(1);
  return Boolean(row);
}

/** One check with its whole report; `latest` is the newest, whatever its state. */
export async function storageCheck(db: Executor, id: string): Promise<StorageCheckView | null> {
  if (id !== 'latest' && !isUuid(id)) return null;
  const c = schema.storageChecks;
  const [row] =
    id === 'latest'
      ? await db.select().from(c).orderBy(desc(c.createdAt)).limit(1)
      : await db.select().from(c).where(eq(c.id, id)).limit(1);
  return row ? viewOf(row) : null;
}

/** The newest check that finished, with its whole report. */
export async function latestFinishedReport(db: Executor): Promise<StorageCheckView | null> {
  const c = schema.storageChecks;
  const [row] = await db
    .select()
    .from(c)
    .where(isNotNull(c.finishedAt))
    .orderBy(desc(c.finishedAt))
    .limit(1);
  return row ? viewOf(row) : null;
}

const fresh = () =>
  gt(schema.storageChecks.updatedAt, sql`now() - make_interval(secs => ${CHECK_STALE_MS / 1000})`);

// ---------------------------------------------------------------------------------------------
// Starting a check

/**
 * The pages an admin or a token named, one per line: absolute http(s) addresses or paths from the
 * frontend's base URL, on the same origin as that base URL, without fragments, each once. Throws
 * `check_urls` naming the lines that are not addresses or are elsewhere, or when there are more
 * than CHECK_MAX_URLS. Empty lines are ignored; none at all means the default pages (null).
 */
export function parseCheckUrls(lines: readonly string[], frontendBaseUrl: string): string[] | null {
  const values = lines.map((line) => line.trim()).filter(Boolean);
  if (values.length === 0) return null;
  if (values.length > CHECK_MAX_URLS) {
    throw new MediaError('check_urls', { tooMany: CHECK_MAX_URLS });
  }
  const origin = new URL(frontendBaseUrl).origin;
  const invalid: string[] = [];
  const foreign: string[] = [];
  const urls = new Set<string>();
  for (const value of values) {
    const url = pageUrl(value, frontendBaseUrl);
    if (!url) invalid.push(value.slice(0, 200));
    else if (url.origin !== origin) foreign.push(value.slice(0, 200));
    else urls.add(url.href);
  }
  if (invalid.length > 0 || foreign.length > 0) {
    throw new MediaError('check_urls', {
      ...(invalid.length > 0 ? { invalid } : {}),
      ...(foreign.length > 0 ? { foreign } : {}),
    });
  }
  return [...urls];
}

function pageUrl(value: string, frontendBaseUrl: string): URL | null {
  if (value.length > MAX_URL_LENGTH) return null;
  try {
    const url =
      value.startsWith('/') && !value.startsWith('//')
        ? new URL(absoluteUrl(frontendBaseUrl, value))
        : new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

/** Who starts a check: an admin on the storage page, or a Management Token. */
export type CheckRequester =
  { source: 'admin'; actor: Actor } | { source: 'api'; tokenId: string; ip: string | null };

/**
 * Starts an origin check of the frontend: refused with `check_running` while another one is
 * queued or running; ones left behind without progress are recorded as interrupted. `urls` are the
 * parsed pages (parseCheckUrls), null for the default ones; `localBaseUrl` is the CMS's `/uploads`
 * address as the request that starts it sees it. Returns the new check.
 */
export async function requestStorageCheck(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  input: { requester: CheckRequester; urls: string[] | null; localBaseUrl: string },
): Promise<StorageCheckView> {
  const c = schema.storageChecks;
  const { requester } = input;
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${CHECK_LOCK}))`);
    const active = inArray(c.status, ['queued', 'running']);
    const [running] = await tx.select({ id: c.id }).from(c).where(and(active, fresh())).limit(1);
    if (running) throw new MediaError('check_running', { id: running.id });
    await tx
      .update(c)
      .set({
        status: 'failed',
        error: 'interrupted',
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(active);
    const [created] = await tx
      .insert(c)
      .values({
        source: requester.source,
        requestedBy: requester.source === 'admin' ? requester.actor.id : null,
        tokenId: requester.source === 'api' ? requester.tokenId : null,
        urls: input.urls,
        localBaseUrl: input.localBaseUrl,
      })
      .returning();
    await tx.execute(sql`
      delete from storage_checks
       where id not in (select id from storage_checks order by created_at desc limit ${KEEP})`);
    await audit(tx, {
      action: 'media.origin_check',
      actorId: requester.source === 'admin' ? requester.actor.id : null,
      targetType: 'storage_check',
      targetId: created!.id,
      details: {
        source: requester.source,
        ...(requester.source === 'api' ? { tokenId: requester.tokenId } : {}),
        urls: input.urls?.length ?? 0,
      },
      ip: requester.source === 'admin' ? requester.actor.ip : requester.ip,
    });
    return created!;
  });
  // After the commit, so the job finds its row. Should this fail, the row is interrupted after
  // CHECK_STALE_MS and a new check can start.
  await jobs.send('origin-check', { checkId: row.id });
  return viewOf(row);
}

/**
 * Starts a check from the storage page or the Management API: `lines` are the pages asked for
 * (none for the default ones), `cmsOrigin` the CMS's public origin as the request sees it, from
 * which the local media addresses are recognised.
 */
export async function startStorageCheck(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  input: { requester: CheckRequester; lines: readonly string[]; cmsOrigin: string },
): Promise<StorageCheckView> {
  const config = await exportInstanceConfig(db);
  return requestStorageCheck(db, jobs, {
    requester: input.requester,
    urls: parseCheckUrls(input.lines, config.frontend.baseUrl),
    localBaseUrl: new URL(UPLOADS_PATH, input.cmsOrigin).href,
  });
}

/** What the storage page shows of a finished check: the counts and the first problem addresses. */
export interface StorageCheckDigest {
  id: string;
  status: StorageCheckStatus;
  error: string | null;
  finishedAt: Date | null;
  basis: StorageCheckResult['basis'] | null;
  counts: StorageCheckCounts | null;
  pages: number;
  /** The pages that could not be read. */
  failedPages: Pick<StorageCheckPage, 'url' | 'error'>[];
  /** The first addresses with problems. */
  problems: StorageCheckAddress[];
  /** All addresses with problems. */
  problemCount: number;
}

export function digestOf(view: StorageCheckView, listed = 50): StorageCheckDigest {
  const result = view.result;
  const problems = result?.addresses.filter((a) => a.problems.length > 0) ?? [];
  return {
    id: view.id,
    status: view.status,
    error: view.error,
    finishedAt: view.finishedAt,
    basis: result?.basis ?? null,
    counts: result?.counts ?? null,
    pages: result?.pages.length ?? 0,
    failedPages: (result?.pages ?? [])
      .filter((page) => page.error !== null)
      .map(({ url, error }) => ({ url, error })),
    problems: problems.slice(0, listed),
    problemCount: problems.length,
  };
}

// ---------------------------------------------------------------------------------------------
// The pages

/**
 * The default pages: the published home page of every content language (configuration order),
 * then the 5 most recently published or updated pages and posts in any language; at most 10. The
 * frontend's base URL itself when nothing is published.
 */
export async function defaultCheckPages(db: Executor): Promise<string[]> {
  const config = await exportInstanceConfig(db);
  const { templates, languages } = routingSetup(config);
  const base = config.frontend.baseUrl;
  const pt = schema.pagesTranslations;
  const qt = schema.postsTranslations;
  const postAt = sql`greatest(${qt.publishedAt}, ${qt.modifiedAt})`;
  /** Seconds since 1970; 0 without a date. */
  const epoch = (at: SQL) => sql<number>`coalesce(extract(epoch from ${at}), 0)::float8`;
  const [homes, pages, posts] = await allQueries(db, [
    () => publishedAddresses(db, templates, ['home']),
    () =>
      db
        .select({
          id: pt.entityId,
          locale: pt.locale,
          slug: pt.slug,
          at: epoch(sql`${pt.publishedAt}`),
        })
        .from(pt)
        .innerJoin(schema.pages, eq(schema.pages.id, pt.entityId))
        .where(
          and(
            eq(pt.status, 'published'),
            eq(schema.pages.isHome, false),
            inArray(pt.locale, languages),
          ),
        )
        .orderBy(sql`${pt.publishedAt} desc nulls last`)
        .limit(RECENT_CONTENT),
    () =>
      db
        .select({ id: qt.entityId, locale: qt.locale, slug: qt.slug, at: epoch(postAt) })
        .from(qt)
        .where(and(eq(qt.status, 'published'), inArray(qt.locale, languages)))
        .orderBy(sql`${postAt} desc nulls last`)
        .limit(RECENT_CONTENT),
  ]);
  const urls = new Set<string>();
  for (const locale of languages) {
    const home = homes.find((h) => h.locale === locale);
    if (home) urls.add(absoluteUrl(base, home.path));
  }
  const recent = [
    ...pages.map((p) => ({ ...p, type: 'page' as const, route: 'page' as const })),
    ...posts.map((p) => ({ ...p, type: 'post' as const, route: 'post' as const })),
  ]
    .sort((a, b) => Number(b.at) - Number(a.at))
    .slice(0, RECENT_CONTENT);
  for (const entry of recent) {
    if (urls.size >= DEFAULT_PAGES) break;
    urls.add(absoluteUrl(base, entryPath(templates, entry)));
  }
  if (urls.size === 0) urls.add(new URL(base).href);
  return [...urls].slice(0, DEFAULT_PAGES);
}

interface PageOutcome {
  page: StorageCheckPage;
  /** The page's text; null when it could not be read. */
  html: string | null;
}

interface Probe {
  allowPrivate: boolean;
  timeoutMs: number;
  resolve?: Resolver;
}

/** Reads one page, following redirects on the frontend's own origin; never throws. */
async function readPage(url: string, frontendOrigin: string, probe: Probe): Promise<PageOutcome> {
  const page: StorageCheckPage = {
    url,
    finalUrl: null,
    status: null,
    error: null,
    truncated: false,
    addresses: 0,
  };
  const failed = (error: string): PageOutcome => ({ page: { ...page, error }, html: null });
  let current = url;
  for (let redirects = 0; ; redirects++) {
    const answer = await fetchChecked(current, {
      method: 'GET',
      allowPrivate: probe.allowPrivate,
      timeoutMs: probe.timeoutMs,
      maxBytes: PAGE_MAX_BYTES,
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' },
      resolve: probe.resolve,
    });
    page.finalUrl = current;
    if (!answer.ok) return failed(answer.error);
    const { status, headers, body, truncated } = answer.response;
    page.status = status;
    if (REDIRECTS.has(status)) {
      const location = headerValue(headers, 'location');
      let next: URL;
      try {
        if (!location) throw new Error('no location');
        next = new URL(location, current);
      } catch {
        return failed(`http_${status}`);
      }
      if (next.origin !== frontendOrigin) return failed('redirect_foreign');
      if (redirects >= MAX_REDIRECTS) return failed('too_many_redirects');
      next.hash = '';
      current = next.href;
      continue;
    }
    if (status !== 200) return failed(`http_${status}`);
    const contentType = headerValue(headers, 'content-type');
    if (!isHtml(contentType)) return failed('not_html');
    page.truncated = truncated;
    return { page, html: decodeBody(body, contentType) };
  }
}

// ---------------------------------------------------------------------------------------------
// The addresses

/** `base` with exactly one trailing slash, normalised like the addresses it is compared with. */
function prefixOf(base: string): string | null {
  try {
    const url = new URL(base.endsWith('/') ? base : `${base}/`);
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

interface Prefixes {
  local: string | null;
  r2: string | null;
}

/** Where an address points, and the object key of a CMS or R2 address. */
function classify(
  url: string,
  prefixes: Prefixes,
): { source: StorageCheckAddress['source']; key: string | null } {
  for (const source of ['local', 'r2'] as const) {
    const prefix = prefixes[source];
    if (!prefix || !url.startsWith(prefix)) continue;
    const rest = url.slice(prefix.length);
    const end = rest.indexOf('?');
    const raw = end < 0 ? rest : rest.slice(0, end);
    let key: string;
    try {
      key = decodeURIComponent(raw);
    } catch {
      key = raw;
    }
    return { source, key: key || null };
  }
  return { source: 'other', key: null };
}

interface LibraryFile {
  mediaId: string;
  contentType: string;
}

/** The library's local objects for `keys`, and which of them R2 has a synced copy of. */
async function libraryFiles(
  db: Executor,
  keys: readonly string[],
): Promise<{ local: Map<string, LibraryFile>; onR2: Set<string> }> {
  const local = new Map<string, LibraryFile>();
  const onR2 = new Set<string>();
  const o = schema.mediaObjects;
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const chunk = keys.slice(i, i + KEY_CHUNK);
    const rows = await db
      .select({
        key: o.key,
        driver: o.driver,
        status: o.status,
        mediaId: o.mediaId,
        contentType: o.contentType,
      })
      .from(o)
      .where(and(inArray(o.key, chunk), inArray(o.driver, [LOCAL_DRIVER, MIRROR_DRIVER])));
    for (const row of rows) {
      if (row.driver === LOCAL_DRIVER && row.status === 'synced') {
        local.set(row.key, { mediaId: row.mediaId, contentType: row.contentType });
      } else if (row.driver === MIRROR_DRIVER && row.status === 'synced') {
        onR2.add(row.key);
      }
    }
  }
  return { local, onR2 };
}

/** The end the APIs give for a file now (library.ts `fileUrl`). */
function expectedEnd(
  origin: StorageCheckEnd,
  file: LibraryFile,
  onR2: ReadonlySet<string>,
  key: string,
): StorageCheckEnd {
  return origin === 'r2' && file.contentType !== SVG && onR2.has(key) ? 'r2' : 'local';
}

function recordedHeaders(response: { headers: Parameters<typeof headerValue>[0] }) {
  const headers: Record<string, string> = {};
  for (const name of RECORDED_HEADERS) {
    const value = headerValue(response.headers, name);
    if (value !== null) headers[name] = value.slice(0, HEADER_MAX);
  }
  return headers;
}

/** Sends `HEAD`, or a one-byte `GET` when the server refuses `HEAD`. */
async function probeAddress(
  url: string,
  probe: Probe,
): Promise<{ method: 'HEAD' | 'GET'; answer: OutboundResult }> {
  const options = {
    allowPrivate: probe.allowPrivate,
    timeoutMs: probe.timeoutMs,
    maxBytes: 1024,
    resolve: probe.resolve,
  };
  const head = await fetchChecked(url, { ...options, method: 'HEAD' });
  if (head.ok && (head.response.status === 405 || head.response.status === 501)) {
    const get = await fetchChecked(url, {
      ...options,
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
    });
    return { method: 'GET', answer: get };
  }
  return { method: 'HEAD', answer: head };
}

function emptyCounts(): StorageCheckCounts {
  return {
    addresses: 0,
    local: 0,
    proxied: 0,
    r2: 0,
    other: 0,
    mismatch: 0,
    unreachable: 0,
    stale: 0,
    skipped: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// The job

export interface OriginCheckContext {
  db: Database;
  /** Name resolution of the outbound requests; tests answer with fixed addresses. */
  resolve?: Resolver;
  /** How long a run checks addresses (default 10 minutes); tests shorten it. */
  runLimitMs?: number;
  /** Time per page and per address (default 10 seconds); tests shorten it. */
  timeoutMs?: number;
}

/** The part of a pg-boss job the handler reads. */
export interface OriginCheckJob {
  data: { checkId: string };
  signal?: AbortSignal;
}

export type OriginCheckOutcome = 'done' | 'failed' | 'superseded' | 'skipped';

/** Ends a run early; `code` goes into its `error`. */
class Stop extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Another check took over (this one was recorded as interrupted): stop quietly. */
class Superseded extends Error {}

/** What a run judges by, read once when it starts. */
async function checkBasis(db: Executor, localBaseUrl: string) {
  const [distribution, r2BaseUrl, webhook, config] = await allQueries(db, [
    () => mediaDistribution(db),
    () => r2PublicBaseUrl(db),
    () => webhookState(db),
    () => exportInstanceConfig(db),
  ]);
  return {
    basis: {
      origin: distribution.origin,
      localBaseUrl,
      r2BaseUrl,
      allowPrivate: webhook.allowPrivate,
    } satisfies StorageCheckResult['basis'],
    frontendOrigin: new URL(config.frontend.baseUrl).origin,
  };
}

/** Handler of the `origin-check` queue. */
export async function runOriginCheck(
  ctx: OriginCheckContext,
  job: OriginCheckJob,
): Promise<OriginCheckOutcome> {
  const { db } = ctx;
  const c = schema.storageChecks;
  const checkId = job.data.checkId;
  const [run] = await db
    .update(c)
    .set({ status: 'running', phase: 'pages', startedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(c.id, checkId), eq(c.status, 'queued')))
    .returning();
  if (!run) return 'skipped';
  const deadline = Date.now() + (ctx.runLimitMs ?? RUN_LIMIT_MS);

  let lastBeat = Date.now();
  /** Writes progress; throws Superseded when another check took over. */
  const beat = async (values: Partial<typeof c.$inferInsert> = {}) => {
    const done = await db
      .update(c)
      .set({ ...values, updatedAt: sql`now()` })
      .where(and(eq(c.id, checkId), eq(c.status, 'running')))
      .returning({ id: c.id });
    if (done.length === 0) throw new Superseded();
    lastBeat = Date.now();
  };
  const checkpoint = async (values: Partial<typeof c.$inferInsert> = {}) => {
    if (job.signal?.aborted) throw new Stop('timeout');
    if (Date.now() - lastBeat >= HEARTBEAT_MS) await beat(values);
  };

  /** What there is so far; kept with a failed run. */
  let partial: StorageCheckResult | null = null;
  try {
    const { basis, frontendOrigin } = await checkBasis(db, run.localBaseUrl);
    const probe: Probe = {
      allowPrivate: basis.allowPrivate,
      timeoutMs: ctx.timeoutMs ?? TIMEOUT_MS,
      resolve: ctx.resolve,
    };
    const prefixes: Prefixes = {
      local: prefixOf(basis.localBaseUrl),
      r2: basis.r2BaseUrl ? prefixOf(basis.r2BaseUrl) : null,
    };
    const known = [prefixes.local, prefixes.r2].filter((p): p is string => p !== null);

    // 1. The pages and the addresses on them, in the order they were found.
    const urls = run.urls ?? (await defaultCheckPages(db));
    const pages: StorageCheckPage[] = [];
    const found: string[][] = [];
    await eachLimited(
      urls.map((url, index) => ({ url, index })),
      PAGE_CONCURRENCY,
      async ({ url, index }) => {
        const outcome = await readPage(url, frontendOrigin, probe);
        let addresses: string[] = [];
        if (outcome.html !== null) {
          addresses = mediaAddresses(outcome.html, outcome.page.finalUrl ?? url, known);
        }
        pages[index] = { ...outcome.page, addresses: addresses.length };
        found[index] = addresses;
        await checkpoint();
      },
    );
    const where = new Map<string, number[]>();
    for (const [index, addresses] of found.entries()) {
      for (const url of addresses) {
        const at = where.get(url);
        if (at) at.push(index);
        else where.set(url, [index]);
      }
    }
    const counts = emptyCounts();
    counts.addresses = where.size;
    partial = { basis, pages, addresses: [], counts };
    if (pages.every((page) => page.error !== null)) throw new Stop('no_pages');

    // 2. Every address: where it points and where the APIs point its file now.
    const addresses: StorageCheckAddress[] = [];
    for (const [url, onPages] of where) {
      const { source, key } = classify(url, prefixes);
      counts[source]++;
      if (addresses.length >= CHECK_MAX_ADDRESSES) {
        counts.skipped++;
        continue;
      }
      addresses.push({
        url,
        source,
        proxied: false,
        key,
        mediaId: null,
        expected: null,
        problems: [],
        method: null,
        status: null,
        error: null,
        headers: {},
        pages: onPages,
      });
    }
    const keys = [...new Set(addresses.flatMap((a) => (a.key ? [a.key] : [])))];
    const library = await libraryFiles(db, keys);
    for (const address of addresses) {
      if (address.source === 'other' || !address.key) continue;
      const file = library.local.get(address.key);
      if (!file) {
        address.problems.push('stale');
        continue;
      }
      address.mediaId = file.mediaId;
      address.expected = expectedEnd(basis.origin, file, library.onR2, address.key);
      if (address.expected !== address.source) address.problems.push('mismatch');
    }
    partial = { basis, pages, addresses, counts };
    await beat({ phase: 'addresses', total: addresses.length, checked: 0 });

    // 3. `HEAD` each of them while there is time.
    let checked = 0;
    await eachLimited(addresses, HEAD_CONCURRENCY, async (address) => {
      if (Date.now() >= deadline) {
        address.error = 'skipped';
        counts.skipped++;
        return;
      }
      const { method, answer } = await probeAddress(address.url, probe);
      address.method = method;
      if (answer.ok) {
        const { status } = answer.response;
        address.status = status;
        address.headers = recordedHeaders(answer.response);
        if (status < 200 || status > 299) address.problems.push('unreachable');
        const servedBy = address.headers['x-bluepax-origin']?.trim().toLowerCase();
        if (address.source === 'other' && servedBy === 'local') address.proxied = true;
      } else {
        address.error = answer.error;
        address.problems.push('unreachable');
      }
      checked++;
      await checkpoint({ checked });
    });
    for (const address of addresses) {
      if (address.proxied) counts.proxied++;
      if (address.problems.includes('mismatch')) counts.mismatch++;
      if (address.problems.includes('unreachable')) counts.unreachable++;
      if (address.problems.includes('stale')) counts.stale++;
    }

    const result: StorageCheckResult = { basis, pages, addresses, counts };
    const finished = await db
      .update(c)
      .set({
        status: 'done',
        phase: null,
        checked,
        result,
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(c.id, checkId), eq(c.status, 'running')))
      .returning({ id: c.id });
    if (finished.length === 0) throw new Superseded();
    log('info', 'origin check completed', {
      checkId,
      pages: pages.length,
      addresses: counts.addresses,
      mismatch: counts.mismatch,
      unreachable: counts.unreachable,
      stale: counts.stale,
      skipped: counts.skipped,
    });
    return 'done';
  } catch (error) {
    if (error instanceof Superseded) {
      log('info', 'origin check superseded', { checkId });
      return 'superseded';
    }
    const code = error instanceof Stop ? error.code : 'error';
    await db
      .update(c)
      .set({
        status: 'failed',
        phase: null,
        error: code,
        result: partial,
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(c.id, checkId), eq(c.status, 'running')));
    log('warn', 'origin check failed', {
      checkId,
      reason: code,
      ...(code === 'error'
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
    });
    return 'failed';
  }
}
