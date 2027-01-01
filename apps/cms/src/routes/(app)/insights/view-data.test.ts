// What the dashboards hand to an account that may view them and nothing more (chapter 14:
// "本月的估算费用与上限只有能管理看板设置的账号可见"; chapter 4: settings, credentials and
// the cost limit are for admins). Every load an editor can reach is called on an instance
// where all of that exists, and the data it returns — which the browser receives as it is —
// is searched for it (docs/adr/0062, A3 of the 1.1 review). Needs PostgreSQL.
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { isRedirect } from '@sveltejs/kit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GEO_ENGINE_INFO, geoCeilingMicros, type GeoEngineKey } from '#lib/insights.ts';
import { initializeInstance, updateInstanceConfig } from '#lib/server/instance.ts';
import { migrationSetNames, registry } from '#lib/server/modules.ts';
import { recordCrawlerVisits } from '#lib/server/modules/insights/crawler-stats.ts';
import { saveGa4Property } from '#lib/server/modules/insights/ga4.ts';
import { AI_USE } from '#lib/server/modules/ai/settings.ts';
import { createBrief } from '#lib/server/modules/ai/writing.ts';
import { geoEndpoints, type GeoEngine } from '#lib/server/modules/insights/geo-engines.ts';
import { addPrompt, listPrompts } from '#lib/server/modules/insights/geo-prompts.ts';
import { runGeoMonitor } from '#lib/server/modules/insights/geo-run.ts';
import { monthOf, monthSpend } from '#lib/server/modules/insights/geo-spend.ts';
import { saveGeoEngine, saveMonitoring, testGeoEngine } from '#lib/server/modules/insights/geo.ts';
import {
  authorizeGoogle,
  FAKE_OAUTH_CLIENT,
  oauthAnswer,
  testOAuth,
} from '#lib/server/modules/insights/google-testing.ts';
import { googleEndpoints } from '#lib/server/modules/insights/google.ts';
import { INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import type { CrawlerVerifier } from '#lib/server/modules/seo/crawler-verify.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { parseEncryptionKey } from '#lib/server/security/crypto.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import { load as homeLoad } from '../+page.server.ts';
import { load as writingLoad } from '../ai/writing/+page.server.ts';
import { load as layoutLoad } from './+layout.server.ts';
import { load as seoLoad } from './+page.server.ts';
import { load as geoLoad } from './geo/+page.server.ts';
import { load as promptLoad } from './geo/prompts/[id]/+page.server.ts';
import { load as promptsLoad } from './geo/prompts/+page.server.ts';
import { actions as settingsActions, load as settingsLoad } from './settings/+page.server.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 5).toString('base64'));
const endpoints = geoEndpoints('http://engines.test');

const runtime = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('#lib/server/runtime.ts', () => ({
  getDatabase: () => runtime.db,
  getJobs: () => ({ send: async () => 'job' }),
  getStorage: () => ({}),
  encryptionKey: () => Buffer.alloc(32, 5),
  uploadsDir: () => '/data/uploads',
  backupsDir: () => undefined,
  googleEndpointOverride: () => undefined,
  cmsOrigin: (url: URL) => url.origin,
  geoEndpointOverride: () => undefined,
  crawlerRangesEndpointOverride: () => undefined,
}));

/** The Google account that authorized: for admins only. */
const GOOGLE_EMAIL = 'secret-owner@example.com';
const API_KEY = 'sk-test-secret-tail-9Zq7';
const VISITOR = '203.0.113.77';
/** An unusual amount, so it cannot be met by chance: US$3.71 a month. */
const LIMIT = '3.71';
/** What each answer costs: 0.012345 dollars, named by the engine. */
const ANSWER_COST = 12_345;

type Load = (event: never) => unknown;
const event = (user: AuthUser, path: string, params: Record<string, string> = {}) =>
  ({
    url: new URL(`http://cms.test${path}`),
    params,
    locals: { user, sessionId: null, timeZone: 'UTC' },
    request: new Request(`http://cms.test${path}`),
    getClientAddress: () => '127.0.0.1',
    depends: () => {},
  }) as never;

describe.skipIf(!baseUrl)('insights: what a viewer is handed', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let promptId: string;
  let spent: number;
  const oauth = testOAuth();
  const editor = defaultEditor();
  const admin = testUser('admin', []);

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'viewdata'), 6);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    runtime.db = db;
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'blog',
        name: 'Acme',
        contentLanguages: ['en'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: 'https://www.acme.example',
      }),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'en',
        },
      },
    );
    const actor = { id: adminId!, ip: '198.51.100.9' };
    await db.transaction((tx) =>
      updateInstanceConfig(tx, (config) => ({
        ...config,
        site: { ...config.site, brandTerms: ['Acme'] },
      })),
    );

    // An authorized Google account and a GA4 property.
    oauth.consent.email = GOOGLE_EMAIL;
    expect(
      await authorizeGoogle(db, oauth, { id: adminId!, displayName: 'Owner' }, actor, {
        encryptionKey,
        endpoints: googleEndpoints('http://google.test'),
        fetch: async (input, init) =>
          oauthAnswer(oauth, 'http://google.test', new URL(String(input)), init?.body)!,
      }),
    ).toBe('connected');
    await saveGa4Property(db, '987654321', actor);

    // An engine with a key, a limit, a question, and a run that cost something.
    const standIn = (key: GeoEngineKey): GeoEngine => ({
      key,
      test: async () => ({ ok: true }),
      ask: async () => ({
        ok: true,
        answer: {
          text: 'Acme makes pumps.',
          citations: [{ url: 'https://www.acme.example/pumps', title: 'Pumps' }],
          usage: { inputTokens: 1, outputTokens: 1, searches: 1, costUsd: ANSWER_COST / 1e6 },
        },
      }),
    });
    const adapters: Record<GeoEngineKey, GeoEngine> = {
      openai: standIn('openai'),
      anthropic: standIn('anthropic'),
      perplexity: standIn('perplexity'),
      gemini: standIn('gemini'),
      deepseek: standIn('deepseek'),
    };
    await saveGeoEngine(
      db,
      { engine: 'openai', apiKey: API_KEY, model: '', input: '', output: '', search: '' },
      actor,
      encryptionKey,
    );
    await testGeoEngine(db, 'openai', { encryptionKey, endpoints, adapters });
    await saveMonitoring(db, { frequency: 'weekly', monthlyLimit: LIMIT }, actor);
    await addPrompt(db, 'Who makes good pumps?', actor);
    promptId = (await listPrompts(db))[0]!.id;
    const run = await runGeoMonitor({ db, encryptionKey, endpoints, adapters }, {});
    expect(run).toMatchObject({ status: 'done', costMicros: ANSWER_COST });
    spent = (await monthSpend(db, monthOf(new Date()))).spentMicros;
    expect(spent).toBe(ANSWER_COST);

    // A crawler's visit with the address it came from.
    await recordCrawlerVisits(
      db,
      [{ path: '/en', userAgent: 'GPTBot/1.2', status: 200, ip: VISITOR }],
      {
        verifier: {
          verify: async () => ({ verified: false, reason: 'no_method' }),
        } as unknown as CrawlerVerifier,
      },
    );
    expect(await db.select().from(schema.crawlerVisits)).toHaveLength(1);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  /** Everything that is for those who manage the dashboards, as it would show in the data. */
  const secrets = () => [
    // Money: what was spent, what a run cost, the limit, a question's reservation.
    String(spent),
    String(ANSWER_COST),
    '3710000',
    LIMIT,
    String(geoCeilingMicros(GEO_ENGINE_INFO.openai.prices)),
    // Credentials, whole or in part.
    GOOGLE_EMAIL,
    FAKE_OAUTH_CLIENT.id,
    FAKE_OAUTH_CLIENT.secret,
    FAKE_OAUTH_CLIENT.secret.slice(-4),
    ...oauth.grants.keys(),
    API_KEY,
    API_KEY.slice(-4),
    '987654321',
    // Where a crawler's visit came from.
    VISITOR,
  ];

  const pages = (): {
    name: string;
    load: Load;
    path: string;
    params?: Record<string, string>;
  }[] => [
    { name: 'home', load: homeLoad as Load, path: '/' },
    { name: 'layout', load: layoutLoad as Load, path: '/insights?days=90' },
    { name: 'SEO tab', load: seoLoad as Load, path: '/insights?days=90' },
    { name: 'GEO tab', load: geoLoad as Load, path: '/insights/geo?days=90' },
    { name: 'question library', load: promptsLoad as Load, path: '/insights/geo/prompts' },
    {
      name: 'one question',
      load: promptLoad as Load,
      path: `/insights/geo/prompts/${promptId}`,
      params: { id: promptId },
    },
  ];

  it('hands an editor no money, no credential and no visitor address on any page', async () => {
    for (const page of pages()) {
      const data = await page.load(event(editor, page.path, page.params));
      const text = JSON.stringify(data);
      expect(text.length, page.name).toBeGreaterThan(10);
      for (const secret of secrets()) {
        expect(text.includes(secret), `${page.name} contains ${secret}`).toBe(false);
      }
      // Not under a name either, whatever the amount.
      expect(
        /micros|"cost":(?!null)|limit"|keyTail|secretTail|clientId|refreshToken|connectedBy|"ip"/i.test(
          text,
        ),
        page.name,
      ).toBe(false);
    }
  });

  it('still shows the editor the run itself, and the admin the money', async () => {
    const geo = (await geoLoad(event(editor, '/insights/geo?days=90'))) as {
      citations: { latest: Record<string, unknown> | null; cost: unknown };
    };
    expect(geo.citations.latest).toMatchObject({ status: 'done', answered: 1 });
    expect(geo.citations.cost).toBeNull();
    const managed = (await geoLoad(event(admin, '/insights/geo?days=90'))) as {
      citations: { cost: unknown };
    };
    expect(managed.citations.cost).toMatchObject({ spentMicros: spent, limitMicros: 3_710_000 });
    // The settings page is the admin's: it has the run's cost and the key's last characters.
    const settings = JSON.stringify(await settingsLoad(event(admin, '/insights/settings')));
    expect(settings).toContain(String(ANSWER_COST));
    expect(settings).toContain(API_KEY.slice(-4));
    expect(settings).not.toContain(API_KEY);
    // And of the Google authorization: who, with which client, and no secret.
    expect(settings).toContain(GOOGLE_EMAIL);
    expect(settings).toContain(FAKE_OAUTH_CLIENT.id);
    expect(settings).not.toContain(FAKE_OAUTH_CLIENT.secret);
    for (const refreshToken of oauth.grants.keys()) expect(settings).not.toContain(refreshToken);
  });

  it('offers "turn into a topic" only to who may use AI while that module is on', async () => {
    type Topics = { topics: Record<string, string> | null };
    const loads: { load: Load; path: string; params?: Record<string, string> }[] = [
      { load: seoLoad as Load, path: '/insights?days=90' },
      { load: geoLoad as Load, path: '/insights/geo?days=90' },
      {
        load: promptLoad as Load,
        path: `/insights/geo/prompts/${promptId}`,
        params: { id: promptId },
      },
    ];
    const topicsOf = async (user: AuthUser) => {
      const found: Topics['topics'][] = [];
      for (const { load, path, params } of loads) {
        found.push(((await load(event(user, path, params))) as Topics).topics);
      }
      return found;
    };
    const viewer = testUser('viewer', [INSIGHTS_VIEW]);
    const writer = testUser('writer', [INSIGHTS_VIEW, AI_USE]);
    const off = new Set(['ai']);
    // Without the permission, or with the module off, the dashboards are as they were.
    expect(await topicsOf(viewer)).toEqual([null, null, null]);
    expect(await topicsOf({ ...writer, inactiveModules: off })).toEqual([null, null, null]);
    expect(await topicsOf({ ...admin, inactiveModules: off })).toEqual([null, null, null]);
    expect(await topicsOf(writer)).toEqual([{}, {}, {}]);

    const actor = { id: (await db.select().from(schema.users))[0]!.id, ip: '198.51.100.9' };
    const keyword = await createBrief(
      db,
      { topic: 'Sizing a pump', origin: { kind: 'opportunity', text: 'pump sizing' } },
      actor,
    );
    const question = await createBrief(
      db,
      { topic: 'Good pumps', origin: { kind: 'question', text: 'Who makes good pumps?' } },
      actor,
    );
    // Keywords on the SEO tab, questions on the GEO tab and the question's own page.
    expect(await topicsOf(writer)).toEqual([
      { 'pump sizing': keyword },
      { 'who makes good pumps?': question },
      { 'who makes good pumps?': question },
    ]);
    expect(await topicsOf(admin)).toEqual(await topicsOf(writer));
    expect(await topicsOf(viewer)).toEqual([null, null, null]);
  });

  it("takes a handed-over topic from the address as anybody's text", async () => {
    type Start = { start: { topic: string; from: string } };
    const writer = testUser('writer', [AI_USE]);
    const start = async (query: string) =>
      ((await writingLoad(event(writer, `/ai/writing${query}`))) as Start).start;
    expect(await start('?from=question&topic=Who%20makes%20good%20pumps%3F')).toEqual({
      topic: 'Who makes good pumps?',
      from: 'question',
    });
    // An unknown source counts as typed in; control characters go, the length is a topic's.
    expect(await start(`?from=elsewhere&topic=a%00b%0D%0Ac${'x'.repeat(400)}`)).toEqual({
      topic: `a b c${'x'.repeat(295)}`,
      from: 'manual',
    });
    expect(await start('?from=opportunity')).toEqual({ topic: '', from: 'opportunity' });
    expect(await start('')).toEqual({ topic: '', from: 'manual' });
  });

  it('sends an admin who signs in with Google to Google, and nowhere else', async () => {
    // SvelteKit refuses a redirect to another site unless the action names it (docs/adr/0064).
    const sent = await Promise.resolve(
      settingsActions.googleConnect!(event(admin, '/insights/settings')),
    ).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(isRedirect(sent) && sent.status).toBe(303);
    const location = new URL((sent as { location: string }).location);
    expect(`${location.origin}${location.pathname}`).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    expect(location.searchParams.get('redirect_uri')).toBe(
      'http://cms.test/insights/settings/google/callback',
    );
    expect(location.searchParams.get('client_id')).toBe(FAKE_OAUTH_CLIENT.id);
  });
});
