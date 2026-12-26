// Google Search Console as a data source of the dashboards (docs/spec/README.md chapter 14,
// "看板"; docs/adr/0058, 0064): the authorization of a Google account and how it is stored, the
// access tokens, the connection test and the choice of a property, the sync with its windows,
// limits and failures, the three panels' numbers and the system status. Google is a stand-in:
// a `fetch` that answers like the OAuth endpoints (e2e/fake-google-oauth.ts) and the Search
// Console API; nothing leaves the machine. Needs PostgreSQL (TEST_DATABASE_URL).
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase, recordQueries } from '@bluepax/db/testing';
import { configFromPreset, COUNTRY_CODES } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { eq, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GSC_LIMITS, syncSpan } from '#lib/insights.ts';
import { daysBefore } from '../../dashboard.ts';
import { deliveryContext } from '../../delivery/context.ts';
import { sitemapAddresses } from '../../delivery/seo-data.ts';
import { activeModules, initializeInstance, updateInstanceConfig } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { parseEncryptionKey } from '../../security/crypto.ts';
import { createPage, publishPage } from '../pages/pages.ts';
import { googleCountry, mappedCountries, storedCountry } from './countries.ts';
import { inProperty, isSiteProperty } from './gsc-api.ts';
import {
  indexingReport,
  indexReason,
  namesBrand,
  opportunities,
  searchPerformance,
  searchSummary,
} from './gsc-report.ts';
import {
  cleanupGscData,
  dueInspections,
  GscSyncFailed,
  inspectionOrder,
  runGscSync,
} from './gsc-sync.ts';
import {
  chooseGscProperty,
  GSC_SOURCE,
  GscError,
  gscSettings,
  requestGscBackfill,
  requestGscSync,
  testGsc,
} from './gsc.ts';
import {
  beginGoogleAuthorization,
  callbackUsable,
  completeGoogleAuthorization,
  disconnectGoogle,
  GOOGLE_PENDING_MS,
  googleAuthSettings,
  googleCallback,
  removeGoogleClient,
  resumeGoogleSources,
  saveGoogleClient,
} from './google-auth.ts';
import {
  authorizeGoogle,
  consentAt,
  FAKE_OAUTH_CLIENT,
  grantedCredential,
  oauthAnswer,
  TEST_CALLBACK,
  TEST_ORIGIN,
  testOAuth,
} from './google-testing.ts';
import {
  forgetGoogleTokens,
  GOOGLE_KEY,
  GOOGLE_SCOPES,
  googleAccessToken,
  googleCall,
  googleConnected,
  googleEndpoints,
} from './google.ts';
import { dataSourcesCheck, syncAfterSwitchingOn } from './sources.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

// 02:00 on the 24th in Pacific time; Google's final data ends three days earlier.
const NOW = new Date('2026-12-24T10:00:00Z');
const TODAY = '2026-12-24';
const FINAL = '2026-12-21';
const PROPERTY = 'https://www.example.com/';
const ENDPOINT = 'http://google.test';
const endpoints = googleEndpoints(ENDPOINT);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 7).toString('base64'));

/** What stands in for Google: answers by path, counts what it was asked. */
class FakeGoogle {
  calls: { path: string; raw: string; body: Record<string, unknown> | null }[] = [];
  /** Google's OAuth endpoints, and the account that agrees. */
  oauth = testOAuth();
  /** A status to answer with instead, by the start of the path. */
  failures = new Map<string, { status: number; body?: unknown }>();
  sites = [
    { siteUrl: PROPERTY, permissionLevel: 'siteRestrictedUser' },
    { siteUrl: 'sc-domain:example.org', permissionLevel: 'siteFullUser' },
    { siteUrl: 'https://other.example/', permissionLevel: 'siteUnverifiedUser' },
    // Not a site: Search Console lists a creator's social profiles next to the properties.
    { siteUrl: 'sc-creator-profile:youtube.com/channel/example', permissionLevel: 'siteOwner' },
  ];
  /** The address of a page, set once the instance has one. */
  page = 'https://www.example.com/en/about';
  inspections = new Map<string, Record<string, unknown>>();
  inspected: string[] = [];
  /** The latest day Google has final data for. */
  final = FINAL;
  /** Called before every answer about search data: a test changes settings mid-sync here. */
  beforeSearch: ((call: number) => Promise<void>) | null = null;
  searches = 0;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    const raw = typeof init?.body === 'string' ? init.body : null;
    for (const [prefix, failure] of this.failures) {
      if (path.startsWith(prefix)) return Response.json(failure.body ?? {}, failure);
    }
    const oauth = oauthAnswer(this.oauth, ENDPOINT, url, raw);
    if (oauth) return oauth;
    // Like Google: no API without a token that is still good, and Search Console wants its
    // own read-only permission in it.
    const granted = this.oauth.scopesOf(new Headers(init?.headers).get('authorization'));
    if (granted === null) {
      return Response.json({ error: { status: 'UNAUTHENTICATED' } }, { status: 401 });
    }
    if (!granted.includes(GOOGLE_SCOPES.searchConsole)) {
      return Response.json({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 });
    }
    // A property is one segment of the path: unencoded, Google answers 404.
    if (/\/sites\/[^/]*:\/\//.test(url.pathname)) {
      return Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 });
    }
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    this.calls.push({ path, raw: url.pathname, body });
    if (path === '/webmasters/v3/sites') return Response.json({ siteEntry: this.sites });
    if (path.endsWith('/searchAnalytics/query')) {
      this.searches += 1;
      await this.beforeSearch?.(this.searches);
      return Response.json({ rows: this.rows(body!) });
    }
    if (path.endsWith('/sitemaps')) {
      return Response.json({
        sitemap: [
          {
            path: 'https://www.example.com/sitemap.xml',
            type: 'sitemap',
            isSitemapsIndex: true,
            isPending: false,
            lastSubmitted: '2026-12-01T08:00:00.000Z',
            lastDownloaded: '2026-12-23T08:00:00.000Z',
            warnings: '1',
            errors: '0',
            contents: [
              { type: 'web', submitted: '40', indexed: '0' },
              { type: 'image', submitted: '2', indexed: '0' },
            ],
          },
        ],
      });
    }
    if (path === '/v1/urlInspection/index:inspect') {
      const address = String(body!.inspectionUrl);
      this.inspected.push(address);
      const status = this.inspections.get(address) ?? {
        verdict: 'PASS',
        coverageState: 'Submitted and indexed',
        robotsTxtState: 'ALLOWED',
        indexingState: 'INDEXING_ALLOWED',
        pageFetchState: 'SUCCESSFUL',
        googleCanonical: address,
        lastCrawlTime: '2026-12-20T03:00:00Z',
      };
      return Response.json({ inspectionResult: { indexStatusResult: status } });
    }
    return Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 });
  };

  /** The same numbers every day Google has final data for. */
  rows(body: Record<string, unknown>) {
    const dimensions = body.dimensions as string[];
    const start = String(body.startDate);
    const end = String(body.endDate);
    const filtered = body.dimensionFilterGroups !== undefined;
    const row = (keys: string[], clicks: number, impressions: number, position: number) => ({
      keys,
      clicks,
      impressions,
      ctr: clicks / impressions,
      position,
    });
    const key = dimensions.join(',');
    if (key === 'date') {
      const days: string[] = [];
      for (let day = end > this.final ? this.final : end; day >= start; day = daysBefore(day, 1)) {
        days.unshift(day);
      }
      return days.map((day) => row([day], 18, 360, 6));
    }
    if (key === 'query,page') {
      return [
        row(['industrial valve', 'https://www.example.com/old'], 1, 500, 12),
        row(['industrial valve', this.page], 3, 400, 11),
        row(['pump guide', this.page], 20, 900, 3),
      ];
    }
    // A single day past the final data has nothing.
    if (start > this.final) return [];
    if (key === 'country,device') {
      return [
        row(['usa', 'DESKTOP'], 10, 200, 4),
        row(['usa', 'MOBILE'], 5, 100, 8),
        row(['deu', 'DESKTOP'], 2, 50, 10),
        row(['zzz', 'TABLET'], 1, 10, 20),
      ];
    }
    if (key === 'query') {
      return filtered
        ? [row(['pump guide'], 6, 100, 3), row(['industrial valve'], 0, 90, 11)]
        : [
            row(['pump guide'], 8, 150, 3),
            row(['acme pumps'], 0, 200, 8),
            row(['industrial valve'], 1, 120, 12),
            row(['cheap valve'], 0, 1, 15),
          ];
    }
    if (key === 'page') {
      return filtered
        ? [row([this.page], 6, 190, 5)]
        : [row([this.page], 9, 300, 5), row(['https://www.example.com/old'], 1, 50, 9)];
    }
    return [];
  }

  asked(suffix: string) {
    return this.calls.filter((call) => call.path.endsWith(suffix));
  }
}

