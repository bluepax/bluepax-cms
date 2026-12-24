// Stands in for Google in the end-to-end tests and in local walk-throughs (docs/adr/0058): the
// token endpoint and the parts of the Search Console API the CMS uses, under `/google`. The CMS
// is pointed at it with BLUEPAX_GOOGLE_ENDPOINT; no request leaves the machine.
//   node e2e/fake-google.ts [port] [site] [path…]   # on its own, for a dev server
// The paths are addresses Google has not indexed; FAKE_GOOGLE_ARTICLE names the page most
// searches lead to; SIGUSR2 takes the account off the property and puts it back.
import { createVerify, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

export interface FakeGoogleOptions {
  /** The frontend's base URL: its URL-prefix property is what the account can read. */
  site: string;
  /** Checks the signature of the assertion when given. */
  publicKey?: KeyObject;
  /** The path of the page most searches lead to; a post of the E2E instance by default. */
  article?: string;
}

export interface FakeGoogle {
  server: Server;
  /** Changed by the test while it runs. */
  state: {
    /** The account was taken off the property: 403 for everything about it. */
    denied: boolean;
    /** Addresses Google has not indexed, with the fields of their index status. */
    notIndexed: Map<string, Record<string, string>>;
    /** How often each kind of request was made. */
    requests: { token: number; sites: number; query: number; sitemaps: number; inspect: number };
  };
}

/** The date in Pacific time, `daysAgo` days back: Google's days are Pacific days. */
export function pacificDay(daysAgo = 0, now = new Date()): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(now);
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString().slice(0, 10);
}

