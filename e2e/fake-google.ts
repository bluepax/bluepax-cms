// Stands in for Google in the end-to-end tests and in local walk-throughs (docs/adr/0058, 0064):
// the OAuth endpoints (the page an account agrees on, the token and revocation endpoints; see
// fake-google-oauth.ts) and the parts of the Search Console API and of the GA4 Data API
// (docs/adr/0059) the CMS uses, under `/google`. The CMS is pointed at it with
// BLUEPAX_GOOGLE_ENDPOINT; no request leaves the machine. The GA4 property the account can
// read is 123456789.
//   node e2e/fake-google.ts [port] [site] [path…]   # on its own, for a dev server
// The paths are addresses Google has not indexed; FAKE_GOOGLE_ARTICLE names the page most
// searches lead to; FAKE_GOOGLE_REDIRECT lists the callback addresses registered with the
// client (comma-separated); FAKE_GOOGLE_EMAIL is the account that signs in. SIGUSR2 takes the
// account off the properties and puts it back; a POST to `/google/__revoke-all` ends every
// authorization, as Google does after seven days for an app left in testing.
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { FAKE_OAUTH_SCOPES, FakeOAuth, type FakeOAuthClient } from './fake-google-oauth.ts';

export interface FakeGoogleOptions {
  /** The frontend's base URL: its URL-prefix property is what the account can read. */
  site: string;
  /** The OAuth client Google knows: its ID, secret and registered callback addresses. */
  client?: Partial<FakeOAuthClient>;
  /** The path of the page most searches lead to; a post of the E2E instance by default. */
  article?: string;
}

export interface FakeGoogle {
  server: Server;
  /** The OAuth side: what the account agrees to, the grants, how often it was asked. */
  oauth: FakeOAuth;
  /** Changed by the test while it runs. */
  state: {
    /** The account was taken off the property: 403 for everything about it. */
    denied: boolean;
    /** The list of Search Console properties answers 403: the connection test fails. */
    sitesDenied: boolean;
    /** Addresses Google has not indexed, with the fields of their index status. */
    notIndexed: Map<string, Record<string, string>>;
    /** How often each kind of request was made. */
    requests: {
      token: number;
      sites: number;
      query: number;
      sitemaps: number;
      inspect: number;
      /** Calls of the GA4 Data API: `runReport` and `batchRunReports`, one each. */
      ga4: number;
    };
  };
}

/** The GA4 property the account can read, and the time zone it reports in. */
export const FAKE_GA4_PROPERTY = '123456789';
/**
 * A zone where it is about noon right now (`Etc/GMT-8` is UTC+8): the property's day does not
 * end during a test run, at whatever hour the run starts, so "yesterday" is the same day for
 * the sync and for the page that shows its numbers a minute later (docs/adr/0062).
 */
export function middayZone(now = new Date()): string {
  const ahead = 12 - now.getUTCHours();
  return ahead === 0 ? 'Etc/GMT' : `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`;
}
export const FAKE_GA4_TIME_ZONE = middayZone();

