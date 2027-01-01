import { fileURLToPath } from 'node:url';
import { defineModule, ModuleRegistry } from '@bluepax/core';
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
import { isHttpError } from '@sveltejs/kit';
import { desc, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { listAudit } from './audit.ts';
import { emptySeo } from './content/seo.ts';
import { requirePermission } from './guard.ts';
import {
  activeModules,
  enabledOptionalModules,
  exportInstanceConfig,
  initializeInstance,
} from './instance.ts';
import {
  grantArrivedModules,
  inactiveModules,
  moduleSwitches,
  ModuleSwitchError,
  switchModule,
  whileModuleActive,
} from './module-switches.ts';
import { migrationSetNames, registry as appRegistry } from './modules.ts';
import { rotateWebhookSecret, saveWebhookSettings } from './modules/api/webhooks.ts';
import { blockOffer } from './modules/pages/blocks.ts';
import { listRoles, updateRole } from './modules/users/accounts.ts';
import { can } from './modules/users/auth.ts';
import { testUser } from './testing.ts';

// Chapter 4, "模块开关"; chapter 28: a module that is switched off has no menu, permissions,
// endpoints, `/site` fields or blocks, and its data is still there when it comes back
// (docs/adr/0035). Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));

const pagesOnly = defineModule({
  id: 'pages',
  version: '1.0.0',
  permissions: [{ name: 'pages.edit', kind: 'content' }],
  blocks: ['hero', 'rich-text', 'contact-cta'],
});
const regions = defineModule({
  id: 'regions',
  version: '1.0.0',
  dependsOn: ['pages'],
  permissions: [{ name: 'regions.manage', kind: 'settings' }],
  blocks: ['service-network'],
});
const catalog = defineModule({
  id: 'catalog',
  version: '1.0.0',
  dependsOn: ['pages'],
  permissions: [
    { name: 'catalog.edit', kind: 'content' },
    { name: 'catalog.types', kind: 'settings' },
  ],
  blocks: ['category-entry', 'catalog-list'],
});
const inquiries = defineModule({
  id: 'inquiries',
  version: '1.0.0',
  dependsOn: ['catalog'],
  permissions: [{ name: 'inquiries.edit', kind: 'content' }],
});
/** A version that has the three corporate modules; `insights`, `ai` and `tracking` have no code. */
const future = () =>
  new ModuleRegistry().register(pagesOnly).register(regions).register(catalog).register(inquiries);

const answers = {
  name: 'Example Site',
  contentLanguages: ['en', 'zh-CN'],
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

describe.skipIf(!baseUrl)('module switches', { timeout: 30_000 }, () => {
  const pools: ReturnType<typeof createPool>[] = [];

  async function instance(
    name: string,
    type: 'corporate' | 'blog',
    registry: ModuleRegistry,
  ): Promise<{ db: Database; actor: { id: string; ip: null } }> {
    const pool = createPool(await freshTestDatabase(baseUrl!, name), 2);
    pools.push(pool);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    const db = createDatabase(pool);
    const { adminId } = await initializeInstance(db, configFromPreset({ ...answers, type }), {
      registry,
      source: 'wizard',
      admin,
    });
    return { db, actor: { id: adminId!, ip: null } };
  }

  const refusal = async (run: Promise<unknown>) => {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ModuleSwitchError);
    const { code, details } = error as ModuleSwitchError;
    return { code, details };
  };

  const editorPermissions = async (db: Database) =>
    (await listRoles(db)).find((role) => role.key === 'editor')!.permissions;

  const siteUpdates = async (db: Database) =>
    (
      await db
        .select({ id: schema.webhookDeliveries.id })
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.event, 'site.updated'))
    ).length;

  /** A page language version with the given blocks, written as the pages module stores them. */
  async function pageWith(db: Database, slug: string, blocks: { type: string; data: object }[]) {
    const [page] = await db.insert(schema.pages).values({}).returning({ id: schema.pages.id });
    const [translation] = await db
      .insert(schema.pagesTranslations)
      .values({
        entityId: page!.id,
        locale: 'en',
        slug,
        title: slug,
        status: 'published',
        seo: emptySeo(),
      })
      .returning({ id: schema.pagesTranslations.id });
    await db.insert(schema.pageBlocks).values(
      blocks.map((block, sortOrder) => ({
        translationId: translation!.id,
        sortOrder,
        type: block.type,
        data: block.data,
      })),
    );
  }

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it('lists every optional module; only those with code can be switched', async () => {
    const { db, actor } = await instance('switch_list', 'corporate', appRegistry);
    const list = await moduleSwitches(db, appRegistry);
    expect(list.map((m) => m.id)).toEqual([
      'catalog',
      'inquiries',
      'regions',
      'tracking',
      'insights',
      'ai',
    ]);
    // Since 1.3 every optional module has code (docs/adr/0074).
    expect(list.every((m) => m.available)).toBe(true);
    expect(list.find((m) => m.id === 'tracking')).toMatchObject({ enabled: true, active: true });
    expect(list.find((m) => m.id === 'catalog')).toMatchObject({ enabled: true, active: true });
    expect(list.find((m) => m.id === 'inquiries')).toMatchObject({ enabled: true, active: true });
    // A new instance has `insights` on from its preset (chapter 29).
    expect(list.find((m) => m.id === 'insights')).toMatchObject({
      available: true,
      enabled: true,
      active: true,
    });
    // So has `ai`, since 1.3.
    expect(list.find((m) => m.id === 'ai')).toMatchObject({
      available: true,
      enabled: true,
      active: true,
    });

    // A version without the code of a module keeps what the preset stored and cannot switch it.
    const older = new ModuleRegistry();
    for (const module of appRegistry.all()) if (module.id !== 'ai') older.register(module);
    expect((await moduleSwitches(db, older)).find((m) => m.id === 'ai')).toMatchObject({
      available: false,
      enabled: true,
      active: false,
    });
    expect(await refusal(switchModule(db, older, { id: 'ai', enabled: false }, actor))).toEqual({
      code: 'module_unavailable',
      details: {},
    });
    expect(
      await refusal(switchModule(db, appRegistry, { id: 'pages', enabled: false }, actor)),
    ).toEqual({ code: 'unknown_module', details: {} });
    expect(
      await refusal(switchModule(db, appRegistry, { id: 'shop', enabled: true }, actor)),
    ).toEqual({
      code: 'unknown_module',
      details: {},
    });
    // Nothing was written, and the stored switches of the modules without code are untouched.
    expect(await enabledOptionalModules(db)).toEqual([
      'ai',
      'catalog',
      'inquiries',
      'insights',
      'regions',
      'tracking',
    ]);
  });

  it('switches tracking off and on: registry answers, audit, site.updated, settings kept', async () => {
    const { db, actor } = await instance('switch_tracking', 'blog', appRegistry);
    await saveWebhookSettings(
      db,
      { url: 'https://www.example.com/hook', allowPrivate: false },
      actor,
    );
    await rotateWebhookSecret(db, Buffer.alloc(32, 3), actor);
    const before = await siteUpdates(db);
    expect((await activeModules(db, appRegistry)).has('tracking')).toBe(true);
    // A blog does not enable the other optional modules this version has.
    expect(await inactiveModules(db, appRegistry)).toEqual(
      new Set(['catalog', 'inquiries', 'regions']),
    );

    expect(await switchModule(db, appRegistry, { id: 'tracking', enabled: false }, actor)).toEqual({
      changed: true,
      granted: [],
      blocksAdded: [],
    });
    expect((await activeModules(db, appRegistry)).has('tracking')).toBe(false);
    expect(await inactiveModules(db, appRegistry)).toEqual(
      new Set(['catalog', 'inquiries', 'regions', 'tracking']),
    );
    const exported = await exportInstanceConfig(db);
    expect(exported.modules.enabled).toEqual(['ai', 'insights']);
    // The section stays in the configuration while the module is off.
    expect(exported.tracking).toEqual({
      gtmContainerId: '',
      headCode: '',
      bodyCode: '',
      disabledEvents: [],
      cspDomains: [],
    });
    expect(await siteUpdates(db)).toBe(before + 1);
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'site.module_disable',
      targetType: 'module',
      targetId: 'tracking',
      details: { pagesUsingBlocks: 0 },
    });

    // The same switch again changes nothing and is not logged or announced.
    expect(await switchModule(db, appRegistry, { id: 'tracking', enabled: false }, actor)).toEqual({
      changed: false,
      granted: [],
      blocksAdded: [],
    });
    expect(await siteUpdates(db)).toBe(before + 1);

    await switchModule(db, appRegistry, { id: 'tracking', enabled: true }, actor);
    expect((await activeModules(db, appRegistry)).has('tracking')).toBe(true);
    expect(await siteUpdates(db)).toBe(before + 2);
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'site.module_enable',
      targetId: 'tracking',
      details: { editorPermissions: [], blocksAdded: [] },
    });
  });

  it('refuses a switch that would break a dependency, either way', async () => {
    const registry = future();
    const { db, actor } = await instance('switch_dependencies', 'blog', registry);
    // The blog preset has neither catalog nor inquiries.
    expect(
      await refusal(switchModule(db, registry, { id: 'inquiries', enabled: true }, actor)),
    ).toEqual({ code: 'module_dependencies', details: { modules: ['catalog'] } });
    await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
    await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
    expect((await moduleSwitches(db, registry)).find((m) => m.id === 'catalog')).toMatchObject({
      active: true,
      requiredBy: ['inquiries'],
    });
    expect(
      await refusal(switchModule(db, registry, { id: 'catalog', enabled: false }, actor)),
    ).toEqual({ code: 'module_dependents', details: { modules: ['inquiries'] } });
    await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
    await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
    expect(await enabledOptionalModules(db)).toEqual(['ai', 'insights', 'tracking']);
  });

  it('asks before switching off a module whose blocks are in use, and keeps the blocks', async () => {
    const registry = future();
    const { db, actor } = await instance('switch_blocks', 'corporate', registry);
    await pageWith(db, 'network', [
      { type: 'rich-text', data: {} },
      { type: 'service-network', data: {} },
      { type: 'service-network', data: {} },
    ]);
    await pageWith(db, 'offices', [{ type: 'service-network', data: {} }]);
    // Features of other blocks that need a module count for that module only.
    await pageWith(db, 'home', [
      { type: 'hero', data: { selector: { type: 'products' } } },
      { type: 'contact-cta', data: { showForm: true, businessType: null } },
    ]);
    await pageWith(db, 'plain', [
      { type: 'hero', data: { selector: null } },
      { type: 'contact-cta', data: { showForm: false, businessType: null } },
    ]);
    const config = await exportInstanceConfig(db);
    const offered = async () =>
      blockOffer(config, registry, await activeModules(db, registry)).blocks;
    expect(await offered()).toContain('service-network');

    // Two language versions use the block; a wrong or missing count does not switch.
    expect(
      await refusal(switchModule(db, registry, { id: 'regions', enabled: false }, actor)),
    ).toEqual({ code: 'confirm_required', details: { count: 2 } });
    expect(
      await refusal(
        switchModule(db, registry, { id: 'regions', enabled: false, confirm: 1 }, actor),
      ),
    ).toEqual({ code: 'confirm_required', details: { count: 2 } });
    expect((await activeModules(db, registry)).has('regions')).toBe(true);

    await switchModule(db, registry, { id: 'regions', enabled: false, confirm: 2 }, actor);
    expect(await offered()).not.toContain('service-network');
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'site.module_disable',
      targetId: 'regions',
      details: { pagesUsingBlocks: 2 },
    });
    const stored = await db
      .select({ type: schema.pageBlocks.type })
      .from(schema.pageBlocks)
      .where(eq(schema.pageBlocks.type, 'service-network'));
    expect(stored).toHaveLength(3);

    await switchModule(db, registry, { id: 'regions', enabled: true }, actor);
    expect(await offered()).toContain('service-network');

    // inquiries: the contact form on one page; catalog: Hero's selector bar on one page.
    expect(
      await refusal(switchModule(db, registry, { id: 'inquiries', enabled: false }, actor)),
    ).toEqual({ code: 'confirm_required', details: { count: 1 } });
    await switchModule(db, registry, { id: 'inquiries', enabled: false, confirm: 1 }, actor);
    expect(
      await refusal(switchModule(db, registry, { id: 'catalog', enabled: false }, actor)),
    ).toEqual({ code: 'confirm_required', details: { count: 1 } });
  });

  it('gives the editor role a module’s content permissions the first time it is on, never again', async () => {
    const registry = future();
    const { db, actor } = await instance('switch_grant', 'blog', registry);
    expect(await editorPermissions(db)).toEqual(['pages.edit']);

    expect(await switchModule(db, registry, { id: 'catalog', enabled: true }, actor)).toEqual({
      changed: true,
      granted: ['catalog.edit'],
      // The blog preset has none of the module blocks: they come with the first switch.
      blocksAdded: ['category-entry', 'catalog-list'],
    });
    expect(await editorPermissions(db)).toEqual(['catalog.edit', 'pages.edit']);
    // Settings permissions are never granted; a module without content permissions grants none.
    expect(await switchModule(db, registry, { id: 'regions', enabled: true }, actor)).toEqual({
      changed: true,
      granted: [],
      blocksAdded: ['service-network'],
    });
    expect((await exportInstanceConfig(db)).blocks.available.slice(6, 10)).toEqual([
      'category-entry',
      'catalog-list',
      'featured-posts',
      'service-network',
    ]);

    // The admin takes the permission away; later switches leave the role alone.
    const editor = (await listRoles(db)).find((role) => role.key === 'editor')!;
    await updateRole(db, editor.id, { name: editor.name, permissions: ['pages.edit'] });
    await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
    expect(await switchModule(db, registry, { id: 'catalog', enabled: true }, actor)).toEqual({
      changed: true,
      granted: [],
      blocksAdded: [],
    });
    expect(await editorPermissions(db)).toEqual(['pages.edit']);

    // A module that waits for its dependency is granted when it becomes active.
    await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
    await db
      .update(schema.instanceModules)
      .set({ enabled: true })
      .where(eq(schema.instanceModules.moduleId, 'inquiries'));
    expect(await grantArrivedModules(db, registry)).toEqual([]);
    expect(await switchModule(db, registry, { id: 'catalog', enabled: true }, actor)).toEqual({
      changed: true,
      granted: ['inquiries.edit'],
      blocksAdded: [],
    });
  });

  it('grants at startup when a new version brings the code of a module that was already on', async () => {
    // Initialised by a version without catalog: the corporate preset switched it on anyway.
    const old = new ModuleRegistry().register(pagesOnly);
    const { db } = await instance('switch_arrived', 'corporate', old);
    expect(await editorPermissions(db)).toEqual(['pages.edit']);
    expect(await grantArrivedModules(db, old)).toEqual([]);

    const registry = future();
    expect(await grantArrivedModules(db, registry)).toEqual([
      { module: 'catalog', permissions: ['catalog.edit'] },
      { module: 'inquiries', permissions: ['inquiries.edit'] },
      { module: 'regions', permissions: [] },
    ]);
    expect(await editorPermissions(db)).toEqual(['catalog.edit', 'inquiries.edit', 'pages.edit']);
    const logged = await db
      .select({ action: schema.auditLog.action, targetId: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'site.module_editor_grant'))
      .orderBy(desc(schema.auditLog.id));
    expect(logged.map((entry) => entry.targetId).sort()).toEqual(['catalog', 'inquiries']);
    // Only once.
    expect(await grantArrivedModules(db, registry)).toEqual([]);
  });

  it('adds no blocks at initialisation or at startup, only when an admin switches a module on', async () => {
    // A blog that a config file gave `regions`, initialised by a version without its code.
    const old = new ModuleRegistry().register(pagesOnly);
    const pool = createPool(await freshTestDatabase(baseUrl!, 'switch_no_blocks'), 2);
    pools.push(pool);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    const db = createDatabase(pool);
    const config = configFromPreset({ ...answers, type: 'blog' });
    config.modules.enabled = [...config.modules.enabled, 'regions'];
    const { adminId } = await initializeInstance(db, config, {
      registry: old,
      source: 'config-file',
      admin,
    });
    const available = async () => (await exportInstanceConfig(db)).blocks.available;
    const preset = configFromPreset({ ...answers, type: 'blog' }).blocks.available;
    expect(preset).not.toContain('service-network');
    expect(await available()).toEqual(preset);

    // The code arrives: the editor grant happens at startup, the blocks stay the admin's.
    const registry = future();
    expect((await grantArrivedModules(db, registry)).map((grant) => grant.module)).toEqual([
      'regions',
    ]);
    expect(await available()).toEqual(preset);

    // The module has had its first time, so switching it off and on adds nothing either.
    const actor = { id: adminId!, ip: null };
    await switchModule(db, registry, { id: 'regions', enabled: false }, actor);
    expect(await switchModule(db, registry, { id: 'regions', enabled: true }, actor)).toEqual({
      changed: true,
      granted: [],
      blocksAdded: [],
    });
    expect(await available()).toEqual(preset);

    // Initialised with the code and the module on: the preset's list is kept as it is.
    const withCode = await instance('switch_init_blocks', 'blog', registry);
    expect((await exportInstanceConfig(withCode.db)).blocks.available).toEqual(preset);
  });

  it('runs the jobs of a module only while it is on', async () => {
    const registry = future();
    const { db, actor } = await instance('switch_jobs', 'corporate', registry);
    const ran: string[] = [];
    const job = whileModuleActive(db, registry, 'regions', async (name: string) => {
      ran.push(name);
    });
    await job('first');
    await switchModule(db, registry, { id: 'regions', enabled: false }, actor);
    await job('while off');
    await switchModule(db, registry, { id: 'regions', enabled: true }, actor);
    await job('second');
    expect(ran).toEqual(['first', 'second']);
  });
});

