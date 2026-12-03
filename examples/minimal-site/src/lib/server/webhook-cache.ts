// Which cached Delivery API responses each page of this frontend used, so that a webhook from the
// CMS (docs/adr/0022) can drop exactly those. The client revalidates its cache with ETags anyway;
// dropping matters while the CMS is unreachable, when `staleIfError` would otherwise keep serving
// content that was unpublished or deleted.

/** What a cache must offer: the client's memoryCache() does. */
export interface ClearableCache {
  delete(key: string): void;
  clear(): void;
}

export interface PathTracker {
  /** `fetch` for rendering `path`: records the Delivery API URLs it requests (the cache keys). */
  fetchFor(path: string, fetch: typeof globalThis.fetch): typeof globalThis.fetch;
  /** Drops the responses the given paths used, or everything; returns how many were dropped. */
  forget(change: { paths: readonly string[]; allPaths: boolean }): number;
  readonly paths: number;
}

const urlOf = (input: string | URL | Request) =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

export function pathTracker(
  cache: ClearableCache & { keys?(): string[] },
  options: { maxPaths?: number } = {},
): PathTracker {
  const max = options.maxPaths ?? 2000;
  // Path → request URLs, least recently rendered first.
  const byPath = new Map<string, Set<string>>();

  function record(path: string, url: string) {
    const keys = byPath.get(path) ?? new Set<string>();
    keys.add(url);
    byPath.delete(path);
    byPath.set(path, keys);
    while (byPath.size > max) {
      const oldest = byPath.keys().next();
      if (oldest.done) break;
      byPath.delete(oldest.value);
    }
  }

  return {
    fetchFor(path, fetch) {
      return (input, init) => {
        record(path, urlOf(input));
        return fetch(input, init);
      };
    },
    forget({ paths, allPaths }) {
      if (allPaths) {
        const count = cache.keys?.().length ?? byPath.size;
        cache.clear();
        byPath.clear();
        return count;
      }
      const dropped = new Set<string>();
      for (const path of paths) {
        for (const key of byPath.get(path) ?? []) dropped.add(key);
        byPath.delete(path);
      }
      for (const key of dropped) cache.delete(key);
      return dropped.size;
    },
    get paths() {
      return byPath.size;
    },
  };
}