describe('the Google authorization', () => {
  it('asks only Google, and an override moves every address together', () => {
    expect(googleEndpoints()).toEqual({
      auth: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      revoke: 'https://oauth2.googleapis.com/revoke',
      webmasters: 'https://www.googleapis.com/webmasters/v3',
      searchConsole: 'https://searchconsole.googleapis.com/v1',
      analyticsData: 'https://analyticsdata.googleapis.com/v1beta',
    });
    expect(googleEndpoints('http://127.0.0.1:4177/google/')).toEqual({
      auth: 'http://127.0.0.1:4177/google/o/oauth2/v2/auth',
      token: 'http://127.0.0.1:4177/google/token',
      revoke: 'http://127.0.0.1:4177/google/revoke',
      webmasters: 'http://127.0.0.1:4177/google/webmasters/v3',
      searchConsole: 'http://127.0.0.1:4177/google/v1',
      analyticsData: 'http://127.0.0.1:4177/google/analyticsdata/v1beta',
    });
  });

  it('knows which callback addresses Google can register', () => {
    expect(googleCallback('https://cms.example.com/')).toBe(
      'https://cms.example.com/insights/settings/google/callback',
    );
    expect(TEST_CALLBACK).toBe(googleCallback(TEST_ORIGIN));
    for (const origin of [
      'https://cms.example.com',
      'https://cms.example.com:8443',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
    ]) {
      expect([origin, callbackUsable(origin)]).toEqual([origin, true]);
    }
    for (const origin of [
      'http://cms.example.com',
      'https://203.0.113.7',
      'http://192.168.1.20:3000',
      'https://[2001:db8::1]',
      'not an address',
    ]) {
      expect([origin, callbackUsable(origin)]).toEqual([origin, false]);
    }
  });

  it('keeps an access token until shortly before it runs out and tells failures apart', async () => {
    forgetGoogleTokens();
    const google = new FakeGoogle();
    const credential = await grantedCredential(google.oauth);
    let now = NOW;
    let lost = 0;
    const ctx = {
      credential,
      endpoints,
      fetch: google.fetch,
      now: () => now,
      lost: async () => {
        lost += 1;
      },
    };
    const first = await googleAccessToken(ctx);
    if (!first.ok) throw new Error('the stand-in should hand out a token');
    // One token carries every permission the account granted.
    expect(google.oauth.scopesOf(`Bearer ${first.data}`)).toEqual(
      expect.arrayContaining(Object.values(GOOGLE_SCOPES)),
    );
    now = new Date(NOW.getTime() + 58 * 60_000);
    expect(await googleAccessToken(ctx)).toEqual(first);
    expect(google.oauth.requests.refresh).toBe(1);
    now = new Date(NOW.getTime() + 59 * 60_000 + 1000);
    const second = await googleAccessToken(ctx);
    expect(second.ok && second.data !== first.data).toBe(true);
    expect(google.oauth.requests.refresh).toBe(2);

    // The client's secret is not the one Google knows.
    forgetGoogleTokens();
    expect(
      await googleAccessToken({ ...ctx, credential: { ...credential, clientSecret: 'another' } }),
    ).toEqual({ ok: false, error: 'client_rejected' });
    for (const [failure, error] of [
      [{ status: 400, body: { error: 'unauthorized_client' } }, 'client_rejected'],
      [{ status: 401, body: { error: 'deleted_client' } }, 'client_rejected'],
      [{ status: 400, body: { error: 'invalid_request' } }, 'auth_failed'],
      [{ status: 429 }, 'quota_exceeded'],
      [{ status: 503 }, 'google_unavailable'],
    ] as const) {
      google.failures.set('/token', failure);
      expect(await googleAccessToken(ctx)).toEqual({ ok: false, error });
    }
    google.failures.clear();
    const down = {
      ...ctx,
      fetch: (async () => Promise.reject(new Error('offline'))) as typeof fetch,
    };
    expect(await googleAccessToken(down)).toEqual({ ok: false, error: 'google_unavailable' });
    expect(lost).toBe(0);
    // The account took the authorization back: only this is reported as lost.
    google.oauth.revokeAll();
    expect(await googleAccessToken(ctx)).toEqual({ ok: false, error: 'grant_revoked' });
    expect(lost).toBe(1);
  });

  it('asks for nothing the account did not grant, and once more after a token is refused', async () => {
    forgetGoogleTokens();
    const sites = {
      scope: GOOGLE_SCOPES.searchConsole,
      method: 'GET',
      url: `${endpoints.webmasters}/sites`,
    } as const;
    const partial = new FakeGoogle();
    partial.oauth.consent.scopes = [GOOGLE_SCOPES.analytics];
    const narrow = await grantedCredential(partial.oauth);
    expect(narrow.scopes).toEqual([GOOGLE_SCOPES.analytics]);
    expect(
      await googleCall({ credential: narrow, endpoints, fetch: partial.fetch }, sites),
    ).toEqual({
      ok: false,
      error: 'scope_missing',
    });
    expect(partial.oauth.requests.refresh).toBe(0);

    const google = new FakeGoogle();
    const ctx = {
      credential: await grantedCredential(google.oauth),
      endpoints,
      fetch: google.fetch,
    };
    expect(await googleCall(ctx, sites)).toMatchObject({ ok: true });
    // Google ended the access token early: a new one is asked for, once.
    google.oauth.access.clear();
    expect(await googleCall(ctx, sites)).toMatchObject({ ok: true });
    expect(google.oauth.requests.refresh).toBe(2);
    // An API that refuses every token is not asked a third time.
    google.failures.set('/webmasters/v3/sites', { status: 401 });
    expect(await googleCall(ctx, sites)).toEqual({ ok: false, error: 'auth_failed' });
    expect(google.oauth.requests.refresh).toBe(3);
    google.failures.clear();
    // The authorization is gone: the cached token is refused, and so is the refresh token.
    expect(await googleCall(ctx, sites)).toMatchObject({ ok: true });
    google.oauth.revokeAll();
    expect(await googleCall(ctx, sites)).toEqual({ ok: false, error: 'grant_revoked' });
  });
});

