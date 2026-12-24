// Paths and targets of the redirect table (docs/spec/README.md chapter 16, docs/adr/0023).
// A source (`from`) is a frontend path in one normal form, so `/Old/`, `/old` and `/%6Fld` are
// the same entry: percent-decoded, lowercase, without trailing slashes, query or fragment. A
// target (`to`) is a frontend path in the same form, optionally with a query and fragment kept as
// written (non-ASCII characters percent-encoded), or an absolute http(s) URL of another site.

/** Longer paths are never addresses (the same limit as `resolvePath`). */
export const MAX_REDIRECT_PATH = 1000;
/** Absolute URLs of targets. */
export const MAX_REDIRECT_URL = 2000;

/**
 * A path that is counted (the 404 log, crawler visits, 301 hits) is part of an index, and an
 * index row holds about 2,700 bytes: a thousand Han characters are 3,000, and the insert that
 * fails takes the whole batch of events with it. Longer paths are not counted
 * (docs/adr/0062).
 */
export const MAX_COUNTED_PATH_BYTES = 2000;
/** The path if it is short enough to be counted, else null. */
export function countablePath(path: string | null): string | null {
  return path !== null && Buffer.byteLength(path, 'utf8') <= MAX_COUNTED_PATH_BYTES ? path : null;
}

// Whitespace and control characters are never part of a path that is looked up.
const FORBIDDEN = /[\s\p{Cc}]/u;

/** Decoded, lowercase and without trailing slashes; null if it is not a usable path. */
function normalPathPart(value: string, allowRoot: boolean): string | null {
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (FORBIDDEN.test(decoded) || decoded.includes('?') || decoded.includes('#')) return null;
  // A backslash turns into a slash in browsers: `/\evil.example` would leave the site.
  if (decoded.includes('\\') || decoded.startsWith('//')) return null;
  let end = decoded.length;
  while (end > 1 && decoded.charCodeAt(end - 1) === 0x2f) end--;
  const path = decoded.slice(0, end).toLowerCase();
  if (path === '/' && !allowRoot) return null;
  try {
    // Lone surrogates cannot be encoded into a Location again.
    encodeURI(path);
  } catch {
    return null;
  }
  return path.length <= MAX_REDIRECT_PATH ? path : null;
}

/** Non-ASCII characters of a query or fragment percent-encoded, so a header can carry it. */
function asciiOnly(value: string): string | null {
  try {
    return value.replace(/[^\x21-\x7e]/gu, (c) => encodeURIComponent(c));
  } catch {
    return null;
  }
}

/**
 * The normal form of a source path, or null: it must start with one `/`, decode, and contain no
 * whitespace, control characters, `?` or `#`. The root `/` is never a source: it always leads to
 * the primary language's home page.
 */
export function normalizeSource(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.includes('?') || trimmed.includes('#')) return null;
  return normalPathPart(trimmed, false);
}

/**
 * A requested path in the same normal form, the root included and a query or fragment cut off:
 * what the crawler statistics count by (docs/adr/0057). Null if it is not a usable path.
 */
export function normalizeRequestPath(value: string): string | null {
  const trimmed = value.trim();
  const cut = trimmed.search(/[?#]/);
  return countablePath(normalPathPart(cut === -1 ? trimmed : trimmed.slice(0, cut), true));
}

/** Whether a stored target is an absolute URL (another site) rather than a frontend path. */
export function isExternalTarget(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/**
 * The normal form of a target, or null: an absolute http(s) URL (kept as the URL parser writes
 * it), or a path whose path part is normalized like a source and whose query and fragment are
 * kept as written.
 */
export function normalizeTarget(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (isExternalTarget(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.href.length <= MAX_REDIRECT_URL ? url.href : null;
  }
  const cut = trimmed.search(/[?#]/);
  const pathPart = cut === -1 ? trimmed : trimmed.slice(0, cut);
  const written = cut === -1 ? '' : trimmed.slice(cut);
  if (FORBIDDEN.test(written)) return null;
  const rest = asciiOnly(written);
  const path = normalPathPart(pathPart, true);
  if (path === null || rest === null) return null;
  const target = path + rest;
  return target.length <= MAX_REDIRECT_URL ? target : null;
}

/**
 * The source a target leads on to, when another entry starts there: a frontend path without a
 * query or fragment. Targets with a query, a fragment or on another site never chain.
 */
export function chainKey(target: string): string | null {
  if (isExternalTarget(target) || /[?#]/.test(target) || target === '/') return null;
  return target;
}

/** `Location` of a target: a path is percent-encoded again, a URL is sent as it is. */
export function locationOf(target: string): string {
  if (isExternalTarget(target)) return target;
  const cut = target.search(/[?#]/);
  const path = cut === -1 ? target : target.slice(0, cut);
  const rest = cut === -1 ? '' : target.slice(cut);
  return encodeURI(path) + rest;
}