/** One GA4 report: the same numbers every day, numbers as strings like Google sends them. */
function ga4Report(articlePath: string, body: Record<string, unknown>) {
  const names = (list: unknown) =>
    Array.isArray(list) ? (list as { name: string }[]).map((entry) => entry.name) : [];
  const dimension = names(body.dimensions)[0] ?? '';
  const metrics = names(body.metrics);
  const line = (key: string | null, values: Record<string, number>) => ({
    dimensionValues: key === null ? [] : [{ value: key }],
    metricValues: metrics.map((name) => ({ value: String(values[name] ?? 0) })),
  });
  const s = (
    sessions: number,
    engagedSessions: number,
    keyEvents: number,
    totalUsers = 0,
    screenPageViews = 0,
  ) => ({ sessions, engagedSessions, keyEvents, totalUsers, screenPageViews });
  const views = (screenPageViews: number, totalUsers: number) => ({ screenPageViews, totalUsers });
  const table: Record<string, ReturnType<typeof line>[]> = {
    '': [line(null, s(200, 124, 9, 160, 520))],
    sessionDefaultChannelGroup: [
      line('Organic Search', s(90, 60, 4, 75, 240)),
      line('Direct', s(50, 28, 2, 42, 120)),
      line('Referral', s(26, 14, 1, 20, 70)),
      line('AI Assistant', s(20, 15, 2, 14, 60)),
      line('Organic Social', s(10, 5, 0, 7, 22)),
      line('Unassigned', s(4, 2, 0, 2, 8)),
    ],
    sessionSource: [
      line('google', s(84, 56, 4)),
      line('(direct)', s(50, 28, 2)),
      line('chatgpt.com', s(12, 9, 1)),
      line('perplexity.ai', s(5, 4, 1)),
      line('gemini.google.com', s(2, 1, 0)),
      line('chat.deepseek.com', s(1, 1, 0)),
      line('assistant.example', s(3, 2, 0)),
      line('news.example.org', s(26, 14, 1)),
      line('bing', s(6, 4, 0)),
    ],
    landingPage: [
      line('/en', s(80, 52, 3)),
      line(articlePath, s(64, 44, 5)),
      line('/en/blog', s(30, 18, 1)),
      line('(not set)', s(6, 0, 0)),
    ],
    pagePath: [
      line('/en', views(190, 120)),
      line(articlePath, views(150, 96)),
      line(`${articlePath}/`, views(10, 8)),
      line('/en/blog', views(90, 60)),
      line('/en/blog/removed-long-ago', views(40, 30)),
    ],
    eventName: [
      line('inquiry_submit', { keyEvents: 6 }),
      line('im_click', { keyEvents: 3 }),
      line('page_view', { keyEvents: 0 }),
    ],
  };
  const rows = table[dimension] ?? [];
  return {
    dimensionHeaders: dimension ? [{ name: dimension }] : [],
    metricHeaders: metrics.map((name) => ({ name, type: 'TYPE_INTEGER' })),
    rows,
    rowCount: rows.length,
    metadata: { currencyCode: 'USD', timeZone: FAKE_GA4_TIME_ZONE },
    kind: 'analyticsData#runReport',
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
    sitesDenied: false,
    notIndexed: new Map(),
    requests: { token: 0, sites: 0, query: 0, sitemaps: 0, inspect: 0, ga4: 0 },
  };
  const oauth = new FakeOAuth(options.client);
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
      if (path === '/google/o/oauth2/v2/auth') {
        // The browser arrives here; the account "agrees" at once and is sent back.
        const { location, problem } = oauth.authorize(request.url ?? '');
        if (location === null) {
          response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          return response.end(`<h1>Access blocked</h1><p>Error 400: ${problem}</p>`);
        }
        response.writeHead(302, { location });
        return response.end();
      }
      const relay = async (answer: Response) => send(answer.status, await answer.json());
      if (path === '/google/token') {
        state.requests.token += 1;
        return void relay(oauth.token(raw));
      }
      if (path === '/google/revoke') return void relay(oauth.revoke(raw));
      if (path === '/google/__revoke-all') {
        oauth.revokeAll();
        return send(200, {});
      }
      const granted = oauth.scopesOf(request.headers.authorization);
      if (!granted) {
        return send(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
      }
      const denied = () => send(403, { error: { code: 403, status: 'PERMISSION_DENIED' } });
      // A token without the API's scope is refused, as Google refuses it.
      const needed = path.startsWith('/google/analyticsdata/')
        ? FAKE_OAUTH_SCOPES.analytics
        : FAKE_OAUTH_SCOPES.searchConsole;
      if (!granted.includes(needed)) return denied();
      // A property in a path is one path segment: `https://www.example.com/` has to arrive
      // percent-encoded, or Google looks for another resource and answers 404.
      const rawPath = (request.url ?? '').split('?')[0]!;
      if (
        path.startsWith('/google/webmasters/v3/sites/') &&
        !rawPath.startsWith(`/google/webmasters/v3/sites/${encodeURIComponent(property)}/`)
      ) {
        return send(404, { error: { code: 404, status: 'NOT_FOUND' } });
      }
      if (path === '/google/webmasters/v3/sites') {
        state.requests.sites += 1;
        if (state.sitesDenied) return denied();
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
      // The GA4 Data API: one property, read with `runReport` and `batchRunReports`.
      const ga4 = /^\/google\/analyticsdata\/v1beta\/properties\/([^/:]+):(\w+)$/.exec(path);
      if (ga4) {
        state.requests.ga4 += 1;
        if (state.denied || ga4[1] !== FAKE_GA4_PROPERTY) return denied();
        const article = options.article ?? '/en/blog/hello-world';
        if (ga4[2] === 'runReport') return send(200, ga4Report(article, body));
        if (ga4[2] === 'batchRunReports' && Array.isArray(body.requests)) {
          if (body.requests.length > 5) {
            return send(400, { error: { code: 400, status: 'INVALID_ARGUMENT' } });
          }
          return send(200, {
            kind: 'analyticsData#batchRunReports',
            reports: (body.requests as Record<string, unknown>[]).map((one) =>
              ga4Report(article, one),
            ),
          });
        }
        return send(404, { error: { code: 404, status: 'NOT_FOUND' } });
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
  return { server, oauth, state };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 7173);
  const site = process.argv[3] ?? 'http://localhost:5180';
  const article = process.env.FAKE_GOOGLE_ARTICLE;
  const redirectUris = (
    process.env.FAKE_GOOGLE_REDIRECT ?? 'http://localhost:5179/insights/settings/google/callback'
  ).split(',');
  const google = createFakeGoogle({
    site,
    client: { redirectUris },
    ...(article ? { article } : {}),
  });
  if (process.env.FAKE_GOOGLE_EMAIL) google.oauth.consent.email = process.env.FAKE_GOOGLE_EMAIL;
  console.log(`client ID: ${google.oauth.client.id}`);
  console.log(`client secret: ${google.oauth.client.secret}`);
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
