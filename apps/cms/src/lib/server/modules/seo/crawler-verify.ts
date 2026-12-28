// Whether a visit comes from the crawler its User-Agent names (docs/spec/README.md chapter 14,
// "AI 爬虫统计"; docs/adr/0057). Judged when the frontend's event is taken in, by the address
// the frontend reported: it lies in the ranges the operator publishes, or it resolves to a host
// under the operator's suffix that resolves back to it. Everything else is unverified — a
// crawler whose operator publishes neither, an event without a usable address, a DNS answer
// that does not arrive in time — so a forged User-Agent never counts as verified. The CMS
// cannot check the address itself: "verified" means the address the frontend reported belongs
// to the operator.
import { resolve4, resolve6, reverse } from 'node:dns/promises';
import { addressInRanges, normalizeAddress } from '@bluepax/cms-client';
import type { CountedCrawler } from './crawlers.ts';

/** Why a visit is verified (the first two) or not; shown as `insights_visit_reason_<code>`. */
export const VERIFY_REASONS = [
  /** The address lies in the operator's published ranges. */
  'ip_range',
  /** The address resolves to the operator's host name and back. */
  'reverse_dns',
  /** The address lies outside the published ranges. */
  'not_in_ranges',
  /** Verified by ranges, but none are known (an admin's crawler before the first read). */
  'no_ranges',
  /** No host name under the operator's suffix, or it does not resolve back to the address. */
  'dns_mismatch',
  /** The DNS did not answer within the time allowed. */
  'dns_timeout',
  /** The DNS answered with an error. */
  'dns_failed',
  /** The operator publishes no way to verify. */
  'no_method',
  /** The event carried no address, or something that is not one. */
  'no_address',
] as const;
export type VerifyReason = (typeof VERIFY_REASONS)[number];

export interface Verdict {
  verified: boolean;
  reason: VerifyReason;
}

/** The lookups a reverse DNS check needs; tests pass their own. */
export interface DnsLookups {
  /** Host names of an address (PTR). Rejects with `code` ENOTFOUND / ENODATA when it has none. */
  reverse(address: string): Promise<string[]>;
  /** Addresses of a host name, of the family asked for. */
  forward(host: string, family: 4 | 6): Promise<string[]>;
}

export const systemDns: DnsLookups = {
  reverse,
  forward: (host, family) => (family === 4 ? resolve4(host) : resolve6(host)),
};

/** A reverse DNS check ends after this long, whatever the resolver does (chapter 14). */
export const DNS_TIMEOUT_MS = 2000;
/** Results are kept: an address's host name hardly changes, and a batch repeats addresses. */
const KEEP_VERIFIED_MS = 6 * 60 * 60 * 1000;
const KEEP_MISMATCH_MS = 60 * 60 * 1000;
/** A failure is tried again soon. */
const KEEP_FAILURE_MS = 60 * 1000;
const MAX_KEPT = 10_000;
/** Host names of one address that are looked up forward. */
const MAX_HOSTS = 3;

const noName = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOTFOUND' || code === 'ENODATA';
};

export interface VerifierOptions {
  dns?: DnsLookups;
  timeoutMs?: number;
  now?: () => number;
}

/** Verifies visits and remembers what the DNS said. One per process (`crawlerVerifier`). */
export class CrawlerVerifier {
  readonly #dns: DnsLookups;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #kept = new Map<string, { reason: VerifyReason; until: number }>();
  readonly #running = new Map<string, Promise<VerifyReason>>();

  constructor(options: VerifierOptions = {}) {
    this.#dns = options.dns ?? systemDns;
    this.#timeoutMs = options.timeoutMs ?? DNS_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  /** `address` is what the event carried; anything that is not one IP address is "none". */
  async verify(
    crawler: Pick<CountedCrawler, 'verifyMethod' | 'ranges' | 'domains'>,
    address: string | null | undefined,
  ): Promise<Verdict> {
    const reason = await this.#reason(crawler, normalizeAddress(address));
    return { verified: reason === 'ip_range' || reason === 'reverse_dns', reason };
  }

  async #reason(
    crawler: Pick<CountedCrawler, 'verifyMethod' | 'ranges' | 'domains'>,
    address: string | null,
  ): Promise<VerifyReason> {
    if (crawler.verifyMethod === 'none') return 'no_method';
    if (address === null) return 'no_address';
    if (crawler.verifyMethod === 'ip-ranges') {
      if (crawler.ranges === null) return 'no_ranges';
      return addressInRanges(address, crawler.ranges) ? 'ip_range' : 'not_in_ranges';
    }
    if (crawler.domains.length === 0) return 'dns_mismatch';
    const key = `${address} ${crawler.domains.join(' ')}`;
    const now = this.#now();
    const kept = this.#kept.get(key);
    if (kept && kept.until > now) return kept.reason;
    let running = this.#running.get(key);
    if (!running) {
      running = this.#lookup(address, crawler.domains).finally(() => this.#running.delete(key));
      this.#running.set(key, running);
    }
    const reason = await running;
    const keep =
      reason === 'reverse_dns'
        ? KEEP_VERIFIED_MS
        : reason === 'dns_mismatch'
          ? KEEP_MISMATCH_MS
          : KEEP_FAILURE_MS;
    if (this.#kept.size >= MAX_KEPT) {
      // The oldest entries go first (a Map keeps the order of insertion).
      for (const old of [...this.#kept.keys()].slice(0, MAX_KEPT / 10)) this.#kept.delete(old);
    }
    this.#kept.delete(key);
    this.#kept.set(key, { reason, until: now + keep });
    return reason;
  }

  #lookup(address: string, domains: readonly string[]): Promise<VerifyReason> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<VerifyReason>((resolve) => {
      timer = setTimeout(() => resolve('dns_timeout'), this.#timeoutMs);
      timer.unref();
    });
    const check = async (): Promise<VerifyReason> => {
      let names: string[];
      try {
        names = await this.#dns.reverse(address);
      } catch (error) {
        return noName(error) ? 'dns_mismatch' : 'dns_failed';
      }
      const hosts = names
        .map((name) => name.toLowerCase().replace(/\.$/, ''))
        .filter((name) => domains.some((domain) => name.endsWith(domain)))
        .slice(0, MAX_HOSTS);
      let failed = false;
      for (const host of hosts) {
        try {
          const found = await this.#dns.forward(host, address.includes(':') ? 6 : 4);
          if (found.some((entry) => normalizeAddress(entry) === address)) return 'reverse_dns';
        } catch (error) {
          if (!noName(error)) failed = true;
        }
      }
      return failed ? 'dns_failed' : 'dns_mismatch';
    };
    return Promise.race([check(), late]).finally(() => clearTimeout(timer));
  }
}

let shared = new CrawlerVerifier();

/** The verifier of this process. */
export function crawlerVerifier(): CrawlerVerifier {
  return shared;
}

/** Replaces the process's verifier; tests and the end-to-end server pass their own lookups. */
export function useCrawlerVerifier(verifier: CrawlerVerifier): void {
  shared = verifier;
}
