// Reading the address ranges a crawler's operator publishes (docs/spec/README.md chapter 14,
// "AI 爬虫统计"; docs/adr/0057). The operators agree on JSON but not on its shape — most use
// `{ prefixes: [{ ipv4Prefix }, { ipv6Prefix }] }`, Amazon lists single addresses without a
// mask — so the reader takes every string in the document that is a CIDR range or one IP
// address and ignores the rest (dates, notes). What comes out is only used when it can pass
// for a crawler's ranges: a damaged or hostile file must never verify the whole Internet.
import { normalizeAddress, parseRanges } from '@bluepax/cms-client';

/** Most ranges one crawler may have (the largest official file had about 1100 in 2026). */
export const MAX_CRAWLER_RANGES = 5000;
/** Largest file read. */
export const MAX_RANGES_BYTES = 2 * 1024 * 1024;

/** `198.51.100.7` → `198.51.100.7/32`; a range stays; anything else is null. */
function rangeOf(text: string): string | null {
  const value = text.trim();
  if (value.length > 64) return null;
  if (value.includes('/')) {
    try {
      parseRanges([value]);
    } catch {
      return null;
    }
    const [address, prefix] = value.split('/') as [string, string];
    const length = Number(prefix);
    const v6 = address.includes(':');
    // Nothing wider than a /8 or a /16 of IPv6: no crawler owns that much.
    if (length < (v6 ? 16 : 8)) return null;
    return `${address.toLowerCase()}/${length}`;
  }
  const address = normalizeAddress(value);
  if (address === null) return null;
  return `${address}/${address.includes(':') ? 128 : 32}`;
}

/**
 * The ranges of a parsed document, or null when it holds none, too many, or anything that
 * looks like a range but is too wide to be one.
 */
export function rangesOfDocument(document: unknown): string[] | null {
  const found = new Set<string>();
  let refused = false;
  let visited = 0;
  const visit = (value: unknown, depth: number): void => {
    if (refused || depth > 8 || ++visited > 200_000) return;
    if (typeof value === 'string') {
      // Only strings that try to be an address or a range are judged.
      if (!/^[0-9a-f:.]+(\/\d{1,3})?$/i.test(value.trim()) || !/[.:]/.test(value)) return;
      const range = rangeOf(value);
      if (range === null) {
        // `10.0.0.0/4` or `::/0`: refuse the file, do not skip the line.
        if (value.includes('/')) refused = true;
        return;
      }
      found.add(range);
      if (found.size > MAX_CRAWLER_RANGES) refused = true;
    } else if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
    } else if (value !== null && typeof value === 'object') {
      for (const entry of Object.values(value)) visit(entry, depth + 1);
    }
  };
  visit(document, 0);
  if (refused || found.size === 0) return null;
  return [...found];
}

/** Whether a stored list can be used as it is (the same judgement, for values read back). */
export function isCrawlerRangeList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CRAWLER_RANGES) {
    return false;
  }
  return value.every((entry) => typeof entry === 'string' && rangeOf(entry) === entry);
}
