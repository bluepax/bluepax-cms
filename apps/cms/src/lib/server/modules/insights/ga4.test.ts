// GA4 as a data source of the dashboards (docs/spec/README.md chapter 14, "看板";
// docs/adr/0059, 0064): the property ID and the connection test, the sync with its windows and
// failures, the numbers of the two panels, the popular posts and the system status. Google
// is a stand-in: a `fetch` that answers like the OAuth endpoints and the GA4 Data API; nothing
// leaves the machine. Needs PostgreSQL (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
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
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { eq, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AI_ASSISTANTS,
  aiAssistantOf,
  DATA_SOURCE_NAMES,
  GA4_LIMITS,
  INSIGHTS_PANELS,
} from '#lib/insights.ts';
import { daysBefore } from '../../dashboard.ts';
import { deliveryContext } from '../../delivery/context.ts';
import { sitemapAddresses } from '../../delivery/seo-data.ts';
import { activeModules, initializeInstance, updateInstanceConfig } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { parseEncryptionKey } from '../../security/crypto.ts';
import { changePostStatus, createPost, savePost, type PostInput } from '../posts/posts.ts';
import { createTerm } from '../posts/terms.ts';
import { batchRunReports, ga4PropertyId, runReport } from './ga4-api.ts';
import { insightsCards } from './cards.ts';
import { aiReferralReport, ga4Summary, popularPosts, trafficReport } from './ga4-report.ts';
import {
  barePath,
  cleanupGa4Data,
  Ga4SyncFailed,
  reportsOf,
  runGa4Sync,
  sourcesByName,
} from './ga4-sync.ts';
import {
  GA4_SOURCE,
  Ga4Error,
  ga4Property,
  ga4Settings,
  removeGa4Property,
  requestGa4Backfill,
  requestGa4Sync,
  saveGa4Property,
  testGa4,
} from './ga4.ts';
import { disconnectGoogle, resumeGoogleSources } from './google-auth.ts';
import { authorizeGoogle, grantedCredential, oauthAnswer, testOAuth } from './google-testing.ts';
import { forgetGoogleTokens, GOOGLE_SCOPES, googleEndpoints } from './google.ts';
import { dataSourcesCheck, syncAfterSwitchingOn } from './sources.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

// 18:00 on the 24th in Shanghai, the stand-in property's time zone: its yesterday is the 23rd.
const NOW = new Date('2026-12-24T10:00:00Z');
const YESTERDAY = '2026-12-23';
const ZONE = 'Asia/Shanghai';
const PROPERTY = '123456789';
const ENDPOINT = 'http://google.test';
const endpoints = googleEndpoints(ENDPOINT);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 7).toString('base64'));

type Body = Record<string, unknown>;
const names = (list: unknown) => (list as { name: string }[]).map((entry) => entry.name);

/** What stands in for Google: the same numbers every day, counts what it was asked. */
class FakeGoogle {
  calls: { path: string; body: Body }[] = [];
  /** A status to answer with instead, by the end of the path. */
  failures = new Map<string, { status: number; body?: unknown }>();
  timeZone = ZONE;
  /** The path GA4 counts the post's views under. */
  post = '/en/blog/pump-guide';
  /** Google's OAuth endpoints, and the account that agrees. */
  oauth = testOAuth();
  /** Session sources on top of the usual ones: name, sessions, engaged sessions, key events. */
  moreSources: [string, number, number, number][] = [];

  fetch: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    const oauth = oauthAnswer(this.oauth, ENDPOINT, new URL(String(input)), init?.body);
    if (oauth) return oauth;
    // Like Google: no API without a token that is still good, and the GA4 Data API wants the
    // analytics permission in it.
    const granted = this.oauth.scopesOf(new Headers(init?.headers).get('authorization'));
    if (granted === null) {
      return Response.json({ error: { status: 'UNAUTHENTICATED' } }, { status: 401 });
    }
    if (!granted.includes(GOOGLE_SCOPES.analytics)) {
      return Response.json({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 });
    }
    const body = JSON.parse(String(init?.body)) as Body;
    this.calls.push({ path, body });
    for (const [suffix, failure] of this.failures) {
      if (path.endsWith(suffix)) return Response.json(failure.body ?? {}, failure);
    }
    const known = `/analyticsdata/v1beta/properties/${PROPERTY}:`;
    if (!path.startsWith(known)) {
      return Response.json({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 });
    }
    if (path.endsWith(':runReport')) return Response.json(this.report(body));
    if (path.endsWith(':batchRunReports')) {
      return Response.json({
        reports: (body.requests as Body[]).map((request) => this.report(request)),
      });
    }
    return Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 });
  };

  report(body: Body) {
    const dimension = names(body.dimensions)[0] ?? '';
    const metrics = names(body.metrics);
    const row = (key: string | null, values: Record<string, number>) => ({
      dimensionValues: key === null ? [] : [{ value: key }],
      // GA4 sends numbers as strings.
      metricValues: metrics.map((name) => ({ value: String(values[name] ?? 0) })),
    });
    const s = (sessions: number, engagedSessions: number, keyEvents: number, more = {}) => ({
      sessions,
      engagedSessions,
      keyEvents,
      ...more,
    });
    const rows = {
      '': [row(null, s(100, 60, 5, { totalUsers: 80, screenPageViews: 240 }))],
      sessionDefaultChannelGroup: [
        row('Organic Search', s(50, 35, 3, { totalUsers: 42, screenPageViews: 130 })),
        row('Direct', s(30, 15, 1, { totalUsers: 25, screenPageViews: 60 })),
        row('AI Assistant', s(12, 8, 1, { totalUsers: 10, screenPageViews: 30 })),
        row('Referral', s(8, 2, 0, { totalUsers: 7, screenPageViews: 20 })),
      ],
      sessionSource: [
        row('google', s(50, 35, 3)),
        row('(direct)', s(30, 15, 1)),
        row('chatgpt.com', s(7, 5, 1)),
        row('Perplexity.ai', s(3, 2, 0)),
        row('www.perplexity.ai', s(1, 1, 0)),
        row('chat.example.com', s(2, 1, 0)),
        row('notchatgpt.com', s(4, 0, 0)),
        row('partner.example', s(3, 1, 0)),
        ...this.moreSources.map(([name, a, b, c]) => row(name, s(a, b, c))),
      ],
      landingPage: [
        row('/en', s(40, 30, 2)),
        row(this.post, s(35, 20, 3)),
        row('(not set)', s(5, 0, 0)),
      ],
      pagePath: [
        row('/en', { screenPageViews: 90, totalUsers: 50 }),
        row(this.post, { screenPageViews: 70, totalUsers: 40 }),
        row(`${this.post}/`, { screenPageViews: 10, totalUsers: 8 }),
        row('/en/blog/gone', { screenPageViews: 30, totalUsers: 20 }),
      ],
      eventName: [
        row('inquiry_submit', { keyEvents: 3 }),
        row('im_click', { keyEvents: 2 }),
        row('page_view', { keyEvents: 0 }),
      ],
    }[dimension];
    return {
      rows,
      rowCount: rows?.length ?? 0,
      metadata: { timeZone: this.timeZone, currencyCode: 'USD' },
      kind: 'analyticsData#runReport',
    };
  }

  asked(suffix: string) {
    return this.calls.filter((call) => call.path.endsWith(suffix));
  }
}

