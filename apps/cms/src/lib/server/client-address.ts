// The visitor's address of a request and Cloudflare's address ranges (docs/spec/README.md
// chapter 21, "网关要求"; docs/adr/0052). The rule itself is `resolveClientAddress` of
// @bluepax/cms-client, shared with every frontend. Here: the ranges this process judges by —
// those shipped with the version until the stored ones are read —, the worker's daily read of
// Cloudflare's official list, and what `GET /network` and the system status say about them.
import {
  builtInCloudflareRanges,
  CLOUDFLARE_RANGES,
  isPlausibleRangeList,
  isPrivateAddress,
  parseRanges,
  resolveClientAddress,
  type AddressRanges,
  type ClientAddress,
  type HeaderSource,
} from '@bluepax/cms-client';
import type { ClientAddressCheck } from '@bluepax/cms-client/manage';
import type { Network } from '@bluepax/cms-client';
import { schema, type Database } from '@bluepax/db';
import { eq, sql } from 'drizzle-orm';
import { log } from './log.ts';

/** Cloudflare's list of its addresses, the China Network's (JD Cloud) included; needs no token. */
export const CLOUDFLARE_IPS_URL = 'https://api.cloudflare.com/client/v4/ips?networks=jdcloud';

/** The worker reads the official list once a day… */
export const RANGES_REFRESH_MS = 24 * 60 * 60 * 1000;
/** …looks every hour whether that is due (another worker may have done it)… */
export const RANGES_CHECK_MS = 60 * 60 * 1000;
/** …and gives Cloudflare this long to answer. */
export const RANGES_TIMEOUT_MS = 10_000;
/** Every process re-reads the stored list this often. */
export const RANGES_RELOAD_MS = 10 * 60 * 1000;

export const RANGES_SETTINGS_KEY = 'network.cloudflare';

interface StoredRanges {
  ranges: string[];
  /** When they were read from Cloudflare. */
  fetchedAt: string;
  /** Cloudflare's digest of the list. */
  etag: string | null;
}

interface CurrentRanges {
  list: readonly string[];
  compiled: AddressRanges;
  source: 'official' | 'builtin';
  updatedAt: string | null;
}

const BUILT_IN: CurrentRanges = {
  list: CLOUDFLARE_RANGES,
  compiled: builtInCloudflareRanges(),
  source: 'builtin',
  updatedAt: null,
};

let current: CurrentRanges = BUILT_IN;

function isStored(value: unknown): value is StoredRanges {
  const stored = value as Partial<StoredRanges> | null;
  return (
    typeof stored === 'object' &&
    stored !== null &&
    isPlausibleRangeList(stored.ranges) &&
    typeof stored.fetchedAt === 'string' &&
    !Number.isNaN(Date.parse(stored.fetchedAt))
  );
}

async function stored(db: Database): Promise<StoredRanges | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, RANGES_SETTINGS_KEY));
  return isStored(row?.value) ? row.value : null;
}

/** The ranges this process judges by now. */
export function cloudflareRanges(): CurrentRanges {
  return current;
}

/** Back to the ranges shipped with the version; for tests. */
export function resetCloudflareRanges(): void {
  current = BUILT_IN;
}

/**
 * Takes over the stored ranges; without a usable row the shipped ones stay. Never throws: a
 * request is answered with the ranges the process already has.
 */
