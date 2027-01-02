// The insights module's first step (chapter 14, "看板"; chapters 4, 19 and 29; docs/adr/0055):
// its settings, the technical health panel, the frame of the data source check, and what an
// upgrade from 1.0 does to the switch. Integration test: needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModuleRegistry } from '@bluepax/core';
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
import { createLocalDriver } from '@bluepax/storage';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DATA_SOURCE_NAMES } from '#lib/insights.ts';
import { listAudit } from '../../audit.ts';
import { zonedDay } from '../../dashboard.ts';
import {
  activeModules,
  enabledOptionalModules,
  exportInstanceConfig,
  initializeInstance,
  instanceSettings,
  updateInstanceConfig,
} from '../../instance.ts';
import { grantArrivedModules, moduleSwitches, switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import type { MediaContext } from '../media/library.ts';
import { changeStatus, createPage, createTranslation } from '../pages/pages.ts';
import { recordNotFound, utcDay } from '../seo/not-found.ts';
import { InvalidInputError } from '../site/values.ts';
import { listRoles } from '../users/accounts.ts';
import { HEALTH_LIST_SIZE, notFoundHealth, publishingHealth } from './health.ts';
import {
  INSIGHTS_MANAGE,
  INSIGHTS_VIEW,
  insightsRange,
  readInsights,
  saveAiSources,
  saveInsights,
} from './settings.ts';
import {
  DATA_SOURCES,
  dataSourcesCheck,
  type DataSource,
  type DataSourceState,
} from './sources.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const DAY = 86_400_000;
/** What citation monitoring adds to the section (docs/adr/0060), untouched here. */
const GEO_DEFAULTS = {
  competitors: [],
  monitoring: { frequency: 'weekly', monthlyLimit: null },
};
const answers = {
  name: 'Example',
  contentLanguages: ['en', 'ar'],
  primaryLanguage: 'en',
  adminLocale: 'en' as const,
  frontendBaseUrl: 'https://www.example.com',
};
const admin = {
  email: 'owner@example.com',
  displayName: 'Owner',
  password: 'a long enough password',
  locale: 'en' as const,
};

describe('insightsRange', () => {
  it('takes 7, 28 or 90 from the address and 28 for anything else', () => {
    const range = (query: string) => insightsRange(new URL(`http://cms.test/insights${query}`));
    expect(range('?days=7')).toBe(7);
    expect(range('?days=90')).toBe(90);
    expect(range('')).toBe(28);
    expect(range('?days=30')).toBe(28);
    expect(range('?days=7x')).toBe(28);
    expect(range('?days=')).toBe(28);
  });
});

describe('insights manifest', () => {
  it('lets editors view and only admins manage', () => {
    expect(registry.get('insights')).toMatchObject({
      version: '1.1.0',
      permissions: [
        { name: INSIGHTS_VIEW, kind: 'content' },
        { name: INSIGHTS_MANAGE, kind: 'settings' },
      ],
      menu: [{ label: 'nav_insights', href: '/insights', permission: INSIGHTS_VIEW }],
    });
    expect(registry.editorPermissions(['insights'])).toEqual([INSIGHTS_VIEW]);
  });

  // Each data source of 1.1 joins this list with its feature (docs/adr/0058: Search Console).
  it('ships with Search Console, GA4 and citation monitoring as its data sources', () => {
    expect(DATA_SOURCES.map((source) => [source.key, source.lateAfterMs])).toEqual([
      ['gsc', 60 * 3600_000],
      ['ga4', 60 * 3600_000],
      // A weekly run and three days; the frequency that is set takes its place (docs/adr/0060).
      ['citations', 10 * 24 * 3600_000],
    ]);
    // The system status names each of them.
    for (const source of DATA_SOURCES) expect(DATA_SOURCE_NAMES[source.key]).toBeTruthy();
  });
});

describe.skipIf(!baseUrl)('insights', { timeout: 60_000 }, () => {
  const pools: ReturnType<typeof createPool>[] = [];
  const roots: string[] = [];

  async function instance(name: string, type: 'corporate' | 'blog', with_ = registry) {
    const pool = createPool(await freshTestDatabase(baseUrl!, name), 3);
    pools.push(pool);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    const db = createDatabase(pool);
    const { adminId } = await initializeInstance(db, configFromPreset({ ...answers, type }), {
      registry: with_,
      source: 'wizard',
      admin,
    });
    return { pool, db, actor: { id: adminId!, ip: '203.0.113.7' } };
  }

  const editorPermissions = async (db: Database) =>
    (await listRoles(db)).find((role) => role.key === 'editor')!.permissions;

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  it('is on from the preset on a new instance, with the editor’s permission', async () => {
    for (const type of ['corporate', 'blog'] as const) {
      const { db } = await instance(`insights_new_${type}`, type);
      expect((await activeModules(db, registry)).has('insights')).toBe(true);
      expect(await editorPermissions(db)).toContain(INSIGHTS_VIEW);
      expect(await editorPermissions(db)).not.toContain(INSIGHTS_MANAGE);
      expect((await exportInstanceConfig(db)).insights).toEqual({
        defaultCountry: '',
        aiSources: [],
        competitors: [],
        monitoring: { frequency: 'weekly', monthlyLimit: null },
      });
      // The upgrade's audit entry is not written on an instance that never upgraded.
      const audits = await listAudit(db, { limit: 100 });
      expect(audits.filter((entry) => entry.action === 'site.module_disable')).toEqual([]);
    }
  });

  it('stores the default country, audits a change, and refuses what is not a country', async () => {
    const { db, actor } = await instance('insights_settings', 'corporate');
    const audits = async () =>
      (await listAudit(db, { limit: 50 })).filter((entry) => entry.action === 'insights.update');
    expect(await readInsights(db)).toEqual({
      defaultCountry: '',
      aiSources: [],
      ...GEO_DEFAULTS,
      brandTerms: [],
    });

    expect(await saveInsights(db, { defaultCountry: 'de' }, actor)).toEqual({
      defaultCountry: 'DE',
      aiSources: [],
      ...GEO_DEFAULTS,
    });
    expect((await readInsights(db)).defaultCountry).toBe('DE');
    expect(await audits()).toMatchObject([
      {
        actorEmail: 'owner@example.com',
        targetType: 'settings',
        targetId: 'insights',
        details: { changed: ['defaultCountry'], defaultCountry: 'DE' },
        ip: '203.0.113.7',
      },
    ]);
    // Saving the same again changes nothing and audits nothing.
    await saveInsights(db, { defaultCountry: 'DE' }, actor);
    expect(await audits()).toHaveLength(1);

    for (const bad of ['Germany', 'XX', 'D', '12']) {
      const error = await saveInsights(db, { defaultCountry: bad }, actor).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, bad).toBeInstanceOf(InvalidInputError);
      expect((error as InvalidInputError).fields).toEqual(['defaultCountry']);
    }
    expect((await readInsights(db)).defaultCountry).toBe('DE');
    expect(await saveInsights(db, { defaultCountry: '' }, actor)).toEqual({
      defaultCountry: '',
      aiSources: [],
      ...GEO_DEFAULTS,
    });
    expect(await audits()).toHaveLength(2);

    // The brand terms are the site's; the settings stay while the module is off.
    await updateInstanceConfig(db, (config) => ({
      ...config,
      site: { ...config.site, brandTerms: ['Example', 'Example Corp'] },
      insights: { ...config.insights, defaultCountry: 'SG' },
    }));
    expect(await readInsights(db)).toEqual({
      defaultCountry: 'SG',
      aiSources: [],
      ...GEO_DEFAULTS,
      brandTerms: ['Example', 'Example Corp'],
    });
    await switchModule(db, registry, { id: 'insights', enabled: false }, actor);
    expect((await activeModules(db, registry)).has('insights')).toBe(false);
    const kept = { defaultCountry: 'SG', aiSources: [], ...GEO_DEFAULTS };
    expect((await instanceSettings(db)).insights).toEqual(kept);
    expect((await exportInstanceConfig(db)).insights).toEqual(kept);
  });

  it('stores the added AI sources line by line, audits a change, refuses what is no host', async () => {
    const { db, actor } = await instance('insights_ai_sources', 'corporate');
    const audits = async () =>
      (await listAudit(db, { limit: 50 })).filter((entry) => entry.action === 'insights.update');
    expect(
      await saveAiSources(db, 'Chat.Example.com\r\n\n https://ai.example.org/ask \n', actor),
    ).toEqual(['chat.example.com', 'ai.example.org']);
    expect((await readInsights(db)).aiSources).toEqual(['chat.example.com', 'ai.example.org']);
    expect(await audits()).toMatchObject([
      { details: { changed: ['aiSources'], aiSources: ['chat.example.com', 'ai.example.org'] } },
    ]);
    await saveAiSources(db, 'chat.example.com\nai.example.org', actor);
    expect(await audits()).toHaveLength(1);
    // The default country is saved on its own and leaves the list alone.
    await saveInsights(db, { defaultCountry: 'DE' }, actor);
    expect((await readInsights(db)).aiSources).toEqual(['chat.example.com', 'ai.example.org']);

    const many = Array.from({ length: 51 }, (_, i) => `a${i}.example.com`).join('\n');
    for (const bad of ['not a host', 'chat.example.com\nlocalhost', many]) {
      const error = await saveAiSources(db, bad, actor).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(InvalidInputError);
      expect((error as InvalidInputError).fields).toEqual(['aiSources']);
    }
    expect((await readInsights(db)).aiSources).toHaveLength(2);
    expect(await saveAiSources(db, '', actor)).toEqual([]);
  });

  it('ranks the 404 addresses of the range and counts them per UTC day', async () => {
    const { db } = await instance('insights_not_found', 'blog');
    const now = new Date('2026-12-23T10:00:00Z');
    const empty = await notFoundHealth(db, 7, now);
    expect(empty).toMatchObject({ top: [], paths: 0, hits: 0 });
    expect(empty.daily.map((day) => day.day)).toEqual([
      '2026-12-17',
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
    ]);
    expect(empty.daily.every((day) => day.count === 0)).toBe(true);

    const report = (paths: string[], at: Date) =>
      recordNotFound(
        db,
        paths.map((path) => ({ path })),
        at,
      );
    await report(['/a', '/a', '/a', '/b'], now);
    await report(['/a', '/c'], new Date(now.getTime() - 2 * DAY));
    // Just inside 7 days, and outside of them.
    await report(['/edge'], new Date('2026-12-17T00:00:01Z'));
    await report(['/old', '/old'], new Date('2026-12-16T23:59:59Z'));
    await report(
      Array.from({ length: HEALTH_LIST_SIZE + 2 }, (_, n) => `/many-${n}`),
      new Date(now.getTime() - DAY),
    );

    const week = await notFoundHealth(db, 7, now);
    expect(week.hits).toBe(4 + 2 + 1 + HEALTH_LIST_SIZE + 2);
    expect(week.paths).toBe(4 + HEALTH_LIST_SIZE + 2);
    expect(week.top).toHaveLength(HEALTH_LIST_SIZE);
    expect(week.top[0]).toMatchObject({ path: '/a', hits: 4, days: 2 });
    expect(week.daily.map((day) => day.count)).toEqual([1, 0, 0, 0, 2, HEALTH_LIST_SIZE + 2, 4]);
    expect(week.daily.at(-1)!.day).toBe(utcDay(now));
    // The sum of the days is the number above the chart.
    expect(week.daily.reduce((sum, day) => sum + day.count, 0)).toBe(week.hits);

    const month = await notFoundHealth(db, 28, now);
    expect(month.daily).toHaveLength(28);
    expect(month.hits).toBe(week.hits + 2);
    expect(month.paths).toBe(week.paths + 1);
    expect((await notFoundHealth(db, 90, now)).daily).toHaveLength(90);
  });

  it('lists what was published in the range and counts it per day of the viewer', async () => {
    const { db, actor } = await instance('insights_publishing', 'blog');
    const root = await mkdtemp(join(tmpdir(), 'bluepax-insights-'));
    roots.push(root);
    const ctx: MediaContext = {
      db,
      storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }),
    };
    const settings = await instanceSettings(db);
    const active = await activeModules(db, registry);
    const zone = 'Pacific/Auckland';
    const health = (extra: Partial<Parameters<typeof publishingHealth>[0]> = {}) =>
      publishingHealth({
        db,
        active,
        editable: ['page', 'post'],
        timeZone: zone,
        languages: settings.languages.content,
        days: 7,
        ...extra,
      });

    const nothing = await health();
    expect(nothing).toMatchObject({ latest: [], total: 0 });
    expect(nothing.daily).toHaveLength(7);
    expect(nothing.daily.at(-1)!.day).toBe(zonedDay(new Date(), zone));

    const about = await createPage(ctx, { locale: 'en', title: 'About', slug: 'about' }, actor);
    await changeStatus(db, about, 'en', 'publish', actor);
    await createTranslation(ctx, about, { locale: 'ar', title: 'من نحن', slug: 'about' }, actor);
    await changeStatus(db, about, 'ar', 'publish', actor);
    const gone = await createPage(ctx, { locale: 'en', title: 'Gone', slug: 'gone' }, actor);
    await changeStatus(db, gone, 'en', 'publish', actor);
    await changeStatus(db, gone, 'en', 'unpublish', actor);
    await createPage(ctx, { locale: 'en', title: 'Draft', slug: 'draft' }, actor);
    // Published long ago: outside every range.
    const old = await createPage(ctx, { locale: 'en', title: 'Old', slug: 'old' }, actor);
    await changeStatus(db, old, 'en', 'publish', actor);
    await db
      .update(schema.revisions)
      .set({ publishedAt: new Date(Date.now() - 120 * DAY) })
      .where(and(eq(schema.revisions.entityType, 'page'), eq(schema.revisions.entityId, old)));

    const week = await health();
    // Three publications in the range; the one taken offline counts, but is not listed.
    expect(week.total).toBe(3);
    expect(week.daily.at(-1)).toEqual({ day: zonedDay(new Date(), zone), count: 3 });
    expect(week.daily.slice(0, -1).every((day) => day.count === 0)).toBe(true);
    expect(week.latest.map((entry) => [entry.title, entry.locale, entry.dir]).sort()).toEqual([
      ['About', 'en', 'ltr'],
      ['من نحن', 'ar', 'rtl'],
    ]);
    expect(week.latest.every((entry) => entry.href?.startsWith('/pages/'))).toBe(true);
    expect((await health({ days: 90 })).total).toBe(3);

    // An account that may not edit pages sees the titles without links.
    const viewer = await health({ editable: [] });
    expect(viewer.latest.map((entry) => entry.href)).toEqual([null, null]);
    expect(viewer.total).toBe(3);
    // Kinds of modules that are off are left out.
    const none = await health({ active: new Set(['site']) as never });
    expect(none).toMatchObject({ latest: [], total: 0 });
    expect(none.daily).toHaveLength(7);
  });

  it('judges the data sources: unconfigured is fine, a failure or silence warns', async () => {
    const { db } = await instance('insights_sources', 'blog');
    const now = new Date('2026-12-23T10:00:00Z');
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const source = (key: string, state: DataSourceState | null): DataSource => ({
      key,
      lateAfterMs: 2 * DAY,
      state: async () => state,
    });
    const fresh: DataSourceState = {
      configuredAt: ago(30 * DAY),
      lastSuccessAt: ago(DAY),
      lastAttemptAt: ago(DAY),
      error: null,
    };

    expect(await dataSourcesCheck(db, now)).toEqual({
      status: 'ok',
      reasons: ['not_configured'],
      sources: [],
    });
    expect(await dataSourcesCheck(db, now, [source('gsc', null), source('ga4', null)])).toEqual({
      status: 'ok',
      reasons: ['not_configured'],
      sources: [],
    });

    // One configured and well: ok without a reason; the unconfigured one is left out.
    expect(await dataSourcesCheck(db, now, [source('gsc', fresh), source('ga4', null)])).toEqual({
      status: 'ok',
      reasons: [],
      sources: [
        {
          key: 'gsc',
          status: 'ok',
          reasons: [],
          lastSuccessAt: ago(DAY).toISOString(),
          lastAttemptAt: ago(DAY).toISOString(),
          error: null,
        },
      ],
    });

    const failed = { ...fresh, lastAttemptAt: ago(60_000), error: 'unauthorized' };
    const silent = { ...fresh, lastSuccessAt: ago(3 * DAY) };
    const never = {
      configuredAt: ago(3 * DAY),
      lastSuccessAt: null,
      lastAttemptAt: null,
      error: null,
    };
    const justSetUp = { ...never, configuredAt: ago(60_000) };
    const check = await dataSourcesCheck(db, now, [
      source('gsc', failed),
      source('ga4', silent),
      source('openai', never),
      source('perplexity', justSetUp),
    ]);
    expect(check.status).toBe('warn');
    expect(check.reasons).toEqual(['sync_failed', 'sync_late']);
    expect(check.sources.map((s) => [s.key, s.status, s.reasons])).toEqual([
      ['gsc', 'warn', ['sync_failed']],
      ['ga4', 'warn', ['sync_late']],
      ['openai', 'warn', ['sync_late']],
      // A source that was only just set up is not late yet.
      ['perplexity', 'ok', []],
    ]);
    expect(check.sources[0]).toMatchObject({ error: 'unauthorized' });
    // Never `fail`: the dashboards keep showing what they have.
    expect(check.sources.some((s) => (s.status as string) === 'fail')).toBe(false);
  });

  // Chapter 29 and chapter 4, "模块开关": an instance that comes from 1.0 has the preset's switch
  // for `insights` stored from before the module existed. The migration of 1.1 switches it off
  // once and says so in the audit log; the admin's first switch is the module's first time on.
  describe('upgrade from 1.0', () => {
    const upgrade = async (pool: ReturnType<typeof createPool>) => {
      const file = join(migrations, 'core', '0012_new_modules_start_off.sql');
      for (const statement of (await readFile(file, 'utf8')).split('--> statement-breakpoint')) {
        await pool.query(statement);
      }
    };
    /** The modules of 1.0: everything but insights. */
    const v10 = () => {
      const old = new ModuleRegistry();
      for (const module of registry.all()) if (module.id !== 'insights') old.register(module);
      return old;
    };
    const switchAudits = async (db: Database) =>
      (await listAudit(db, { limit: 100 })).filter(
        (entry) => entry.targetId === 'insights' && entry.action.startsWith('site.module_'),
      );

    it('switches the module off once, audited, and leaves the first switch to the admin', async () => {
      const { pool, db, actor } = await instance('insights_upgrade', 'corporate', v10());
      // As 1.0 left it: stored on by the preset, never active, the editor without its permission.
      expect(await enabledOptionalModules(db)).toContain('insights');
      const row = async () =>
        (
          await db
            .select()
            .from(schema.instanceModules)
            .where(eq(schema.instanceModules.moduleId, 'insights'))
        )[0]!;
      expect(await row()).toMatchObject({ enabled: true, editorGrantedAt: null });
      expect(await editorPermissions(db)).not.toContain(INSIGHTS_VIEW);
      const others = (await enabledOptionalModules(db)).filter((id) => id !== 'insights');

      await upgrade(pool);
      expect(await row()).toMatchObject({ enabled: false, editorGrantedAt: null });
      // Nothing else is touched: the other switches, `ai` included, stay as they were.
      expect(await enabledOptionalModules(db)).toEqual(others);
      expect(others).toContain('ai');
      expect(await switchAudits(db)).toMatchObject([
        {
          action: 'site.module_disable',
          actorEmail: null,
          targetType: 'module',
          details: { reason: 'upgrade', version: '1.1' },
        },
      ]);

      // The first start of 1.1: the module's code is there, but it is off — no grant, no menu.
      expect((await grantArrivedModules(db, registry)).map((grant) => grant.module)).not.toContain(
        'insights',
      );
      expect((await activeModules(db, registry)).has('insights')).toBe(false);
      expect(await editorPermissions(db)).not.toContain(INSIGHTS_VIEW);
      expect((await moduleSwitches(db, registry)).find((m) => m.id === 'insights')).toMatchObject({
        available: true,
        enabled: false,
        active: false,
      });

      // The admin switches it on: its first time, so the editor role gets the content permission.
      expect(await switchModule(db, registry, { id: 'insights', enabled: true }, actor)).toEqual({
        changed: true,
        granted: [INSIGHTS_VIEW],
        blocksAdded: [],
      });
      expect(await editorPermissions(db)).toContain(INSIGHTS_VIEW);
      expect(await editorPermissions(db)).not.toContain(INSIGHTS_MANAGE);
      expect((await row()).editorGrantedAt).toBeInstanceOf(Date);
      expect((await switchAudits(db)).map((entry) => entry.action)).toEqual([
        'site.module_enable',
        'site.module_disable',
      ]);

      // Running the statements again (they never do; this proves "once") changes nothing now
      // that an admin has decided, and writes no second entry.
      await upgrade(pool);
      expect(await row()).toMatchObject({ enabled: true });
      expect(await switchAudits(db)).toHaveLength(2);
      // Off by the admin stays off, on by the admin stays on, across later starts.
      await switchModule(db, registry, { id: 'insights', enabled: false }, actor);
      await upgrade(pool);
      await grantArrivedModules(db, registry);
      expect(await row()).toMatchObject({ enabled: false });
      expect(await switchAudits(db)).toHaveLength(3);
    });

    it('leaves an instance alone that had the module off or never stored it', async () => {
      const { pool, db } = await instance('insights_upgrade_off', 'blog', v10());
      await db
        .update(schema.instanceModules)
        .set({ enabled: false })
        .where(eq(schema.instanceModules.moduleId, 'insights'));
      await upgrade(pool);
      expect(await switchAudits(db)).toEqual([]);
      await db
        .delete(schema.instanceModules)
        .where(eq(schema.instanceModules.moduleId, 'insights'));
      await upgrade(pool);
      expect(await switchAudits(db)).toEqual([]);
      expect(await enabledOptionalModules(db)).not.toContain('insights');
    });

    it('keeps the first 20 brand terms of a longer list, so the configuration still reads', async () => {
      const { pool, db } = await instance('insights_upgrade_terms', 'blog', v10());
      const terms = Array.from({ length: 25 }, (_, n) => `Brand ${n + 1}`);
      const stored = async () =>
        (await db.select().from(schema.settings).where(eq(schema.settings.key, 'site')))[0]!
          .value as { brandTerms: string[]; name: string };
      const before = await stored();
      // 1.0 had no limit: write the long list the way it would have been stored.
      await db
        .update(schema.settings)
        .set({ value: { ...before, brandTerms: terms } })
        .where(eq(schema.settings.key, 'site'));
      await expect(instanceSettings(db)).rejects.toThrow();

      await upgrade(pool);
      expect((await stored()).brandTerms).toEqual(terms.slice(0, 20));
      expect((await stored()).name).toBe(before.name);
      expect((await instanceSettings(db)).site.brandTerms).toHaveLength(20);
      // What went is in the audit log, so the admin can choose again (docs/adr/0056).
      const cuts = async () =>
        (await listAudit(db, { limit: 100 })).filter(
          (entry) => entry.action === 'site.update' && entry.targetId === 'site',
        );
      expect(await cuts()).toHaveLength(1);
      expect((await cuts())[0]).toMatchObject({
        actorName: null,
        targetType: 'settings',
        details: {
          reason: 'upgrade',
          version: '1.1',
          changed: ['brandTerms'],
          removedBrandTerms: terms.slice(20),
        },
      });

      // A list within the limit is not rewritten, and nothing more is logged.
      await db
        .update(schema.settings)
        .set({ value: { ...before, brandTerms: ['One', 'Two'] } })
        .where(eq(schema.settings.key, 'site'));
      await upgrade(pool);
      expect((await stored()).brandTerms).toEqual(['One', 'Two']);
      expect(await cuts()).toHaveLength(1);
    });
  });
});