describe('the GA4 Data API calls', () => {
  it('takes a numeric property ID and nothing else', () => {
    expect(ga4PropertyId(' 123456789 ')).toBe('123456789');
    expect(ga4PropertyId('properties/123456789')).toBe('123456789');
    for (const bad of ['', 'G-ABC1234567', 'UA-1234-1', '012345', '123', '12 34 56', '1e9']) {
      expect(ga4PropertyId(bad), bad).toBeNull();
    }
  });

  it('asks Google the way the reference documents and reads the answer defensively', async () => {
    forgetGoogleTokens();
    const google = new FakeGoogle();
    const ctx = {
      credential: await grantedCredential(google.oauth),
      endpoints,
      fetch: google.fetch,
    };
    expect(googleEndpoints().analyticsData).toBe('https://analyticsdata.googleapis.com/v1beta');
    const answer = await runReport(ctx, PROPERTY, {
      startDate: YESTERDAY,
      endDate: YESTERDAY,
      dimensions: ['sessionSource'],
      metrics: ['sessions', 'keyEvents'],
      orderBy: 'sessions',
      limit: 1000,
    });
    expect(google.calls[0]).toEqual({
      path: `/analyticsdata/v1beta/properties/${PROPERTY}:runReport`,
      body: {
        dateRanges: [{ startDate: YESTERDAY, endDate: YESTERDAY }],
        dimensions: [{ name: 'sessionSource' }],
        metrics: [{ name: 'sessions' }, { name: 'keyEvents' }],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: '1000',
      },
    });
    expect(answer.ok && answer.data.timeZone).toBe(ZONE);
    expect(answer.ok && answer.data.rows[2]).toEqual({
      dimensions: ['chatgpt.com'],
      metrics: [7, 1],
    });

    // Rows that make no sense are skipped; a missing zone is no zone.
    const odd: typeof fetch = async (input) =>
      String(input).endsWith('/token')
        ? Response.json({ access_token: 'token', expires_in: 3600 })
        : Response.json({
            rows: [
              { dimensionValues: [{ value: 'a' }], metricValues: [{ value: '4' }] },
              { dimensionValues: [], metricValues: [{ value: '9' }] },
              { dimensionValues: [{ value: 7 }], metricValues: [{ value: '9' }] },
              { dimensionValues: [{ value: 'b' }], metricValues: [{ value: 'many' }] },
              'nonsense',
            ],
          });
    expect(
      await runReport({ ...ctx, fetch: odd }, PROPERTY, {
        startDate: YESTERDAY,
        endDate: YESTERDAY,
        dimensions: ['eventName'],
        metrics: ['keyEvents'],
      }),
    ).toEqual({
      ok: true,
      data: {
        rows: [
          { dimensions: ['a'], metrics: [4] },
          { dimensions: ['b'], metrics: [0] },
        ],
        totals: [0],
        timeZone: null,
      },
    });

    const day = reportsOf(YESTERDAY);
    expect(day).toHaveLength(5);
    const batch = await batchRunReports(ctx, PROPERTY, day);
    expect(batch.ok && batch.data.map((report) => report.rows.length)).toEqual([1, 4, 8, 3, 4]);
    await expect(batchRunReports(ctx, PROPERTY, [...day, day[0]!])).rejects.toThrow(RangeError);
    // An answer with another number of reports than asked for is not trusted.
    const short: typeof fetch = async (input) =>
      String(input).endsWith('/token')
        ? Response.json({ access_token: 'token', expires_in: 3600 })
        : Response.json({ reports: [{}] });
    expect(await batchRunReports({ ...ctx, fetch: short }, PROPERTY, day)).toEqual({
      ok: false,
      error: 'invalid_response',
    });
  });

  it('sorts session sources into assistants by host name, subdomains included', () => {
    expect(aiAssistantOf('chatgpt.com')).toBe('ChatGPT');
    expect(aiAssistantOf('Chat.OpenAI.com')).toBe('ChatGPT');
    expect(aiAssistantOf('www.perplexity.ai')).toBe('Perplexity');
    expect(aiAssistantOf('copilot.microsoft.com')).toBe('Microsoft Copilot');
    expect(aiAssistantOf('gemini.google.com')).toBe('Gemini');
    expect(aiAssistantOf('claude.ai')).toBe('Claude');
    // Not a subdomain, only the same ending; and Google itself is no assistant.
    expect(aiAssistantOf('notchatgpt.com')).toBeNull();
    expect(aiAssistantOf('google')).toBeNull();
    expect(aiAssistantOf('microsoft.com')).toBeNull();
    expect(aiAssistantOf('')).toBeNull();
    expect(aiAssistantOf('eu.chat.example.com', ['chat.example.com'])).toBe('chat.example.com');
    // A built-in name wins over an added host name.
    expect(aiAssistantOf('claude.ai', ['claude.ai'])).toBe('Claude');
    const hosts = AI_ASSISTANTS.flatMap((assistant) => assistant.hosts);
    expect(new Set(hosts).size).toBe(hosts.length);
    expect(hosts.every((host) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host))).toBe(true);
    expect(DATA_SOURCE_NAMES.ga4).toBe('Google Analytics 4');
  });

  it('compares paths without a trailing slash or a query', () => {
    expect(barePath('/en/blog/a/')).toBe('/en/blog/a');
    expect(barePath('/en/blog/a?x=1')).toBe('/en/blog/a');
    expect(barePath('/')).toBe('/');
  });

  it('adds up session sources that differ only in case', () => {
    const row = (name: string, ...metrics: number[]) => ({ dimensions: [name], metrics });
    expect(
      sourcesByName([
        row('ChatGPT', 5, 3, 1),
        row('google', 50, 35, 3),
        row('chatgpt', 7, 5, 1),
        row('CHATGPT', 1, 0, 0),
      ]),
    ).toEqual([
      { source: 'chatgpt', sessions: 13, engagedSessions: 8, keyEvents: 2 },
      { source: 'google', sessions: 50, engagedSessions: 35, keyEvents: 3 },
    ]);
  });
});