describe('what the panels work out', () => {
  it('maps every country both ways', () => {
    expect(mappedCountries().sort()).toEqual([...COUNTRY_CODES].sort());
    const threes = mappedCountries().map((code) => googleCountry(code));
    expect(new Set(threes).size).toBe(COUNTRY_CODES.length);
    for (const code of COUNTRY_CODES) expect(storedCountry(googleCountry(code)!)).toBe(code);
    expect(googleCountry('US')).toBe('usa');
    expect(googleCountry('DE')).toBe('deu');
    expect(googleCountry('CN')).toBe('chn');
    expect(googleCountry('ZZ')).toBeNull();
    expect(storedCountry('zzz')).toBe('ZZ');
    expect(storedCountry('xkk')).toBe('XK');
  });

  it('takes only URL-prefix and domain properties for sites', () => {
    expect(isSiteProperty('https://www.example.com/')).toBe(true);
    expect(isSiteProperty('http://example.com/shop/')).toBe(true);
    expect(isSiteProperty('sc-domain:example.com')).toBe(true);
    // As the real API listed them on 2026-12-27.
    expect(isSiteProperty('sc-creator-profile:instagram.com/example')).toBe(false);
    expect(isSiteProperty('sc-domain:')).toBe(false);
    expect(isSiteProperty('')).toBe(false);
  });

  it('knows which addresses belong to a property', () => {
    expect(inProperty('https://www.example.com/', 'https://www.example.com/en/about')).toBe(true);
    expect(inProperty('https://www.example.com/en/', 'https://www.example.com/en/about')).toBe(
      true,
    );
    expect(inProperty('https://www.example.com/en/', 'https://www.example.com/zh/about')).toBe(
      false,
    );
    expect(inProperty('https://www.example.com/', 'http://www.example.com/en')).toBe(false);
    expect(inProperty('https://www.example.com/', 'https://example.com/en')).toBe(false);
    expect(inProperty('sc-domain:example.com', 'https://www.example.com/en')).toBe(true);
    expect(inProperty('sc-domain:example.com', 'http://example.com/')).toBe(true);
    expect(inProperty('sc-domain:example.com', 'https://badexample.com/')).toBe(false);
    expect(inProperty('sc-domain:example.com', 'not an address')).toBe(false);
  });

  it('names the reason an address is not indexed', () => {
    const base = {
      url: 'https://www.example.com/en/a',
      verdict: 'NEUTRAL',
      robotsTxtState: 'ALLOWED',
      indexingState: 'INDEXING_ALLOWED',
      pageFetchState: 'SUCCESSFUL',
      googleCanonical: 'https://www.example.com/en/a',
    };
    expect(indexReason({ ...base, verdict: 'PASS', robotsTxtState: 'DISALLOWED' })).toBeNull();
    expect(indexReason({ ...base, robotsTxtState: 'DISALLOWED' })).toBe('robots');
    expect(indexReason({ ...base, indexingState: 'BLOCKED_BY_META_TAG' })).toBe('noindex');
    expect(indexReason({ ...base, indexingState: 'BLOCKED_BY_HTTP_HEADER' })).toBe('noindex');
    expect(indexReason({ ...base, pageFetchState: 'NOT_FOUND' })).toBe('not-found');
    expect(indexReason({ ...base, pageFetchState: 'SOFT_404' })).toBe('soft-404');
    expect(indexReason({ ...base, pageFetchState: 'SERVER_ERROR' })).toBe('server-error');
    expect(indexReason({ ...base, pageFetchState: 'REDIRECT_ERROR' })).toBe('redirect-error');
    expect(indexReason({ ...base, pageFetchState: 'ACCESS_FORBIDDEN' })).toBe('access-denied');
    expect(indexReason({ ...base, googleCanonical: 'https://www.example.com/en/b' })).toBe(
      'canonical',
    );
    // A trailing slash is no other address.
    expect(indexReason({ ...base, googleCanonical: 'https://www.example.com/en/a/' })).toBe(
      'other',
    );
    expect(indexReason({ ...base, googleCanonical: null })).toBe('other');
  });

  it('gives home pages their turn first, then the new, then the longest waiting', () => {
    const at = (day: number) => new Date(Date.UTC(2026, 11, day));
    const row = (url: string, home: boolean, inspected: number | null, modified: number) => ({
      url,
      home,
      inspectedAt: inspected === null ? null : at(inspected),
      modifiedAt: at(modified),
    });
    expect(
      inspectionOrder([
        row('/checked-recently', false, 20, 1),
        row('/new-old', false, null, 2),
        row('/checked-long-ago', false, 3, 1),
        row('/home', true, 23, 1),
        row('/new-fresh', false, null, 9),
      ]).map((entry) => entry.url),
    ).toEqual(['/home', '/new-fresh', '/new-old', '/checked-long-ago', '/checked-recently']);
  });

  it('asks for the days since the sync before, between the refresh and the backfill', () => {
    const limits = { refreshDays: 10, backfillDays: 90 };
    // No sync before: everything.
    expect(syncSpan(null, '2026-12-24', limits)).toBe(90);
    // The same day again, the next day: the usual ten.
    expect(syncSpan('2026-12-24', '2026-12-24', limits)).toBe(10);
    expect(syncSpan('2026-12-23', '2026-12-24', limits)).toBe(10);
    // A long weekend, three weeks: the days missed and the ones to refresh.
    expect(syncSpan('2026-12-20', '2026-12-24', limits)).toBe(13);
    expect(syncSpan('2026-12-03', '2026-12-24', limits)).toBe(30);
    // Half a year: no more than the backfill.
    expect(syncSpan('2026-06-01', '2026-12-24', limits)).toBe(90);
    // A clock that went backwards, a day that is none.
    expect(syncSpan('2026-12-30', '2026-12-24', limits)).toBe(10);
    expect(syncSpan('never', '2026-12-24', limits)).toBe(90);
    expect(syncSpan('2026-12-22', '2026-12-24', { refreshDays: 3, backfillDays: 90 })).toBe(4);
  });

  it('inspects at most 200 addresses a Pacific day, however many syncs run', () => {
    const today = '2026-12-24';
    // 03:00 Pacific on the 24th, and 23:00 Pacific on the 23rd.
    const thisMorning = new Date('2026-12-24T11:00:00Z');
    const lastNight = new Date('2026-12-24T07:00:00Z');
    const row = (n: number, inspectedAt: Date | null) => ({
      url: `https://www.example.com/p${String(n).padStart(3, '0')}`,
      home: false,
      inspectedAt,
      modifiedAt: null,
    });
    const fresh = Array.from({ length: 250 }, (_, n) => row(n, null));
    expect(dueInspections(fresh, today)).toHaveLength(GSC_LIMITS.inspectionsPerDay);
    // A second sync of the day gets what the first left of the 200.
    const afterFirst = fresh.map((entry, n) => (n < 150 ? row(n, thisMorning) : entry));
    const second = dueInspections(afterFirst, today);
    expect(second).toHaveLength(50);
    expect(second.every((entry) => entry.inspectedAt === null)).toBe(true);
    // The day's 200 are used up: nothing more, the home page included.
    const usedUp = fresh.map((entry, n) => (n < 200 ? row(n, thisMorning) : entry));
    expect(dueInspections([...usedUp, { ...row(999, thisMorning), home: true }], today)).toEqual(
      [],
    );
    // What was inspected yesterday evening (Pacific) is due again today.
    expect(dueInspections([row(1, lastNight), row(2, thisMorning)], today)).toEqual([
      row(1, lastNight),
    ]);
  });

  it('recognises a brand term in a query whatever the case', () => {
    expect(namesBrand('ACME pumps price', ['Acme'])).toBe(true);
    expect(namesBrand('艾克米水泵', ['艾克米'])).toBe(true);
    expect(namesBrand('industrial valve', ['Acme', ' '])).toBe(false);
    expect(namesBrand('industrial valve', [])).toBe(false);
    // A whole word, as in citation monitoring: another word that starts alike is not the brand.
    expect(namesBrand('acmeology course', ['Acme'])).toBe(false);
    expect(namesBrand('ａｃｍｅ pumps', ['Acme'])).toBe(true);
  });
});