export async function loadCloudflareRanges(db: Database): Promise<void> {
  try {
    const value = await stored(db);
    if (!value) return;
    if (current.source === 'official' && current.updatedAt === value.fetchedAt) return;
    current = {
      list: value.ranges,
      compiled: parseRanges(value.ranges),
      source: 'official',
      updatedAt: value.fetchedAt,
    };
  } catch (error) {
    log('warn', 'could not read the stored Cloudflare address ranges', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The lists of Cloudflare's answer as one, or null when the answer is not what it should be. */
export function rangesOfAnswer(body: unknown): { ranges: string[]; etag: string | null } | null {
  const answer = body as {
    success?: unknown;
    result?: {
      etag?: unknown;
      ipv4_cidrs?: unknown;
      ipv6_cidrs?: unknown;
      jdcloud_cidrs?: unknown;
    };
  } | null;
  const result = answer?.result;
  if (answer?.success !== true || !result) return null;
  const { ipv4_cidrs: v4, ipv6_cidrs: v6, jdcloud_cidrs: jd = [] } = result;
  // Both families of the main network have to be there; the China Network's list may be empty.
  if (!isPlausibleRangeList(v4) || !isPlausibleRangeList(v6) || !Array.isArray(jd)) return null;
  const ranges = [...new Set([...v4, ...v6, ...(jd as unknown[])])];
  if (!isPlausibleRangeList(ranges)) return null;
  return { ranges, etag: typeof result.etag === 'string' ? result.etag : null };
}

export interface RefreshOptions {
  now?: Date;
  fetch?: typeof fetch;
  /** Where the list is read from; tests pass their own. */
  url?: string;
  /** Reads even when the stored list is younger than a day. */
  force?: boolean;
}

/**
 * The worker's read of Cloudflare's list. A failure — no route to Cloudflare, an answer that is
 * not a plausible list — changes nothing and is only logged: the stored ranges stay, or the
 * shipped ones when nothing was ever stored (docs/adr/0052). Never throws.
 */
export async function refreshCloudflareRanges(
  db: Database,
  options: RefreshOptions = {},
): Promise<'fresh' | 'updated' | 'failed'> {
  const now = options.now ?? new Date();
  try {
    const before = await stored(db);
    if (
      before &&
      !options.force &&
      now.getTime() - Date.parse(before.fetchedAt) < RANGES_REFRESH_MS
    ) {
      await loadCloudflareRanges(db);
      return 'fresh';
    }
    const response = await (options.fetch ?? fetch)(options.url ?? CLOUDFLARE_IPS_URL, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(RANGES_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const read = rangesOfAnswer(await response.json());
    if (!read) throw new Error('the answer is not a plausible list of address ranges');
    const value: StoredRanges = { ...read, fetchedAt: now.toISOString() };
    await db
      .insert(schema.settings)
      .values({ key: RANGES_SETTINGS_KEY, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
    await loadCloudflareRanges(db);
    log('info', 'Cloudflare address ranges updated', { ranges: read.ranges.length });
    return 'updated';
  } catch (error) {
    log('warn', 'could not update the Cloudflare address ranges; the earlier ones stay in use', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

/**
 * Keeps this process's ranges in line with the stored ones: reads them now and then every ten
 * minutes. The returned function stops it.
 */
export async function followCloudflareRanges(db: Database): Promise<() => void> {
  await loadCloudflareRanges(db);
  const timer = setInterval(() => void loadCloudflareRanges(db), RANGES_RELOAD_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** The visitor of a request, judged by the ranges this process has. */
export function visitorOf(address: string | null, headers: HeaderSource): ClientAddress {
  return resolveClientAddress({ address, headers, ranges: current.compiled });
}

/** `GET /network` of the Delivery API. */
export function networkBody(): Network {
  return {
    cloudflare: {
      ranges: [...current.list],
      source: current.source,
      updatedAt: current.updatedAt,
    },
  };
}

/**
 * The system status check: how the request that asks arrived and which ranges are in use. It
 * only informs — its state is always `ok` (docs/adr/0052).
 */
export function clientAddressCheck(visitor: ClientAddress | null): ClientAddressCheck {
  return {
    status: 'ok',
    reasons: visitor && isPrivateAddress(visitor.address) ? ['private_address'] : [],
    viaCloudflare: visitor?.viaCloudflare ?? null,
    address: visitor?.address ?? null,
    ranges: { source: current.source, updatedAt: current.updatedAt, count: current.list.length },
  };
}
