// Shared by the Delivery and the Management client: where an API lives under the CMS's public
// URL, and whether the code runs in a browser (where no token may go). Not exported from the
// package's entries.

export function isBrowser(): boolean {
  return 'window' in globalThis && 'document' in globalThis;
}

/** `https://cms.example.com/` and `https://cms.example.com` give the same API root. */
export function apiRoot(baseUrl: string, prefix: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError(`baseUrl is not a URL: ${baseUrl}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('baseUrl must be an http(s) URL');
  }
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  return `${url.origin}${path}${prefix}`;
}