describe('permissions of a module that is switched off', () => {
  const off = new Set(['tracking']);

  it('count for nobody, administrators included', () => {
    const adminUser = { ...testUser('admin', []), inactiveModules: off };
    const custom = {
      ...testUser('analyst', ['tracking.manage', 'pages.edit']),
      inactiveModules: off,
    };
    expect(can(adminUser, 'tracking.manage')).toBe(false);
    expect(can(custom, 'tracking.manage')).toBe(false);
    // Other modules are not affected, and the role still holds the permission for later.
    expect(can(adminUser, 'site.manage')).toBe(true);
    expect(can(custom, 'pages.edit')).toBe(true);
    expect(custom.permissions.has('tracking.manage')).toBe(true);
    expect(can({ ...custom, inactiveModules: new Set() }, 'tracking.manage')).toBe(true);
  });

  it('answer 404 on the module’s pages and actions, 403 stays for missing permissions', () => {
    const status = (user: ReturnType<typeof testUser>, permission: string) => {
      try {
        requirePermission({ user, sessionId: null, timeZone: 'UTC' }, permission);
        return 200;
      } catch (error) {
        return isHttpError(error) ? error.status : error;
      }
    };
    expect(status({ ...testUser('admin', []), inactiveModules: off }, 'tracking.manage')).toBe(404);
    expect(status({ ...testUser('editor', []), inactiveModules: off }, 'tracking.manage')).toBe(
      404,
    );
    expect(status(testUser('admin', []), 'tracking.manage')).toBe(200);
    expect(status(testUser('editor', []), 'tracking.manage')).toBe(403);
  });
});