describe.skipIf(!baseUrl)('insights: GA4', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let root: string;
  let admin: { id: string; ip: string };
  let google: FakeGoogle;
  let postId: string;
  const s = schema.dataSourceSyncs;
  const jobs = { sent: 0, refuse: false, send: async () => null as string | null };
  jobs.send = async () => {
    if (jobs.refuse) return null;
    jobs.sent += 1;
    return 'job';
  };

  const sync = (now = NOW) =>
    runGa4Sync({
      db,
      encryptionKey,
      endpoints,
      registry,
      storage,
      origin: 'https://cms.example.com',
      fetch: google.fetch,
      now,
    });
  const services = (now = NOW) => ({ encryptionKey, endpoints, fetch: google.fetch, now });
  const authorize = () =>
    authorizeGoogle(db, google.oauth, { id: admin.id, displayName: 'Owner' }, admin, services());
  const setUp = async () => {
    expect(await authorize()).toBe('connected');
    await saveGa4Property(db, PROPERTY, admin);
    await testGa4(db, services());
  };
  const count = async (table: PgTable) =>
    (await db.execute<{ n: number }>(sql`select count(*)::int as n from ${table}`)).rows[0]!.n;
  const audits = async () =>
    (
      await db
        .select({ action: schema.auditLog.action })
        .from(schema.auditLog)
        .where(sql`${schema.auditLog.action} like 'insights.ga4%'`)
        .orderBy(schema.auditLog.id)
    ).map((row) => row.action);
  const state = async () => (await db.select().from(s).where(eq(s.key, GA4_SOURCE)))[0];
  const post = (patch: Partial<PostInput>): PostInput => ({
    title: 'Pump guide',
    slug: 'pump-guide',
    excerpt: '',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] },
    keyTakeaways: [],
    seo: {},
    ...patch,
  });

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'ga4'), 4);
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-ga4-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    const ctx = { db, storage };
    const guides = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'Guides', slug: 'guides' },
      admin,
    );
    postId = await createPost(
      ctx,
      { locale: 'en', title: 'Pump guide', slug: 'pump-guide' },
      admin,
    );
    await savePost(
      ctx,
      postId,
      'en',
      post({ shared: { cover: null, categoryIds: [guides], tagIds: [], authorIds: [] } }),
      admin,
      { status: 'publish' },
    );
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    forgetGoogleTokens();
    google = new FakeGoogle();
    jobs.sent = 0;
    jobs.refuse = false;
    const addresses = await sitemapAddresses(
      await deliveryContext({ db, storage, origin: 'https://cms.example.com', registry }),
    );
    google.post = addresses.find(
      (address) => address.type === 'post' && address.id === postId,
    )!.path;
    await removeGa4Property(db, admin);
    await db
      .delete(schema.settings)
      .where(sql`${schema.settings.key} in ('insights.google', 'insights.ga4')`);
    await db.delete(s);
    await db.delete(schema.auditLog);
    for (const table of [
      schema.ga4Daily,
      schema.ga4SourcesDaily,
      schema.ga4LandingPagesDaily,
      schema.ga4PagesDaily,
      schema.ga4EventsDaily,
    ]) {
      await db.delete(table);
    }
  });

  it('needs an authorization, a numeric property and a test that passes before it syncs', async () => {
    const refusal = (run: Promise<unknown>) =>
      run.then(
        () => null,
        (error: unknown) => (error instanceof Ga4Error ? error.code : error),
      );
    expect(await refusal(saveGa4Property(db, PROPERTY, admin))).toBe('not_connected');
    expect(await refusal(testGa4(db, services()))).toBe('not_connected');
    expect(await authorize()).toBe('connected');
    expect(await refusal(saveGa4Property(db, 'G-ABC1234567', admin))).toBe('invalid_property');
    expect(await refusal(testGa4(db, services()))).toBe('no_property');
    expect(await refusal(requestGa4Sync(db, jobs, admin))).toBe('not_configured');

    expect(await saveGa4Property(db, ` ${PROPERTY} `, admin)).toBe(true);
    expect(await saveGa4Property(db, PROPERTY, admin)).toBe(false);
    expect(await ga4Property(db)).toBeNull();
    expect(await sync()).toEqual({ status: 'skipped' });
    expect((await dataSourcesCheck(db, NOW)).reasons).toEqual(['not_configured']);

    // The test asks for yesterday's sessions, the call the sync makes too.
    expect(await testGa4(db, services())).toEqual({ ok: true, timeZone: ZONE, started: true });
    expect(google.calls.at(-1)).toMatchObject({
      path: `/analyticsdata/v1beta/properties/${PROPERTY}:runReport`,
      body: { metrics: [{ name: 'sessions' }], dimensions: [] },
    });
    expect(await ga4Property(db)).toBe(PROPERTY);
    expect(await ga4Settings(db)).toMatchObject({
      propertyId: PROPERTY,
      timeZone: ZONE,
      testError: null,
      sync: { status: 'idle', lastSuccessAt: null },
    });
    // A second test starts nothing again.
    expect(await testGa4(db, services())).toMatchObject({ ok: true, started: false });

    await requestGa4Sync(db, jobs, admin);
    expect(jobs.sent).toBe(1);
    expect((await state())!.status).toBe('queued');
    jobs.refuse = true;
    expect(await refusal(requestGa4Sync(db, jobs, admin))).toBe('sync_pending');
    expect(await audits()).toEqual(['insights.ga4_property', 'insights.ga4_sync']);
    // No secret reaches the settings page.
    expect(JSON.stringify(await ga4Settings(db))).not.toContain('v1.');
  });

  it('keeps the reason a test failed and syncs nothing until one passes', async () => {
    expect(await authorize()).toBe('connected');
    await saveGa4Property(db, '987654321', admin);
    // The account is no user of this property.
    expect(await testGa4(db, services())).toEqual({ ok: false, error: 'permission_denied' });
    expect(await ga4Settings(db)).toMatchObject({ testedAt: null, testError: 'permission_denied' });
    expect(await ga4Property(db)).toBeNull();
    expect(await state()).toBeUndefined();
    google.failures.set(':runReport', {
      status: 429,
      body: { error: { status: 'RESOURCE_EXHAUSTED' } },
    });
    expect(await testGa4(db, services())).toEqual({ ok: false, error: 'quota_exceeded' });
  });

  it('brings back 90 days first, then the latest 3, and replaces a day as a whole', async () => {
    await setUp();
    const first = await sync();
    expect(first).toEqual({
      status: 'done',
      details: { property: PROPERTY, timeZone: ZONE, dataThrough: YESTERDAY, days: 90 },
    });
    // Two calls a day: the batch of five reports and the key events.
    expect(google.asked(':batchRunReports')).toHaveLength(180);
    const batch = google.asked(':batchRunReports')[0]!.body.requests as Body[];
    expect(batch.map((request) => names(request.dimensions)[0] ?? '')).toEqual([
      '',
      'sessionDefaultChannelGroup',
      'sessionSource',
      'landingPage',
      'pagePath',
    ]);
    expect(batch.map((request) => request.limit)).toEqual([
      undefined,
      '100',
      String(GA4_LIMITS.sourcesPerDay),
      String(GA4_LIMITS.landingPagesPerDay),
      String(GA4_LIMITS.pagesPerDay),
    ]);
    expect(batch[0]!.dateRanges).toEqual([{ startDate: YESTERDAY, endDate: YESTERDAY }]);
    expect(await count(schema.ga4Daily)).toBe(90 * 5);
    expect(await count(schema.ga4SourcesDaily)).toBe(90 * 8);
    expect(await count(schema.ga4LandingPagesDaily)).toBe(90 * 3);
    expect(await count(schema.ga4PagesDaily)).toBe(90 * 4);
    // An event that is no key event is not stored.
    expect(await count(schema.ga4EventsDaily)).toBe(90 * 2);
    const days = await db
      .selectDistinct({ day: schema.ga4Daily.day })
      .from(schema.ga4Daily)
      .orderBy(schema.ga4Daily.day);
    expect(days[0]!.day).toBe(daysBefore(YESTERDAY, 89));
    expect(days.at(-1)!.day).toBe(YESTERDAY);
    // Sources are kept in lower case; paths of the live post name it, with or without a slash.
    const sources = await db
      .select({ source: schema.ga4SourcesDaily.source })
      .from(schema.ga4SourcesDaily)
      .where(eq(schema.ga4SourcesDaily.day, YESTERDAY));
    expect(sources.map((row) => row.source)).toContain('perplexity.ai');
    const pages = await db
      .select()
      .from(schema.ga4PagesDaily)
      .where(eq(schema.ga4PagesDaily.day, YESTERDAY))
      .orderBy(schema.ga4PagesDaily.page);
    expect(pages.map((row) => [row.page, row.postId, row.locale])).toEqual([
      ['/en', null, null],
      ['/en/blog/gone', null, null],
      [google.post, postId, 'en'],
      [`${google.post}/`, postId, 'en'],
    ]);
    expect(await state()).toMatchObject({ status: 'idle', error: null });
    expect((await dataSourcesCheck(db, new Date())).sources).toMatchObject([
      { key: 'ga4', status: 'ok', reasons: [] },
    ]);

    // The next day: three days again, the new one added, nothing counted twice.
    google.calls = [];
    const next = await sync(new Date(NOW.getTime() + 24 * 3600_000));
    expect(next).toMatchObject({ status: 'done', details: { dataThrough: '2026-12-24', days: 3 } });
    expect(google.asked(':batchRunReports')).toHaveLength(6);
    expect(await count(schema.ga4Daily)).toBe(91 * 5);
  });

  it('counts the days in the time zone the property names', async () => {
    await setUp();
    // 02:00 on the 25th in Shanghai, still the 24th in UTC.
    google.timeZone = 'America/Los_Angeles';
    const result = await sync(new Date('2026-12-24T18:00:00Z'));
    // 10:00 on the 24th in Los Angeles: its yesterday is the 23rd, not Shanghai's 24th.
    expect(result).toMatchObject({
      status: 'done',
      details: { timeZone: 'America/Los_Angeles', dataThrough: '2026-12-23' },
    });
    expect((await ga4Settings(db)).timeZone).toBe('America/Los_Angeles');
    const days = await db.selectDistinct({ day: schema.ga4Daily.day }).from(schema.ga4Daily);
    expect(days).toHaveLength(90);
    expect(days.map((row) => row.day)).not.toContain('2026-12-24');
    // A zone `Intl` does not know is ignored.
    google.timeZone = 'Mars/Olympus';
    expect(await sync(new Date('2026-12-24T18:00:00Z'))).toMatchObject({
      details: { timeZone: 'America/Los_Angeles' },
    });
  });

  it('records a failure, retries what may pass and keeps what it has', async () => {
    await setUp();
    await sync();
    const rows = await count(schema.ga4Daily);
    google.failures.set(':batchRunReports', { status: 503 });
    await expect(sync()).rejects.toBeInstanceOf(Ga4SyncFailed);
    expect(await state()).toMatchObject({ status: 'idle', error: 'google_unavailable' });
    expect(await count(schema.ga4Daily)).toBe(rows);
    expect((await dataSourcesCheck(db, new Date())).sources).toMatchObject([
      { key: 'ga4', status: 'warn', reasons: ['sync_failed'], error: 'google_unavailable' },
    ]);
    // The panels keep showing what was brought back, with the failure noted.
    const traffic = await trafficReport(db, { days: 28, now: NOW });
    expect(traffic.standing).toMatchObject({ configured: true, error: 'google_unavailable' });
    expect(traffic.totals.sessions).toBeGreaterThan(0);

    // Taken off the property: another attempt cannot fix it, so the job is not retried.
    google.failures.set(':batchRunReports', {
      status: 403,
      body: { error: { status: 'PERMISSION_DENIED' } },
    });
    expect(await sync()).toEqual({ status: 'failed', error: 'permission_denied' });
    google.failures.clear();
    expect(await sync()).toMatchObject({ status: 'done' });
    expect((await state())!.error).toBeNull();

    // Without a success for more than 60 hours the source is late.
    const late = new Date(Date.now() + (GA4_LIMITS.lateAfterHours + 1) * 3600_000);
    expect((await dataSourcesCheck(db, late)).sources).toMatchObject([
      { key: 'ga4', status: 'warn', reasons: ['sync_late'] },
    ]);
  });

  it('shows traffic and conversions of the range from the local copy', async () => {
    await setUp();
    await sync();
    google.calls = [];
    const report = await trafficReport(db, { days: 7, now: NOW });
    // The page asks Google nothing.
    expect(google.calls).toEqual([]);
    // Seven days with today: six of them have data.
    expect(report.daily).toHaveLength(7);
    expect(report.daily.at(-1)).toEqual({ day: '2026-12-24', sessions: null, keyEvents: null });
    expect(report.daily[0]).toEqual({ day: '2026-12-18', sessions: 100, keyEvents: 5 });
    expect(report.totals).toEqual({
      sessions: 600,
      engagedSessions: 360,
      keyEvents: 30,
      views: 1440,
      engagementRate: 0.6,
      averageUsers: 80,
    });
    expect(report.standing).toEqual({
      configured: true,
      dataThrough: YESTERDAY,
      lastSuccessAt: expect.any(Date),
      error: null,
      timeZone: ZONE,
    });
    expect(report.channels).toEqual([
      { channel: 'Organic Search', sessions: 300, engagedSessions: 210, keyEvents: 18 },
      { channel: 'Direct', sessions: 180, engagedSessions: 90, keyEvents: 6 },
      { channel: 'AI Assistant', sessions: 72, engagedSessions: 48, keyEvents: 6 },
      { channel: 'Referral', sessions: 48, engagedSessions: 12, keyEvents: 0 },
    ]);
    expect(report.landingPages.map((row) => [row.page, row.sessions])).toEqual([
      ['/en', 240],
      [google.post, 210],
      ['(not set)', 30],
    ]);
    expect(report.events).toEqual([
      { event: 'inquiry_submit', keyEvents: 18 },
      { event: 'im_click', keyEvents: 12 },
    ]);
    // Both spellings of the post's address count for it; the path named is the busier one.
    expect(report.posts).toEqual([
      { postId, locale: 'en', title: 'Pump guide', path: google.post, views: 480 },
    ]);
  });

  it('gives the dashboard cards the numbers of the traffic panel', async () => {
    // Nothing set up: the cards explain instead of showing zeros (docs/adr/0061).
    const off = await insightsCards(db, { country: '', manage: true, now: NOW });
    expect(off.days).toBe(28);
    expect(off.settings).toBe('/insights/settings');
    expect(off.conversions).toMatchObject({
      hasData: false,
      standing: { configured: false },
      keyEvents: 0,
      sessions: 0,
      events: [],
      href: '/insights#panel-traffic',
    });
    expect(off.popular).toMatchObject({ hasData: false, posts: [] });
    expect(off.search).toMatchObject({
      hasData: false,
      standing: { configured: false },
      href: '/insights#panel-search-performance',
    });
    // The links lead to panels that exist (panel.svelte gives each the id `panel-<key>`).
    for (const href of [off.search.href, off.conversions.href, off.popular.href]) {
      const key = href.replace('/insights#panel-', '');
      expect(INSIGHTS_PANELS.some((panel) => panel.key === key && panel.group === 'seo')).toBe(
        true,
      );
    }
    await setUp();
    const waiting = await insightsCards(db, { country: '', manage: false, now: NOW });
    expect(waiting.settings).toBeNull();
    expect(waiting.conversions).toMatchObject({
      hasData: false,
      standing: { configured: true, lastSuccessAt: null },
    });
    await sync();
    for (const days of [7, 28, 90] as const) {
      const panel = await trafficReport(db, { days, now: NOW });
      const summary = await ga4Summary(db, { days, events: 3, posts: 5, now: NOW });
      expect(summary.sessions).toBe(panel.totals.sessions);
      expect(summary.keyEvents).toBe(panel.totals.keyEvents);
      expect(summary.events).toEqual(panel.events.slice(0, 3));
      expect(summary.posts).toEqual(panel.posts.slice(0, 5));
      expect(summary.standing).toEqual(panel.standing);
      expect(summary.hasData).toBe(panel.daily.some((day) => day.sessions !== null));
    }
    // The cards are the summary of the range the dashboards open with.
    const cards = await insightsCards(db, { country: '', manage: true, now: NOW });
    const panel = await trafficReport(db, { days: 28, now: NOW });
    expect(cards.conversions).toMatchObject({
      hasData: true,
      keyEvents: panel.totals.keyEvents,
      sessions: panel.totals.sessions,
      events: panel.events.slice(0, 3),
    });
    expect(cards.popular.posts).toEqual(await popularPosts(db, { days: 28, limit: 5, now: NOW }));
    expect(cards.popular.posts[0]).toMatchObject({ postId, title: 'Pump guide' });
    // A fixed number of statements, and nothing but reading.
    google.calls = [];
    const queries = await recordQueries(() =>
      insightsCards(db, { country: 'US', manage: true, now: NOW }),
    );
    expect(google.calls).toEqual([]);
    expect(queries.length).toBeLessThanOrEqual(12);
    for (const query of queries) expect(query.trimStart()).toMatch(/^select/i);
  });

  it('lists popular posts under their present title, and only while they are live', async () => {
    await setUp();
    await sync();
    // What the dashboard's card reads: the same numbers as the panel.
    expect(await popularPosts(db, { days: 28, limit: 5, now: NOW })).toEqual([
      { postId, locale: 'en', title: 'Pump guide', path: google.post, views: 27 * 80 },
    ]);
    expect(await popularPosts(db, { days: 28, limit: 0, now: NOW })).toEqual([]);
    await db
      .update(schema.postsTranslations)
      .set({ title: 'The pump guide' })
      .where(eq(schema.postsTranslations.entityId, postId));
    expect((await popularPosts(db, { days: 7, limit: 5, now: NOW }))[0]!.title).toBe(
      'The pump guide',
    );
    await changePostStatus(db, postId, 'en', 'unpublish', admin);
    expect(await popularPosts(db, { days: 7, limit: 5, now: NOW })).toEqual([]);
    await changePostStatus(db, postId, 'en', 'publish', admin);
    await db
      .update(schema.postsTranslations)
      .set({ title: 'Pump guide' })
      .where(eq(schema.postsTranslations.entityId, postId));
  });

  it('names the path with the most views over the range, not on one day (#26)', async () => {
    const pages = schema.ga4PagesDaily;
    await db.delete(pages);
    const day = (n: number) => `2026-12-${n}`;
    const row = (date: string, page: string, views: number) => ({
      day: date,
      page,
      views,
      users: views,
      postId,
      locale: 'en',
    });
    const plain = '/en/blog/pump-guide';
    const path = async (days: 7 | 28) => {
      const [popular] = await popularPosts(db, { days, limit: 5, now: NOW });
      const report = await trafficReport(db, { days, now: NOW });
      expect(report.posts).toEqual([popular]);
      return [popular!.path, popular!.views];
    };
    await db
      .insert(pages)
      .values([
        row(day(20), plain, 6),
        row(day(21), plain, 6),
        row(day(20), `${plain}/`, 10),
        row(day(21), `${plain}/`, 0),
      ]);
    expect(await path(7)).toEqual([plain, 22]);
    // Days before the range do not count for it.
    await db.insert(pages).values(row(day(10), `${plain}/`, 50));
    expect(await path(7)).toEqual([plain, 22]);
    expect(await path(28)).toEqual([`${plain}/`, 72]);
    // As many views each: the first by name, every time.
    await db.delete(pages);
    await db
      .insert(pages)
      .values([row(day(20), `${plain}/`, 12), row(day(20), plain, 5), row(day(21), plain, 7)]);
    expect(await path(7)).toEqual([plain, 24]);
    await db.delete(pages);
  });

  it('counts the sessions of AI assistants by source, with the added host names', async () => {
    await setUp();
    await sync();
    const report = await aiReferralReport(db, { days: 7, added: [], now: NOW });
    // ChatGPT 7 and Perplexity 3 + 1 a day, six days; `notchatgpt.com` is no assistant.
    expect(report.totals).toEqual({
      sessions: 66,
      engagedSessions: 48,
      keyEvents: 6,
      share: 66 / 600,
    });
    expect(report.assistants).toEqual([
      { name: 'ChatGPT', sessions: 42, engagedSessions: 30, keyEvents: 6 },
      { name: 'Perplexity', sessions: 24, engagedSessions: 18, keyEvents: 0 },
    ]);
    expect(report.sources.map((row) => [row.source, row.assistant, row.sessions])).toEqual([
      ['chatgpt.com', 'ChatGPT', 42],
      ['perplexity.ai', 'Perplexity', 18],
      ['www.perplexity.ai', 'Perplexity', 6],
    ]);
    expect(report.daily.at(-1)).toEqual({ day: '2026-12-24', sessions: null });
    expect(report.daily[0]).toEqual({ day: '2026-12-18', sessions: 11 });

    // An added host name re-sorts what was brought back before.
    const added = await aiReferralReport(db, { days: 7, added: ['example.com'], now: NOW });
    expect(added.totals.sessions).toBe(78);
    expect(added.assistants.at(-1)).toEqual({
      name: 'example.com',
      sessions: 12,
      engagedSessions: 6,
      keyEvents: 0,
    });
    expect(added.sources.find((row) => row.source === 'chat.example.com')).toMatchObject({
      assistant: 'example.com',
      sessions: 12,
    });
  });

  it('shows a panel without data as not connected, waiting or empty', async () => {
    const empty = await trafficReport(db, { days: 28, now: NOW });
    expect(empty.standing).toMatchObject({ configured: false, dataThrough: null, timeZone: 'UTC' });
    expect(empty.daily.every((day) => day.sessions === null)).toBe(true);
    expect(empty.totals).toMatchObject({ sessions: 0, engagementRate: null, averageUsers: null });
    expect((await aiReferralReport(db, { days: 28, added: [], now: NOW })).totals.share).toBeNull();
    expect(await popularPosts(db, { days: 28, limit: 5, now: NOW })).toEqual([]);
    await setUp();
    expect((await trafficReport(db, { days: 28, now: NOW })).standing).toMatchObject({
      configured: true,
      lastSuccessAt: null,
      error: null,
    });
  });

  it('stops when the authorization is taken back or lacks the permission, and resumes after a new one', async () => {
    await setUp();
    await sync();
    const rows = await count(schema.ga4Daily);
    expect(rows).toBeGreaterThan(0);
    google.oauth.revokeAll();
    expect(await sync()).toEqual({ status: 'failed', error: 'grant_revoked' });
    const refreshes = google.oauth.requests.refresh;
    const check = await dataSourcesCheck(db, new Date());
    expect(check).toMatchObject({ status: 'warn', reasons: ['sync_failed'] });
    // Not offered to Google again.
    expect(await sync()).toEqual({ status: 'failed', error: 'grant_revoked' });
    expect(await testGa4(db, services())).toEqual({ ok: false, error: 'grant_revoked' });
    expect(google.oauth.requests.refresh).toBe(refreshes);

    // The account agrees again but leaves Analytics unticked: Google is not even asked.
    google.oauth.consent.scopes = [GOOGLE_SCOPES.searchConsole];
    expect(await authorize()).toBe('connected');
    google.calls = [];
    expect(await testGa4(db, services())).toEqual({ ok: false, error: 'scope_missing' });
    jobs.sent = 0;
    await resumeGoogleSources(db, jobs, services());
    expect(jobs.sent).toBe(0);
    expect(google.calls).toEqual([]);
    expect(await ga4Property(db)).toBeNull();

    // With the permission: tested at once, the sync picked up, what was there kept.
    google.oauth.consent.scopes = null;
    expect(await authorize()).toBe('connected');
    await resumeGoogleSources(db, jobs, services());
    expect(jobs.sent).toBe(1);
    expect(await ga4Property(db)).toBe(PROPERTY);
    expect(await sync()).toMatchObject({ status: 'done' });
    expect(await count(schema.ga4Daily)).toBeGreaterThanOrEqual(rows);
    expect(await dataSourcesCheck(db, new Date())).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('clears the data for another property, keeps it when the property or the authorization goes', async () => {
    await setUp();
    await sync();
    expect(await count(schema.ga4Daily)).toBeGreaterThan(0);

    // A new authorization: the property has to pass the test again; nothing is fetched a second time.
    expect(await authorize()).toBe('connected');
    expect(await ga4Property(db)).toBeNull();
    expect((await dataSourcesCheck(db, NOW)).reasons).toEqual(['not_configured']);
    expect(await sync()).toEqual({ status: 'skipped' });
    expect(await testGa4(db, services())).toMatchObject({ ok: true, started: true });
    google.calls = [];
    expect(await sync()).toMatchObject({ status: 'done', details: { days: 3 } });

    // Disconnected: the source leaves the system status, the data stays.
    await disconnectGoogle(db, admin, services());
    expect(await state()).toBeUndefined();
    expect(await count(schema.ga4Daily)).toBeGreaterThan(0);
    expect((await trafficReport(db, { days: 28, now: NOW })).standing.configured).toBe(false);

    // The property removed: the same.
    await setUp();
    await sync();
    await removeGa4Property(db, admin);
    expect((await ga4Settings(db)).propertyId).toBeNull();
    // The panels still say how far the data reaches, and in which time zone.
    expect((await trafficReport(db, { days: 28, now: NOW })).standing).toEqual({
      configured: false,
      dataThrough: YESTERDAY,
      lastSuccessAt: null,
      error: null,
      timeZone: ZONE,
    });
    expect(await state()).toBeUndefined();
    expect(await count(schema.ga4SourcesDaily)).toBeGreaterThan(0);

    // The same property entered again keeps it; another property is another site's data.
    await saveGa4Property(db, PROPERTY, admin);
    expect(await count(schema.ga4SourcesDaily)).toBeGreaterThan(0);
    await saveGa4Property(db, '555555555', admin);
    for (const table of [
      schema.ga4Daily,
      schema.ga4SourcesDaily,
      schema.ga4LandingPagesDaily,
      schema.ga4PagesDaily,
      schema.ga4EventsDaily,
    ]) {
      expect(await count(table)).toBe(0);
    }
    expect(await audits()).toContain('insights.ga4_remove');
  });

  it('drops daily rows after 490 days', async () => {
    const old = daysBefore('2026-12-24', GA4_LIMITS.keepDays + 1);
    const kept = daysBefore('2026-12-24', GA4_LIMITS.keepDays - 1);
    for (const day of [old, kept]) {
      await db.insert(schema.ga4Daily).values({
        day,
        channel: '',
        sessions: 1,
        engagedSessions: 1,
        users: 1,
        views: 1,
        keyEvents: 0,
      });
      await db
        .insert(schema.ga4SourcesDaily)
        .values({ day, source: 'google', sessions: 1, engagedSessions: 1, keyEvents: 0 });
      await db
        .insert(schema.ga4LandingPagesDaily)
        .values({ day, page: '/en', sessions: 1, engagedSessions: 1, keyEvents: 0 });
      await db.insert(schema.ga4PagesDaily).values({ day, page: '/en', views: 1, users: 1 });
      await db.insert(schema.ga4EventsDaily).values({ day, event: 'x', keyEvents: 1 });
    }
    expect(await cleanupGa4Data(db, NOW)).toEqual({ ga4Days: 1 });
    for (const table of [
      schema.ga4Daily,
      schema.ga4SourcesDaily,
      schema.ga4LandingPagesDaily,
      schema.ga4PagesDaily,
      schema.ga4EventsDaily,
    ]) {
      expect(await count(table)).toBe(1);
    }
  });
  it('picks up where the sync before stopped, up to 90 days back', async () => {
    await setUp();
    await sync();
    // The worker was down for three weeks: every day in between is fetched, not just three.
    google.calls = [];
    const later = new Date(NOW.getTime() + 21 * 24 * 3600_000);
    const laterDay = daysBefore(YESTERDAY, -21);
    expect(await sync(later)).toMatchObject({
      status: 'done',
      details: { dataThrough: laterDay, days: 21 + GA4_LIMITS.refreshDays - 1 },
    });
    const days = (
      await db
        .selectDistinct({ day: schema.ga4Daily.day })
        .from(schema.ga4Daily)
        .orderBy(schema.ga4Daily.day)
    ).map((row) => row.day);
    expect(days).toHaveLength(90 + 21);
    for (let i = 1; i < days.length; i += 1) expect(daysBefore(days[i]!, 1)).toBe(days[i - 1]);
    // The day after: three days again.
    expect(await sync(new Date(later.getTime() + 24 * 3600_000))).toMatchObject({
      details: { days: GA4_LIMITS.refreshDays },
    });
    // Half a year without a sync: no more than the backfill.
    const muchLater = new Date(NOW.getTime() + 200 * 24 * 3600_000);
    expect(await sync(muchLater)).toMatchObject({ details: { days: GA4_LIMITS.backfillDays } });
    // "Fetch the latest 90 days again" does so whatever the sync before covered.
    expect(await sync(muchLater)).toMatchObject({ details: { days: GA4_LIMITS.refreshDays } });
    const again = await runGa4Sync({
      db,
      encryptionKey,
      endpoints,
      registry,
      storage,
      origin: 'https://cms.example.com',
      fetch: google.fetch,
      now: muchLater,
      backfill: true,
    });
    expect(again).toMatchObject({ details: { days: GA4_LIMITS.backfillDays } });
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
    await expect(requestGa4Backfill(db, queue, admin)).rejects.toMatchObject({
      code: 'not_configured',
    });
    await setUp();
    await db.delete(schema.auditLog);
    await requestGa4Backfill(db, queue, admin);
    expect(sent).toEqual([{ backfill: true }]);
    expect(await audits()).toEqual(['insights.ga4_backfill']);
    queue.refuse = true;
    await expect(requestGa4Backfill(db, queue, admin)).rejects.toMatchObject({
      code: 'sync_pending',
    });
    expect(await audits()).toEqual(['insights.ga4_backfill']);
    // Switching the dashboards on again syncs what is set up: GA4, not Search Console.
    queue.refuse = false;
    sent.length = 0;
    expect(await syncAfterSwitchingOn(db, queue)).toEqual({ gsc: false, ga4: true });
    expect(sent).toEqual([{}]);
  });

  it('writes nothing more once another property is entered during the sync', async () => {
    await setUp();
    let batches = 0;
    const result = await runGa4Sync({
      db,
      encryptionKey,
      endpoints,
      registry,
      storage,
      origin: 'https://cms.example.com',
      now: NOW,
      fetch: async (input, init) => {
        if (String(input).includes(':batchRunReports')) {
          batches += 1;
          // Ten days are stored when the admin enters another property.
          if (batches === 21) await saveGa4Property(db, '987654321', admin);
        }
        return google.fetch(input, init);
      },
    });
    expect(result).toEqual({ status: 'superseded' });
    expect(batches).toBeLessThanOrEqual(22);
    for (const table of [
      schema.ga4Daily,
      schema.ga4SourcesDaily,
      schema.ga4LandingPagesDaily,
      schema.ga4PagesDaily,
      schema.ga4EventsDaily,
    ]) {
      expect(await count(table)).toBe(0);
    }
    // No state of the old property's sync: the new one is not set up before its test.
    expect(await state()).toBeUndefined();
    expect((await ga4Settings(db)).propertyId).toBe('987654321');
  });

  it('adds up sources that differ in case and knows posts under a path prefix', async () => {
    await setUp();
    google.moreSources = [
      ['ChatGPT.com', 5, 3, 1],
      ['CHATGPT.COM', 2, 0, 0],
    ];
    // The frontend lives under a path: GA4 reports the whole path, the CMS knows `/en/…`.
    await updateInstanceConfig(db, (config) => ({
      ...config,
      frontend: { ...config.frontend, baseUrl: 'https://www.example.com/site' },
    }));
    const bare = google.post;
    google.post = `/site${bare}`;
    try {
      await sync();
      const [source] = await db
        .select()
        .from(schema.ga4SourcesDaily)
        .where(
          sql`${schema.ga4SourcesDaily.day} = ${YESTERDAY} and ${schema.ga4SourcesDaily.source} = 'chatgpt.com'`,
        );
      expect(source).toMatchObject({ sessions: 14, engagedSessions: 8, keyEvents: 2 });
      expect(await count(schema.ga4SourcesDaily)).toBe(90 * 8);
      const pages = await db
        .select({ page: schema.ga4PagesDaily.page, postId: schema.ga4PagesDaily.postId })
        .from(schema.ga4PagesDaily)
        .where(eq(schema.ga4PagesDaily.day, YESTERDAY))
        .orderBy(schema.ga4PagesDaily.page);
      expect(pages).toEqual([
        { page: '/en', postId: null },
        { page: '/en/blog/gone', postId: null },
        { page: `/site${bare}`, postId },
        { page: `/site${bare}/`, postId },
      ]);
      expect((await popularPosts(db, { days: 7, limit: 5, now: NOW }))[0]).toMatchObject({
        postId,
        views: 6 * 80,
      });
    } finally {
      await updateInstanceConfig(db, (config) => ({
        ...config,
        frontend: { ...config.frontend, baseUrl: 'https://www.example.com' },
      }));
    }
  });
});