interface Row {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}
const row = (keys: string[], clicks: number, impressions: number, position: number): Row => ({
  keys,
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

/** The same numbers for every day up to three days ago, like final data. */
function rows(site: string, articlePath: string, body: Record<string, unknown>): Row[] {
  const dimensions = (body.dimensions as string[]).join(',');
  const start = String(body.startDate);
  const end = String(body.endDate);
  const final = pacificDay(3);
  const filtered = body.dimensionFilterGroups !== undefined;
  const home = `${site}/en`;
  const article = `${site}${articlePath}`;
  if (dimensions === 'date') {
    const days: Row[] = [];
    const last = end > final ? final : end;
    for (let back = 0; back < 600; back += 1) {
      const day = pacificDay(3 + back);
      if (day > last) continue;
      if (day < start) break;
      days.unshift(row([day], 30, 900, 9));
    }
    return days;
  }
  if (dimensions === 'query,page') {
    return [
      row(['marmalade recipe', article], 14, 2400, 11.2),
      row(['marmalade recipe', home], 2, 300, 14),
      row(['example blog', home], 200, 1200, 1.4),
      row(['how to make quince jam', article], 30, 3000, 7.5),
    ];
  }
  if (start > final) return [];
  if (dimensions === 'country,device') {
    return [
      row(['usa', 'DESKTOP'], 12, 300, 8),
      row(['usa', 'MOBILE'], 8, 250, 10),
      row(['deu', 'DESKTOP'], 6, 200, 9),
      row(['chn', 'MOBILE'], 3, 100, 9),
      row(['zzz', 'TABLET'], 1, 50, 11),
    ];
  }
  if (dimensions === 'query') {
    return filtered
      ? [row(['marmalade recipe'], 1, 120, 10.5), row(['example blog'], 5, 30, 1.2)]
      : [
          row(['example blog'], 9, 60, 1.4),
          row(['marmalade recipe'], 1, 200, 11.2),
          row(['how to make quince jam'], 2, 180, 7.5),
          row(['jam jars wholesale'], 0, 150, 18),
          row(['preserving sugar'], 0, 3, 25),
        ];
  }
  if (dimensions === 'page') {
    return filtered
      ? [row([article], 4, 150, 9), row([home], 2, 60, 4)]
      : [
          row([article], 18, 500, 9.5),
          row([home], 10, 300, 5),
          row([`${site}/old-address`], 2, 100, 12),
        ];
  }
  return [];
}

export function createFakeGoogle(options: FakeGoogleOptions): FakeGoogle {
  const site = options.site.replace(/\/$/, '');
  const property = `${site}/`;
  const state: FakeGoogle['state'] = {
    denied: false,
    notIndexed: new Map(),
    requests: { token: 0, sites: 0, query: 0, sitemaps: 0, inspect: 0 },
  };
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += String(chunk)));
    request.on('end', () => {
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const path = decodeURIComponent(new URL(request.url ?? '/', 'http://google.test').pathname);
      if (!path.startsWith('/google/')) return send(404, {});
      if (path === '/google/token') {
        state.requests.token += 1;
        const form = new URLSearchParams(raw);
        const [header, claims, signature] = (form.get('assertion') ?? '').split('.');
        const valid =
          form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer' &&
          Boolean(header && claims && signature) &&
          (!options.publicKey ||
            createVerify('RSA-SHA256')
              .update(`${header}.${claims}`)
              .verify(options.publicKey, Buffer.from(signature ?? '', 'base64url')));
        if (!valid) return send(400, { error: 'invalid_grant' });
        return send(200, {
          access_token: 'fake-google-token',
          token_type: 'Bearer',
          expires_in: 3599,
        });
      }
      if (request.headers.authorization !== 'Bearer fake-google-token') {
        return send(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
      }
      const denied = () => send(403, { error: { code: 403, status: 'PERMISSION_DENIED' } });
      if (path === '/google/webmasters/v3/sites') {
        state.requests.sites += 1;
        return send(200, {
          siteEntry: state.denied
            ? []
            : [
                { siteUrl: property, permissionLevel: 'siteRestrictedUser' },
                { siteUrl: 'sc-domain:example.org', permissionLevel: 'siteFullUser' },
                { siteUrl: 'https://unverified.example/', permissionLevel: 'siteUnverifiedUser' },
              ],
        });
      }
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (path === '/google/v1/urlInspection/index:inspect') {
        state.requests.inspect += 1;
        if (state.denied || body.siteUrl !== property) return denied();
        const address = String(body.inspectionUrl);
        return send(200, {
          inspectionResult: {
            indexStatusResult: state.notIndexed.get(address) ?? {
              verdict: 'PASS',
              coverageState: 'Submitted and indexed',
              robotsTxtState: 'ALLOWED',
              indexingState: 'INDEXING_ALLOWED',
              pageFetchState: 'SUCCESSFUL',
              googleCanonical: address,
              lastCrawlTime: `${pacificDay(2)}T03:00:00Z`,
            },
          },
        });
      }
      const prefix = `/google/webmasters/v3/sites/${property}`;
      if (!path.startsWith(prefix)) return send(404, { error: { code: 404, status: 'NOT_FOUND' } });
      if (state.denied) return denied();
      if (path === `${prefix}/searchAnalytics/query`) {
        state.requests.query += 1;
        if (body.type !== 'web' || body.dataState !== 'final') {
          return send(400, { error: { code: 400, status: 'INVALID_ARGUMENT' } });
        }
        return send(200, {
          rows: rows(site, options.article ?? '/en/blog/hello-world', body),
          responseAggregationType: 'byProperty',
        });
      }
      if (path === `${prefix}/sitemaps`) {
        state.requests.sitemaps += 1;
        return send(200, {
          sitemap: [
            {
              path: `${site}/sitemap.xml`,
              type: 'sitemap',
              isSitemapsIndex: true,
              isPending: false,
              lastSubmitted: `${pacificDay(20)}T08:00:00.000Z`,
              lastDownloaded: `${pacificDay(1)}T08:00:00.000Z`,
              warnings: '0',
              errors: '0',
              contents: [{ type: 'web', submitted: '12', indexed: '0' }],
            },
          ],
        });
      }
      return send(404, { error: { code: 404, status: 'NOT_FOUND' } });
    });
  });
  return { server, state };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 7173);
  const site = process.argv[3] ?? 'http://localhost:5180';
  const article = process.env.FAKE_GOOGLE_ARTICLE;
  const google = createFakeGoogle({ site, ...(article ? { article } : {}) });
  for (const path of process.argv.slice(4)) {
    google.state.notIndexed.set(`${site.replace(/\/$/, '')}${path}`, {
      verdict: 'NEUTRAL',
      coverageState: 'Excluded by ‘noindex’ tag',
      robotsTxtState: 'ALLOWED',
      indexingState: 'BLOCKED_BY_META_TAG',
      pageFetchState: 'SUCCESSFUL',
    });
  }
  // SIGUSR2 takes the account off the property and puts it back.
  process.on('SIGUSR2', () => {
    google.state.denied = !google.state.denied;
    console.log(`denied: ${google.state.denied}`);
  });
  google.server.listen(port, '127.0.0.1', () =>
    console.log(`fake Google for ${site} on http://127.0.0.1:${port}/google`),
  );
}