describe.skipIf(!baseUrl)('insights: Google Search Console', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let root: string;
  let admin: { id: string; ip: string };
  let google: FakeGoogle;
  let home: string;
  const s = schema.dataSourceSyncs;
  const jobs = { sent: 0, refuse: false, send: async () => null as string | null };
  jobs.send = async () => {
    if (jobs.refuse) return null;
    jobs.sent += 1;
    return 'job';
  };

  const sync = (now = NOW) =>
    runGscSync({
      db,
      encryptionKey,
      endpoints,
      registry,
      storage,
      origin: 'https://cms.example.com',
      fetch: google.fetch,
      now,
    });
  const services = () => ({ encryptionKey, endpoints, fetch: google.fetch });
  const owner = () => ({ id: admin.id, displayName: 'Owner' });
  const authorize = (user = owner()) => authorizeGoogle(db, google.oauth, user, admin, services());
  const setUp = async () => {
    expect(await authorize()).toBe('connected');
    await testGsc(db, services());
    await chooseGscProperty(db, PROPERTY, admin);
  };
  const setCountry = (defaultCountry: string) =>
    updateInstanceConfig(db, (config) => ({
      ...config,
      insights: { ...config.insights, defaultCountry },
    }));
  const count = async (table: PgTable) =>
    (await db.execute<{ n: number }>(sql`select count(*)::int as n from ${table}`)).rows[0]!.n;
  const audits = async () =>
    (
      await db
        .select({ action: schema.auditLog.action })
        .from(schema.auditLog)
        .where(sql`${schema.auditLog.action} like 'insights.g%'`)
        .orderBy(schema.auditLog.id)
    ).map((row) => row.action);

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'gsc'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Blog',
      contentLanguages: ['en'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://www.example.com',
    });
    const { adminId } = await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    admin = { id: adminId!, ip: '203.0.113.7' };
    if (!(await activeModules(db, registry)).has('insights')) {
      await switchModule(db, registry, { id: 'insights', enabled: true }, admin);
    }
    await updateInstanceConfig(db, (current) => ({
      ...current,
      site: { ...current.site, brandTerms: ['Acme'] },
    }));
    root = await mkdtemp(join(tmpdir(), 'bluepax-gsc-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    const ctx = { db, storage };
    for (const [title, slug] of [
      ['About us', 'about'],
      ['Contact', 'contact'],
    ] as const) {
      const id = await createPage(ctx, { locale: 'en', title, slug }, admin);
      await publishPage(db, id, 'en', admin);
    }
    const addresses = await sitemapAddresses(
      await deliveryContext({ db, storage, origin: 'https://cms.example.com', registry }),
    );
    home = addresses.find((address) => address.path.endsWith('/about'))!.url;
    expect(addresses.length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    forgetGoogleTokens();
    google = new FakeGoogle();
    google.page = home;
    jobs.sent = 0;
    jobs.refuse = false;
    for (const table of [
      schema.gscDaily,
      schema.gscQueriesDaily,
      schema.gscPagesDaily,
      schema.gscQueryPages,
      schema.gscSitemaps,
      schema.gscInspections,
      s,
      schema.auditLog,
    ]) {
      await db.delete(table);
    }
    await db
      .delete(schema.settings)
      .where(sql`${schema.settings.key} in ('insights.google', 'insights.gsc')`);
    await setCountry('');
  });

  it('stores the client secret and the refresh token encrypted and shows neither', async () => {
    const client = { clientId: FAKE_OAUTH_CLIENT.id, clientSecret: FAKE_OAUTH_CLIENT.secret };
    await expect(
      saveGoogleClient(db, { ...client, clientId: 'not a client ID' }, admin, services()),
    ).rejects.toMatchObject({ code: 'invalid_client_id' });
    await expect(
      saveGoogleClient(db, { ...client, clientSecret: 'short' }, admin, services()),
    ).rejects.toMatchObject({ code: 'invalid_client_secret' });
    await expect(
      beginGoogleAuthorization(db, owner(), TEST_ORIGIN, services()),
    ).rejects.toMatchObject({ code: 'no_client' });
    expect(await googleAuthSettings(db, TEST_ORIGIN)).toEqual({
      client: null,
      grant: null,
      callback: TEST_CALLBACK,
      callbackUsable: true,
    });

    expect(await authorize()).toBe('connected');
    expect(await googleConnected(db)).toBe(true);
    const [refreshToken] = [...google.oauth.grants.keys()];
    const secrets = [FAKE_OAUTH_CLIENT.secret, refreshToken!];
    const [row] = await db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, GOOGLE_KEY));
    const stored = JSON.stringify(row!.value);
    expect(stored).toContain('"clientSecret":"v1.');
    expect(stored).toContain('"refreshToken":"v1.');
    expect(stored).toContain('"pending":null');
    for (const secret of secrets) expect(stored).not.toContain(secret);
    // Nothing the settings page loads holds either secret.
    const auth = await googleAuthSettings(db, TEST_ORIGIN);
    expect(auth).toMatchObject({
      client: { clientId: FAKE_OAUTH_CLIENT.id, secretTail: '9z8y' },
      grant: {
        email: 'owner@example.com',
        connectedByName: 'Owner',
        searchConsole: true,
        analytics: true,
        lostAt: null,
        likelyTesting: false,
      },
    });
    const shown = JSON.stringify([auth, await gscSettings(db)]);
    expect(shown).not.toContain('v1.');
    for (const secret of secrets) expect(shown).not.toContain(secret);
    expect(await audits()).toEqual(['insights.google_client_save', 'insights.google_connect']);
    const entries = await db
      .select({ details: schema.auditLog.details })
      .from(schema.auditLog)
      .orderBy(schema.auditLog.id);
    expect(entries.map((entry) => entry.details)).toEqual([
      { clientId: FAKE_OAUTH_CLIENT.id, secret: '…9z8y' },
      { email: 'owner@example.com', scopes: ['webmasters.readonly', 'analytics.readonly'] },
    ]);
  });

  it('finishes only the authorization the same admin started, once and in time', async () => {
    await saveGoogleClient(
      db,
      { clientId: FAKE_OAUTH_CLIENT.id, clientSecret: FAKE_OAUTH_CLIENT.secret },
      admin,
      services(),
    );
    const begin = () =>
      beginGoogleAuthorization(db, owner(), TEST_ORIGIN, { ...services(), now: NOW });
    const finish = (
      input: { state: string | null; code: string | null; error: string | null },
      user = owner(),
      now = NOW,
    ) => completeGoogleAuthorization(db, input, user, admin, { ...services(), now });
    const storedRow = async () =>
      JSON.stringify(
        (
          await db
            .select({ value: schema.settings.value })
            .from(schema.settings)
            .where(eq(schema.settings.key, GOOGLE_KEY))
        )[0]!.value,
      );

    // What Google's "web server" flow documents, with offline access and PKCE.
    const address = new URL(await begin());
    expect(`${address.origin}${address.pathname}`).toBe(endpoints.auth);
    const asked = Object.fromEntries(address.searchParams);
    expect(asked).toMatchObject({
      client_id: FAKE_OAUTH_CLIENT.id,
      redirect_uri: TEST_CALLBACK,
      response_type: 'code',
      scope: `openid email ${GOOGLE_SCOPES.searchConsole} ${GOOGLE_SCOPES.analytics}`,
      access_type: 'offline',
      prompt: 'consent select_account',
      code_challenge_method: 'S256',
    });
    expect(asked.state).toMatch(/^[\w-]{40,}$/);
    expect(asked.code_challenge).toMatch(/^[\w-]{43}$/);
    // Neither the mark nor the verifier is stored in the clear.
    expect(await storedRow()).not.toContain(asked.state);
    expect(await storedRow()).toContain('"verifier":"v1.');

    const back = consentAt(google.oauth, address.href);
    expect(back.state).toBe(asked.state);
    // Another mark, another admin: nothing happens, and the right one can still finish.
    expect(await finish({ ...back, state: 'x'.repeat(43) })).toBe('state_mismatch');
    expect(await finish({ ...back, state: null })).toBe('state_mismatch');
    expect(await finish(back, { id: randomUUID(), displayName: 'Other' })).toBe('state_mismatch');
    expect(await storedRow()).toContain('"stateHash"');
    // Too late: used up, and not exchanged.
    expect(await finish(back, owner(), new Date(NOW.getTime() + GOOGLE_PENDING_MS))).toBe(
      'state_mismatch',
    );
    expect(await finish(back)).toBe('state_mismatch');
    expect(google.oauth.requests.code).toBe(0);
    expect(await googleConnected(db)).toBe(false);

    // Starting again replaces what was started: only the latest can be finished, and once.
    const first = consentAt(google.oauth, await begin());
    const second = consentAt(google.oauth, await begin());
    expect(await finish(first)).toBe('state_mismatch');
    expect(await finish(second)).toBe('connected');
    expect(await finish(second)).toBe('state_mismatch');
    expect(google.oauth.requests.code).toBe(1);
    // The stand-in checks the verifier like Google: the code was exchanged with the right one.
    const other = consentAt(google.oauth, await begin());
    expect(
      google.oauth.token(
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: other.code!,
          client_id: FAKE_OAUTH_CLIENT.id,
          client_secret: FAKE_OAUTH_CLIENT.secret,
          redirect_uri: TEST_CALLBACK,
          code_verifier: 'not the verifier',
        }).toString(),
      ).status,
    ).toBe(400);

    // "Cancel" at Google: the authorization there was before stays.
    google.oauth.consent.deny = true;
    expect(await finish(consentAt(google.oauth, await begin()))).toBe('denied');
    expect((await googleAuthSettings(db, TEST_ORIGIN)).grant?.email).toBe('owner@example.com');
    google.oauth.consent.deny = false;

    // Neither permission ticked: nothing is stored, and nothing is left behind at Google.
    google.oauth.consent.scopes = [];
    const grants = google.oauth.grants.size;
    expect(await finish(consentAt(google.oauth, await begin()))).toBe('no_scopes');
    expect(google.oauth.grants.size).toBe(grants);
    expect((await googleAuthSettings(db, TEST_ORIGIN)).grant?.email).toBe('owner@example.com');

    // Another account, one permission: it takes over, and the page can say what is missing.
    google.oauth.consent = {
      email: 'analyst@example.com',
      scopes: [GOOGLE_SCOPES.analytics],
      deny: false,
    };
    expect(await finish(consentAt(google.oauth, await begin()))).toBe('connected');
    expect((await googleAuthSettings(db, TEST_ORIGIN)).grant).toMatchObject({
      email: 'analyst@example.com',
      searchConsole: false,
      analytics: true,
    });
    expect(await testGsc(db, services())).toEqual({ ok: false, error: 'scope_missing' });
    const [latest] = await db
      .select({ details: schema.auditLog.details })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'insights.google_connect'))
      .orderBy(sql`${schema.auditLog.id} desc`)
      .limit(1);
    expect(latest!.details).toEqual({
      email: 'analyst@example.com',
      scopes: ['analytics.readonly'],
      before: 'owner@example.com',
    });

    // The client replaced while the browser is at Google: that authorization is not finished.
    const late = consentAt(google.oauth, await begin());
    await saveGoogleClient(
      db,
      { clientId: FAKE_OAUTH_CLIENT.id, clientSecret: 'a-secret-google-does-not-know' },
      admin,
      services(),
    );
    expect(await finish(late)).toBe('state_mismatch');
    expect(await googleConnected(db)).toBe(false);
    // And Google refuses a client secret it does not know.
    expect(await finish(consentAt(google.oauth, await begin()))).toBe('client_rejected');
    expect(await googleConnected(db)).toBe(false);
  });

  it('revokes the authorization at Google when it is disconnected or the client goes', async () => {
    await setUp();
    await sync();
    const rows = await count(schema.gscDaily);
    expect(google.oauth.grants.size).toBe(1);
    await disconnectGoogle(db, admin, services());
    expect(google.oauth.grants.size).toBe(0);
    expect(await googleAuthSettings(db, TEST_ORIGIN)).toMatchObject({
      client: { clientId: FAKE_OAUTH_CLIENT.id },
      grant: null,
    });
    // What was brought back stays; nothing is synced and the source leaves the system status.
    expect(await count(schema.gscDaily)).toBe(rows);
    expect(await count(s)).toBe(0);
    expect(await sync()).toEqual({ status: 'skipped' });
    // Nothing to disconnect: nothing is done.
    await disconnectGoogle(db, admin, services());

    await setUp();
    // Google does not answer: the refresh token is deleted here all the same.
    google.failures.set('/revoke', { status: 503 });
    await removeGoogleClient(db, admin, services());
    expect(await googleAuthSettings(db, TEST_ORIGIN)).toMatchObject({ client: null, grant: null });
    google.failures.clear();
    await removeGoogleClient(db, admin, services());

    // Another client ends the authorization given to the one before.
    await setUp();
    expect(google.oauth.grants.size).toBe(2);
    await saveGoogleClient(
      db,
      { clientId: FAKE_OAUTH_CLIENT.id, clientSecret: FAKE_OAUTH_CLIENT.secret },
      admin,
      services(),
    );
    expect(google.oauth.grants.size).toBe(1);
    expect(await googleConnected(db)).toBe(false);
    const actions = await audits();
    expect(actions.filter((action) => action.startsWith('insights.google_'))).toEqual([
      'insights.google_client_save',
      'insights.google_connect',
      'insights.google_disconnect',
      'insights.google_connect',
      'insights.google_client_remove',
      'insights.google_client_save',
      'insights.google_connect',
      'insights.google_client_save',
    ]);
    const details = JSON.stringify(
      await db.select({ details: schema.auditLog.details }).from(schema.auditLog),
    );
    expect(details).toContain('"revoked":true');
    expect(details).toContain('"revoked":false');
    expect(details).not.toContain(FAKE_OAUTH_CLIENT.secret);
  });

  it('drops a service account key an earlier build stored, and nothing else (migration 0006)', async () => {
    const migrate = async () => {
      const file = await readFile(
        join(migrations, 'insights', '0006_google_account_authorization.sql'),
        'utf8',
      );
      for (const statement of file.split('--> statement-breakpoint')) {
        await db.execute(sql.raw(statement));
      }
    };
    await setUp();
    await sync();
    const rows = await count(schema.gscDaily);
    // An authorization is not touched.
    await migrate();
    expect(await googleConnected(db)).toBe(true);
    expect((await gscSettings(db)).property).toBe(PROPERTY);
    expect(await count(s)).toBe(1);

    // What the builds before docs/adr/0064 stored under the same key.
    await db
      .update(schema.settings)
      .set({
        value: {
          clientEmail: 'dashboards@example-project.iam.gserviceaccount.com',
          projectId: 'example-project',
          keyIdTail: 'beef',
          secret: 'v1.old.old.old',
          savedAt: '2026-12-24T10:00:00.000Z',
        },
      })
      .where(eq(schema.settings.key, GOOGLE_KEY));
    // The code of today reads it as nothing at all.
    expect(await googleAuthSettings(db, TEST_ORIGIN)).toMatchObject({ client: null, grant: null });
    await migrate();
    expect(
      await db.select().from(schema.settings).where(eq(schema.settings.key, GOOGLE_KEY)),
    ).toEqual([]);
    expect(await count(s)).toBe(0);
    expect(await gscSettings(db)).toMatchObject({ testedAt: null, testError: null });
    expect((await dataSourcesCheck(db, NOW)).reasons).toEqual(['not_configured']);
    expect(await sync()).toEqual({ status: 'skipped' });
    // What was brought back stays, and a new authorization carries on with the same property.
    expect(await count(schema.gscDaily)).toBe(rows);
    expect(await authorize()).toBe('connected');
    await resumeGoogleSources(db, jobs, services());
    expect(await gscSettings(db)).toMatchObject({ property: PROPERTY, testError: null });
    expect(await sync()).toMatchObject({ status: 'done' });
    expect(await count(schema.gscDaily)).toBe(rows);
  });

  it('stops asking once Google takes the authorization back, and carries on after a new one', async () => {
    await setUp();
    await sync();
    const rows = await count(schema.gscDaily);
    // Revoked in the account's Google settings, or after seven days of an app in testing.
    google.oauth.revokeAll();
    expect(await sync()).toEqual({ status: 'failed', error: 'grant_revoked' });
    const refreshes = google.oauth.requests.refresh;
    let check = await dataSourcesCheck(db, new Date());
    expect(check).toMatchObject({ status: 'warn', reasons: ['sync_failed'] });
    expect(check.sources[0]).toMatchObject({ key: 'gsc', error: 'grant_revoked' });
    // The dead refresh token is not offered to Google again, by a sync or by a test.
    expect(await sync()).toEqual({ status: 'failed', error: 'grant_revoked' });
    expect(await testGsc(db, services())).toEqual({ ok: false, error: 'grant_revoked' });
    expect(google.oauth.requests.refresh).toBe(refreshes);
    expect((await googleAuthSettings(db, TEST_ORIGIN)).grant).toMatchObject({
      email: 'owner@example.com',
      lostAt: expect.any(String) as string,
      likelyTesting: false,
    });
    // The panels keep showing what there is.
    const shown = await searchPerformance(db, { days: 28, country: '', now: NOW });
    expect(shown.totals.clicks).toBe(25 * 18);
    expect(shown.standing).toMatchObject({ dataThrough: FINAL, error: 'grant_revoked' });

    // Any admin authorizes again: tested at once, the property kept, the sync picked up.
    expect(await authorize({ id: admin.id, displayName: 'Second admin' })).toBe('connected');
    await resumeGoogleSources(db, jobs, services());
    expect(jobs.sent).toBe(1);
    expect(await gscSettings(db)).toMatchObject({ property: PROPERTY, testError: null });
    google.calls = [];
    expect(await sync()).toMatchObject({ status: 'done' });
    // Not from the start: the latest days only, and what was there is kept.
    expect(google.asked('/searchAnalytics/query')[0]!.body).toMatchObject({
      startDate: daysBefore(TODAY, GSC_LIMITS.refreshDays - 1),
      endDate: TODAY,
    });
    expect(await count(schema.gscDaily)).toBe(rows);
    check = await dataSourcesCheck(db, new Date());
    expect(check).toMatchObject({ status: 'ok', reasons: [] });
    expect((await googleAuthSettings(db, TEST_ORIGIN)).grant).toMatchObject({
      connectedByName: 'Second admin',
      lostAt: null,
    });

    // Lost a week after it was given: the page says the OAuth app is probably still in testing.
    await db
      .update(schema.settings)
      .set({
        value: sql`jsonb_set(${schema.settings.value}, '{grant,connectedAt}', ${JSON.stringify(
          new Date(Date.now() - 7 * 86_400_000).toISOString(),
        )}::jsonb)`,
      })
      .where(eq(schema.settings.key, GOOGLE_KEY));
    forgetGoogleTokens();
    google.oauth.revokeAll();
    expect(await sync()).toEqual({ status: 'failed', error: 'grant_revoked' });
    expect((await googleAuthSettings(db, TEST_ORIGIN)).grant?.likelyTesting).toBe(true);
    // Without a property that passed its test there is nothing to pick up.
    google.oauth.consent.scopes = [GOOGLE_SCOPES.analytics];
    expect(await authorize()).toBe('connected');
    jobs.sent = 0;
    await resumeGoogleSources(db, jobs, services());
    expect(jobs.sent).toBe(0);
  });

  it('tests the connection, lists the properties and syncs only after one is chosen', async () => {
    await expect(testGsc(db, services())).rejects.toBeInstanceOf(GscError);
    expect(await authorize()).toBe('connected');
    await expect(chooseGscProperty(db, PROPERTY, admin)).rejects.toMatchObject({
      code: 'not_tested',
    });
    await expect(requestGscSync(db, jobs, admin)).rejects.toMatchObject({
      code: 'not_configured',
    });
    expect(await sync()).toEqual({ status: 'skipped' });
    expect((await dataSourcesCheck(db, NOW)).reasons).toEqual(['not_configured']);

    // Google refuses: the reason is kept for the page, nothing else changes.
    google.failures.set('/webmasters/v3/sites', { status: 403 });
    expect(await testGsc(db, services())).toEqual({ ok: false, error: 'permission_denied' });
    expect(await gscSettings(db)).toMatchObject({
      testedAt: null,
      testError: 'permission_denied',
      properties: [],
    });
    google.failures.clear();

    const test = await testGsc(db, services());
    // The unverified property is not offered.
    expect(test).toEqual({
      ok: true,
      propertyLost: false,
      properties: [
        { siteUrl: PROPERTY, permissionLevel: 'siteRestrictedUser' },
        { siteUrl: 'sc-domain:example.org', permissionLevel: 'siteFullUser' },
      ],
    });
    // One access token for both tests.
    expect(google.oauth.requests.refresh).toBe(1);
    await expect(chooseGscProperty(db, 'https://other.example/', admin)).rejects.toMatchObject({
      code: 'unknown_property',
    });
    expect(await chooseGscProperty(db, PROPERTY, admin)).toBe(true);
    expect(await chooseGscProperty(db, PROPERTY, admin)).toBe(false);
    const settings = await gscSettings(db);
    expect(settings).toMatchObject({ property: PROPERTY, testError: null });
    expect(settings.sync).toMatchObject({ status: 'idle', lastSuccessAt: null, error: null });

    await requestGscSync(db, jobs, admin);
    expect(jobs.sent).toBe(1);
    expect((await gscSettings(db)).sync!.status).toBe('queued');
    jobs.refuse = true;
    await expect(requestGscSync(db, jobs, admin)).rejects.toMatchObject({ code: 'sync_pending' });
    expect(await audits()).toEqual([
      'insights.google_client_save',
      'insights.google_connect',
      'insights.gsc_property',
      'insights.gsc_sync',
    ]);

    // Configured and never synced: fine at first, late after 60 hours.
    const [state] = await db.select({ at: s.configuredAt }).from(s);
    const after = (hours: number) => new Date(state!.at.getTime() + hours * 3600_000);
    expect(await dataSourcesCheck(db, after(59))).toMatchObject({ status: 'ok', reasons: [] });
    expect(await dataSourcesCheck(db, after(61))).toMatchObject({
      status: 'warn',
      reasons: ['sync_late'],
      sources: [{ key: 'gsc', status: 'warn', lastSuccessAt: null }],
    });
  });

  it('brings back 90 days first, then the latest 10, and what the panels need', async () => {
    await setUp();
    const first = await sync();
    const finalDays = GSC_LIMITS.backfillDays - 3;
    expect(first).toMatchObject({
      status: 'done',
      details: {
        property: PROPERTY,
        country: '',
        dataThrough: FINAL,
        days: finalDays,
        sitemaps: 1,
        inspection: 'ok',
      },
    });
    const queries = google.asked('/searchAnalytics/query').map((call) => call.body!);
    // Final web search data only, asked the documented way.
    expect(queries[0]).toEqual({
      startDate: daysBefore(TODAY, GSC_LIMITS.backfillDays - 1),
      endDate: TODAY,
      dimensions: ['date'],
      type: 'web',
      dataState: 'final',
      rowLimit: 100,
    });
    expect(queries[1]).toEqual({
      startDate: daysBefore(TODAY, GSC_LIMITS.backfillDays - 1),
      endDate: daysBefore(TODAY, GSC_LIMITS.backfillDays - 1),
      dimensions: ['country', 'device'],
      type: 'web',
      dataState: 'final',
      rowLimit: 1000,
    });
    // One list of days, three questions a day, one snapshot of queries with their pages.
    expect(queries).toHaveLength(1 + finalDays * 3 + 1);
    expect(queries.at(-1)).toMatchObject({
      startDate: daysBefore(FINAL, 27),
      endDate: FINAL,
      dimensions: ['query', 'page'],
      rowLimit: 25_000,
    });
    expect(google.asked('/searchAnalytics/query')[0]!.path).toBe(
      '/webmasters/v3/sites/https://www.example.com//searchAnalytics/query',
    );
    // On the wire the property is one encoded segment of the path.
    expect(google.asked('/searchAnalytics/query')[0]!.raw).toBe(
      '/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/searchAnalytics/query',
    );
    expect(google.asked('/sitemaps')[0]!.raw).toBe(
      '/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/sitemaps',
    );
    // One token serves the whole sync: the connection test already fetched it.
    expect(google.oauth.requests.refresh).toBe(1);
    expect(await count(schema.gscDaily)).toBe(finalDays * 4);
    expect(await count(schema.gscQueriesDaily)).toBe(finalDays * 4);
    expect(await count(schema.gscPagesDaily)).toBe(finalDays * 2);
    expect(await count(schema.gscQueryPages)).toBe(3);
    const [day] = await db
      .select()
      .from(schema.gscDaily)
      .where(sql`${schema.gscDaily.day} = ${FINAL} and ${schema.gscDaily.country} = 'ZZ'`);
    expect(day).toMatchObject({ device: 'tablet', clicks: 1, impressions: 10, positionSum: 200 });
    // The page the sitemap lists has its language; an address it does not list has none.
    const pages = await db
      .select({ page: schema.gscPagesDaily.page, locale: schema.gscPagesDaily.locale })
      .from(schema.gscPagesDaily)
      .where(eq(schema.gscPagesDaily.day, FINAL))
      .orderBy(schema.gscPagesDaily.page);
    expect(pages).toEqual([
      { page: home, locale: 'en' },
      { page: 'https://www.example.com/old', locale: null },
    ]);
    const check = await dataSourcesCheck(db, new Date());
    expect(check).toMatchObject({ status: 'ok', reasons: [] });
    expect(check.sources[0]).toMatchObject({ key: 'gsc', status: 'ok', error: null });

    // The next day: ten days again, replacing what is there.
    google.calls = [];
    const second = await sync();
    expect(second).toMatchObject({ status: 'done', details: { days: 7, dataThrough: FINAL } });
    expect(google.asked('/searchAnalytics/query')[0]!.body).toMatchObject({
      startDate: daysBefore(TODAY, GSC_LIMITS.refreshDays - 1),
      endDate: TODAY,
    });
    expect(await count(schema.gscDaily)).toBe(finalDays * 4);
    expect(google.oauth.requests.refresh).toBe(1);
  });

  it('keeps queries and pages for the default country too, and starts over when it changes', async () => {
    await setUp();
    await sync();
    await setCountry('US');
    google.calls = [];
    const result = await sync();
    const finalDays = GSC_LIMITS.backfillDays - 3;
    // Another default country: 90 days again, five questions a day, two snapshots.
    expect(result).toMatchObject({ status: 'done', details: { country: 'US', days: finalDays } });
    const queries = google.asked('/searchAnalytics/query').map((call) => call.body!);
    expect(queries).toHaveLength(1 + finalDays * 5 + 2);
    expect(queries[4]).toMatchObject({
      dimensions: ['query'],
      dimensionFilterGroups: [
        { filters: [{ dimension: 'country', operator: 'equals', expression: 'usa' }] },
      ],
    });
    expect(await count(schema.gscQueriesDaily)).toBe(finalDays * 6);
    expect(await count(schema.gscPagesDaily)).toBe(finalDays * 3);

    const all = await searchPerformance(db, { days: 7, country: '', now: NOW });
    // Four of the seven days have final data: 18 clicks and 360 impressions each; the
    // position is weighted by impressions.
    expect(all.totals).toEqual({
      clicks: 72,
      impressions: 1440,
      ctr: 0.05,
      position: (200 * 4 + 100 * 8 + 50 * 10 + 10 * 20) / 360,
    });
    expect(all.daily.map((d) => d.clicks)).toEqual([18, 18, 18, 18, null, null, null]);
    expect(all.daily.at(-1)!.day).toBe(TODAY);
    expect(all.standing).toMatchObject({ configured: true, dataThrough: FINAL, error: null });
    expect(all.countries).toEqual(['DE', 'US', 'ZZ']);
    expect(all.byCountry.map((row) => `${row.country} ${row.clicks}`)).toEqual([
      'US 60',
      'DE 8',
      'ZZ 4',
    ]);
    expect(all.devices.map((row) => `${row.device} ${row.clicks}`)).toEqual([
      'desktop 48',
      'mobile 20',
      'tablet 4',
    ]);
    expect(all.queries!.map((row) => `${row.query} ${row.clicks} ${row.impressions}`)).toEqual([
      'pump guide 32 600',
      'industrial valve 4 480',
      'acme pumps 0 800',
      'cheap valve 0 4',
    ]);
    expect(all.pages!.map((row) => `${row.page} ${row.clicks}`)).toEqual([
      `${home} 36`,
      'https://www.example.com/old 4',
    ]);
    expect(all.languages!.map((row) => `${row.locale} ${row.clicks}`)).toEqual(['en 36', 'null 4']);

    const us = await searchPerformance(db, { days: 7, country: 'US', now: NOW });
    expect(us.totals).toMatchObject({ clicks: 60, impressions: 1200 });
    expect(us.devices.map((row) => row.device)).toEqual(['desktop', 'mobile']);
    expect(us.queries!.map((row) => `${row.query} ${row.clicks}`)).toEqual([
      'pump guide 24',
      'industrial valve 0',
    ]);
    expect(us.pages!.map((row) => row.clicks)).toEqual([24]);
    // Any other country has totals only.
    const de = await searchPerformance(db, { days: 7, country: 'DE', now: NOW });
    expect(de.totals).toMatchObject({ clicks: 8, impressions: 200, position: 10 });
    expect(de.queries).toBeNull();
    expect(de.pages).toBeNull();
    expect(de.languages).toBeNull();
    expect(
      (await opportunities(db, { days: 7, country: 'DE', brandTerms: [], now: NOW })).available,
    ).toBe(false);
  });

  it('gives the dashboard card the totals of the panel, for all countries and for one', async () => {
    // Nothing set up: no numbers, and the card says why (docs/adr/0061).
    const off = await searchSummary(db, { days: 28, country: '', now: NOW });
    expect(off).toMatchObject({ hasData: false, standing: { configured: false } });
    expect(off.totals).toEqual({ clicks: 0, impressions: 0, ctr: null, position: null });
    await setUp();
    // Set up and waiting for the first sync.
    expect(await searchSummary(db, { days: 28, country: '', now: NOW })).toMatchObject({
      hasData: false,
      standing: { configured: true, lastSuccessAt: null },
    });
    await sync();
    for (const days of [7, 28, 90] as const) {
      for (const country of ['', 'US', 'DE', 'JP']) {
        const panel = await searchPerformance(db, { days, country, now: NOW });
        const card = await searchSummary(db, { days, country, now: NOW });
        expect(card.totals).toEqual(panel.totals);
        expect(card.standing).toEqual(panel.standing);
        expect(card.country).toBe(country);
        expect(card.hasData).toBe(panel.daily.some((day) => day.clicks !== null));
      }
    }
    // A country without rows has nothing to show, like its panel.
    expect((await searchSummary(db, { days: 28, country: 'JP', now: NOW })).hasData).toBe(false);
    expect((await searchSummary(db, { days: 28, country: '', now: NOW })).totals.clicks).toBe(
      25 * 18,
    );
    // One statement for the sums beside those of the standing, whatever is stored.
    const queries = await recordQueries(() =>
      searchSummary(db, { days: 28, country: 'US', now: NOW }),
    );
    expect(queries.length).toBeLessThanOrEqual(5);
  });

  it('lists opportunities by the fixed rule, without brand terms, with their page', async () => {
    await setUp();
    await sync();
    const month = await opportunities(db, {
      days: 28,
      country: '',
      brandTerms: ['Acme'],
      now: NOW,
    });
    // 25 days of final data in the range. "pump guide" ranks third, "acme pumps" names the
    // brand, "cheap valve" is shown too rarely.
    expect(month).toMatchObject({ available: true, minImpressions: 100, total: 1 });
    expect(month.listed).toEqual([
      {
        query: 'industrial valve',
        page: home,
        clicks: 25,
        impressions: 3000,
        ctr: 25 / 3000,
        position: 12,
      },
    ]);
    // Without the brand term the branded query qualifies as well, ahead by impressions.
    const open = await opportunities(db, { days: 28, country: '', brandTerms: [], now: NOW });
    expect(open.listed.map((row) => row.query)).toEqual(['acme pumps', 'industrial valve']);
    expect(open.listed[0]!.page).toBeNull();
    // Seven days ask for 50 impressions.
    expect(
      await opportunities(db, { days: 7, country: '', brandTerms: ['Acme'], now: NOW }),
    ).toMatchObject({ minImpressions: 50, total: 1 });
    // A click-through rate of 3% or more is no opportunity.
    await db
      .update(schema.gscQueriesDaily)
      .set({ clicks: 4 })
      .where(eq(schema.gscQueriesDaily.query, 'industrial valve'));
    expect(
      (await opportunities(db, { days: 28, country: '', brandTerms: ['Acme'], now: NOW })).total,
    ).toBe(0);
  });

  it('reads the sitemaps and inspects the addresses of the sitemap in turn', async () => {
    await setUp();
    const contact = home.replace(/about$/, 'contact');
    google.inspections.set(contact, {
      verdict: 'NEUTRAL',
      coverageState: 'Excluded by ‘noindex’ tag',
      robotsTxtState: 'ALLOWED',
      indexingState: 'BLOCKED_BY_META_TAG',
      pageFetchState: 'SUCCESSFUL',
    });
    await sync();
    const report = await indexingReport(db);
    expect(report.sitemaps).toEqual([
      {
        path: 'https://www.example.com/sitemap.xml',
        type: 'sitemap',
        isIndex: true,
        isPending: false,
        lastSubmittedAt: new Date('2026-12-01T08:00:00.000Z'),
        lastDownloadedAt: new Date('2026-12-23T08:00:00.000Z'),
        warnings: 1,
        errors: 0,
        submitted: 42,
      },
    ]);
    expect(google.asked('/index:inspect')[0]!.body).toEqual({
      inspectionUrl: google.inspected[0],
      siteUrl: PROPERTY,
      languageCode: 'en-US',
    });
    expect(report.addresses).toBe(google.inspected.length);
    expect(report).toMatchObject({
      indexed: report.addresses - 1,
      notIndexed: 1,
      unchecked: 0,
      inspection: null,
      reasons: [{ reason: 'noindex', count: 1 }],
    });
    expect(report.listed).toMatchObject([
      { url: contact, locale: 'en', reason: 'noindex', coverageState: 'Excluded by ‘noindex’ tag' },
    ]);

    // An address the sitemap no longer lists loses its row; a new one waits for its turn.
    await db.insert(schema.gscInspections).values({
      url: 'https://www.example.com/en/gone',
      path: '/en/gone',
      locale: 'en',
      verdict: 'PASS',
    });
    await db
      .update(schema.gscInspections)
      .set({ verdict: null, inspectedAt: null })
      .where(eq(schema.gscInspections.url, home));
    // Google's quota is used up: the round ends, the sync still counts as done.
    google.failures.set('/v1/urlInspection', {
      status: 429,
      body: { error: { status: 'RESOURCE_EXHAUSTED' } },
    });
    expect(await sync()).toMatchObject({
      status: 'done',
      details: { inspected: 0, inspection: 'quota' },
    });
    const after = await indexingReport(db);
    expect(after).toMatchObject({ unchecked: 1, inspection: 'quota', addresses: report.addresses });
    google.failures.clear();

    // A property the frontend is not in: nothing is inspected and the panel says so.
    await db
      .update(schema.settings)
      .set({
        value: sql`jsonb_set(${schema.settings.value}, '{property}', '"sc-domain:example.org"')`,
      })
      .where(eq(schema.settings.key, 'insights.gsc'));
    google.inspected = [];
    expect(await sync()).toMatchObject({
      status: 'done',
      details: { inspected: 0, inspection: 'outside_property' },
    });
    expect(google.inspected).toEqual([]);
    expect((await indexingReport(db)).inspection).toBe('outside_property');
  });

  it('records a failure, warns in the system status and keeps showing what it has', async () => {
    await setUp();
    await sync();
    // Google is down: the queue is asked to try again.
    google.failures.set('/webmasters/v3/sites/', { status: 503 });
    await expect(sync()).rejects.toBeInstanceOf(GscSyncFailed);
    let check = await dataSourcesCheck(db, new Date());
    expect(check).toMatchObject({ status: 'warn', reasons: ['sync_failed'] });
    expect(check.sources[0]).toMatchObject({ key: 'gsc', error: 'google_unavailable' });
    expect(check.sources[0]!.lastSuccessAt).not.toBeNull();
    const shown = await searchPerformance(db, { days: 28, country: '', now: NOW });
    expect(shown.totals.clicks).toBe(25 * 18);
    expect(shown.standing).toMatchObject({ dataThrough: FINAL, error: 'google_unavailable' });
    expect((await gscSettings(db)).sync).toMatchObject({
      status: 'idle',
      error: 'google_unavailable',
    });

    // The account was taken off the property: trying again would not help.
    google.failures.set('/webmasters/v3/sites/', { status: 403 });
    expect(await sync()).toEqual({ status: 'failed', error: 'permission_denied' });
    // Google no longer knows the OAuth client.
    forgetGoogleTokens();
    google.failures.clear();
    google.failures.set('/token', { status: 401, body: { error: 'invalid_client' } });
    expect(await sync()).toEqual({ status: 'failed', error: 'client_rejected' });
    // The stored secrets cannot be decrypted with another ENCRYPTION_KEY.
    google.failures.clear();
    const other = parseEncryptionKey(Buffer.alloc(32, 9).toString('base64'));
    expect(
      await runGscSync({
        db,
        encryptionKey: other,
        endpoints,
        registry,
        storage,
        origin: undefined,
        fetch: google.fetch,
        now: NOW,
      }),
    ).toEqual({ status: 'failed', error: 'credentials_unreadable' });

    // The next sync that works clears the warning.
    expect(await sync()).toMatchObject({ status: 'done' });
    check = await dataSourcesCheck(db, new Date());
    expect(check).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('clears the data for another property, keeps it when the authorization goes, and drops old days', async () => {
    await setUp();
    await sync();
    const rows = await count(schema.gscDaily);
    expect(rows).toBeGreaterThan(0);

    // A new authorization has to pass the test before anything is synced with it.
    expect(await authorize()).toBe('connected');
    expect(await sync()).toEqual({ status: 'skipped' });
    expect((await dataSourcesCheck(db, NOW)).reasons).toEqual(['not_configured']);
    await testGsc(db, services());
    expect((await gscSettings(db)).property).toBe(PROPERTY);

    // Disconnected: the data stays, the source leaves the system status.
    await disconnectGoogle(db, admin, services());
    expect(await count(schema.gscDaily)).toBe(rows);
    expect(await count(s)).toBe(0);
    expect((await dataSourcesCheck(db, NOW)).reasons).toEqual(['not_configured']);
    const kept = await searchPerformance(db, { days: 28, country: '', now: NOW });
    expect(kept.totals.clicks).toBe(25 * 18);
    expect(kept.standing.configured).toBe(false);
    // The sync's record is gone; the data itself says how far it reaches.
    expect(kept.standing.dataThrough).toBe(FINAL);
    expect(await sync()).toEqual({ status: 'skipped' });

    // Another property is another site: its data starts empty.
    expect(await authorize()).toBe('connected');
    await testGsc(db, services());
    // The property kept from before passes the test: the source is back as it was.
    expect(await count(s)).toBe(1);
    expect(await chooseGscProperty(db, PROPERTY, admin)).toBe(false);
    expect(await count(schema.gscDaily)).toBe(rows);
    expect(await chooseGscProperty(db, 'sc-domain:example.org', admin)).toBe(true);
    for (const table of [
      schema.gscDaily,
      schema.gscQueriesDaily,
      schema.gscPagesDaily,
      schema.gscQueryPages,
      schema.gscSitemaps,
      schema.gscInspections,
    ]) {
      expect(await count(table)).toBe(0);
    }
    // A property the test no longer lists is dropped, which stops the sync.
    google.sites = google.sites.slice(0, 1);
    expect(await testGsc(db, services())).toMatchObject({ ok: true, propertyLost: true });
    expect((await gscSettings(db)).property).toBeNull();
    expect(await count(s)).toBe(0);

    // The clean-up keeps 490 days.
    const old = daysBefore(TODAY, GSC_LIMITS.keepDays + 1);
    const edge = daysBefore(TODAY, GSC_LIMITS.keepDays);
    for (const day of [old, edge]) {
      await db.insert(schema.gscDaily).values({
        day,
        country: 'US',
        device: 'desktop',
        clicks: 1,
        impressions: 1,
        positionSum: 1,
      });
      await db.insert(schema.gscQueriesDaily).values({
        day,
        country: '',
        query: 'q',
        clicks: 1,
        impressions: 1,
        positionSum: 1,
      });
      await db.insert(schema.gscPagesDaily).values({
        day,
        country: '',
        page: 'https://www.example.com/',
        clicks: 1,
        impressions: 1,
        positionSum: 1,
      });
    }
    expect(await cleanupGscData(db, NOW)).toEqual({ gscDays: 1 });
    for (const table of [schema.gscDaily, schema.gscQueriesDaily, schema.gscPagesDaily]) {
      expect(await count(table)).toBe(1);
    }
    expect(GSC_SOURCE).toBe('gsc');
  });
  it('picks up where the sync before stopped, up to 90 days back', async () => {
    await setUp();
    await sync();
    const asked = async (now: Date, final: string, backfill = false) => {
      google.calls = [];
      google.final = final;
      const result = await runGscSync({
        db,
        encryptionKey,
        endpoints,
        registry,
        storage,
        origin: 'https://cms.example.com',
        fetch: google.fetch,
        now,
        backfill,
      });
      expect(result.status).toBe('done');
      return google.asked('/searchAnalytics/query')[0]!.body as { startDate: string };
    };
    // The worker was down for three weeks: the days in between are asked for, not just ten.
    const later = new Date(NOW.getTime() + 21 * 24 * 3600_000);
    const laterDay = daysBefore(TODAY, -21);
    const first = await asked(later, daysBefore(laterDay, 3));
    expect(first).toMatchObject({ startDate: daysBefore(laterDay, 29), endDate: laterDay });
    expect(first.startDate <= TODAY).toBe(true);
    // No day between the two syncs is missing.
    const days = (
      await db
        .selectDistinct({ day: schema.gscDaily.day })
        .from(schema.gscDaily)
        .orderBy(schema.gscDaily.day)
    ).map((row) => row.day);
    expect(days.at(-1)).toBe(daysBefore(laterDay, 3));
    for (let i = 1; i < days.length; i += 1) expect(daysBefore(days[i]!, 1)).toBe(days[i - 1]);
    // The day after: ten days again.
    const next = daysBefore(laterDay, -1);
    expect(
      await asked(new Date(later.getTime() + 24 * 3600_000), daysBefore(next, 3)),
    ).toMatchObject({ startDate: daysBefore(next, GSC_LIMITS.refreshDays - 1) });
    // Half a year without a sync: no more than the backfill.
    const muchLater = new Date(NOW.getTime() + 200 * 24 * 3600_000);
    const muchLaterDay = daysBefore(TODAY, -200);
    expect(await asked(muchLater, daysBefore(muchLaterDay, 3))).toMatchObject({
      startDate: daysBefore(muchLaterDay, GSC_LIMITS.backfillDays - 1),
    });
    // "Fetch the latest 90 days again" does so whatever the sync before covered.
    expect(await asked(muchLater, daysBefore(muchLaterDay, 3))).toMatchObject({
      startDate: daysBefore(muchLaterDay, GSC_LIMITS.refreshDays - 1),
    });
    expect(await asked(muchLater, daysBefore(muchLaterDay, 3), true)).toMatchObject({
      startDate: daysBefore(muchLaterDay, GSC_LIMITS.backfillDays - 1),
    });
  });

  it('hands the backfill to the queue for admins, audited, and not twice', async () => {
    const sent: unknown[] = [];
    const queue = {
      refuse: false,
      send: async (_name: string, data: unknown) => {
        if (queue.refuse) return null;
        sent.push(data);
        return 'job';
      },
    };
    await expect(requestGscBackfill(db, queue, admin)).rejects.toMatchObject({
      code: 'not_configured',
    });
    await setUp();
    await db.delete(schema.auditLog);
    await requestGscBackfill(db, queue, admin);
    expect(sent).toEqual([{ backfill: true }]);
    expect(await audits()).toEqual(['insights.gsc_backfill']);
    queue.refuse = true;
    await expect(requestGscBackfill(db, queue, admin)).rejects.toMatchObject({
      code: 'sync_pending',
    });
    expect(await audits()).toEqual(['insights.gsc_backfill']);
    // Switching the dashboards on again syncs what is set up, and only that.
    queue.refuse = false;
    sent.length = 0;
    expect(await syncAfterSwitchingOn(db, queue)).toEqual({ gsc: true, ga4: false });
    expect(sent).toEqual([{}]);
    await disconnectGoogle(db, admin, services());
    expect(await syncAfterSwitchingOn(db, queue)).toEqual({ gsc: false, ga4: false });
    expect(sent).toEqual([{}]);
  });

  it('writes nothing more once another property is chosen during the sync', async () => {
    await setUp();
    const other = 'sc-domain:example.org';
    // Ten days are stored when the admin finds the mistake and chooses the other property.
    google.beforeSearch = async (call) => {
      if (call === 1 + 10 * 3 + 1) await chooseGscProperty(db, other, admin);
    };
    const result = await sync();
    expect(result).toEqual({ status: 'superseded' });
    // Nothing of the first property is left, and the state is the new choice's own.
    for (const table of [
      schema.gscDaily,
      schema.gscQueriesDaily,
      schema.gscPagesDaily,
      schema.gscQueryPages,
      schema.gscSitemaps,
      schema.gscInspections,
    ]) {
      expect(await count(table)).toBe(0);
    }
    const [state] = await db.select().from(s);
    expect(state).toMatchObject({
      status: 'idle',
      lastSuccessAt: null,
      lastAttemptAt: null,
      error: null,
      details: {},
    });
    // It stopped asking soon after, too.
    expect(google.searches).toBeLessThan(1 + 12 * 3);

    // The same while addresses are inspected: the old property's verdicts are not written.
    google.beforeSearch = null;
    await chooseGscProperty(db, PROPERTY, admin);
    const inspect = google.fetch;
    let inspections = 0;
    const result2 = await runGscSync({
      db,
      encryptionKey,
      endpoints,
      registry,
      storage,
      origin: 'https://cms.example.com',
      now: NOW,
      fetch: async (input, init) => {
        if (String(input).includes('index:inspect')) {
          inspections += 1;
          if (inspections === 1) await chooseGscProperty(db, other, admin);
        }
        return inspect(input, init);
      },
    });
    expect(result2).toEqual({ status: 'superseded' });
    expect(inspections).toBe(1);
    expect(await count(schema.gscInspections)).toBe(0);
    expect(await count(schema.gscDaily)).toBe(0);
    expect((await db.select().from(s))[0]).toMatchObject({ lastSuccessAt: null, details: {} });

    // A failure of the sync nobody wants any more is not the new property's failure.
    await chooseGscProperty(db, PROPERTY, admin);
    google.searches = 0;
    google.beforeSearch = async (call) => {
      if (call === 5) {
        await chooseGscProperty(db, other, admin);
        google.failures.set('/webmasters/v3/sites/', { status: 500 });
      }
    };
    expect(await sync()).toEqual({ status: 'superseded' });
    google.failures.clear();
    expect((await db.select().from(s))[0]).toMatchObject({ error: null, lastAttemptAt: null });
  });

  it('starts over when the default country changes during the sync', async () => {
    await setUp();
    google.beforeSearch = async (call) => {
      if (call === 1 + 5 * 3 + 1) await setCountry('US');
    };
    const result = await sync();
    const finalDays = GSC_LIMITS.backfillDays - 3;
    expect(result).toMatchObject({ status: 'done', details: { country: 'US', days: finalDays } });
    // Every day has the country's rows: none is left from the first attempt.
    expect(await count(schema.gscQueriesDaily)).toBe(finalDays * 6);
    expect(await count(schema.gscPagesDaily)).toBe(finalDays * 3);
  });

  it('does not inspect an address twice a day, whatever the number of syncs', async () => {
    await setUp();
    await sync();
    const first = google.inspected.length;
    expect(first).toBeGreaterThan(0);
    // "Sync now" again the same day, and a retry: nothing is inspected again.
    expect(await sync()).toMatchObject({ status: 'done', details: { inspected: 0 } });
    expect(await sync(new Date(NOW.getTime() + 3 * 3600_000))).toMatchObject({
      details: { inspected: 0, inspection: 'ok' },
    });
    expect(google.inspected).toHaveLength(first);
    // The next Pacific day they have their turn again.
    expect(await sync(new Date(NOW.getTime() + 24 * 3600_000))).toMatchObject({
      details: { inspected: first },
    });
  });
});
