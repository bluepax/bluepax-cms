import { fileURLToPath } from 'node:url';
import { defineModule, ModuleRegistry } from '@bluepax/core';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase, recordQueries } from '@bluepax/db/testing';
import {
  configFromPreset,
  parseConfigYaml,
  stringifyConfig,
  validateConfig,
} from '@bluepax/presets';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AlreadyInitializedError,
  createInitialAdmin,
  enabledOptionalModules,
  exportInstanceConfig,
  initializeInstance,
  instanceSettings,
  instanceState,
} from './instance.ts';
import { migrationSetNames } from './modules.ts';
import { catalogSetup } from './modules/catalog/common.ts';
import { listRoles } from './modules/users/accounts.ts';

// Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));

const registry = new ModuleRegistry()
  .register(
    defineModule({
      id: 'pages',
      version: '1.0.0',
      permissions: [{ name: 'pages.edit', kind: 'content' }],
    }),
  )
  .register(
    defineModule({
      id: 'catalog',
      version: '1.0.0',
      permissions: [
        { name: 'catalog.edit', kind: 'content' },
        { name: 'catalog.types', kind: 'settings' },
      ],
    }),
  );

const answers = {
  name: 'Example Site',
  contentLanguages: ['zh-Hans', 'en'],
  primaryLanguage: 'zh-Hans',
  adminLocale: 'zh' as const,
  frontendBaseUrl: 'https://www.example.com',
};
const admin = {
  email: 'owner@example.com',
  displayName: 'Owner',
  password: 'a long enough password',
  locale: 'zh' as const,
};

describe.skipIf(!baseUrl)('instance initialisation', { timeout: 30_000 }, () => {
  const pools: ReturnType<typeof createPool>[] = [];
  async function freshDb(name: string): Promise<Database> {
    const pool = createPool(await freshTestDatabase(baseUrl!, name), 2);
    pools.push(pool);
    // Every core module's tables: initialising seeds the post categories, for example.
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    return createDatabase(pool);
  }

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it('runs the wizard once: configuration, modules, roles and the first admin together', async () => {
    const db = await freshDb('instance_wizard');
    expect(await instanceState(db)).toEqual({ initialized: false, hasAdmin: false });

    const config = configFromPreset({ ...answers, type: 'corporate' });
    await initializeInstance(db, config, { registry, source: 'wizard', admin });

    expect(await instanceState(db)).toEqual({ initialized: true, hasAdmin: true });
    expect(await enabledOptionalModules(db)).toEqual(config.modules.enabled);
    const roles = await listRoles(db);
    expect(roles.map((r) => [r.key, r.users, r.permissions])).toEqual([
      ['admin', 1, []],
      ['editor', 0, ['catalog.edit', 'pages.edit']],
    ]);
    await expect(
      initializeInstance(db, config, { registry, source: 'wizard', admin }),
    ).rejects.toBeInstanceOf(AlreadyInitializedError);
  });

  it('gives a blog only its own optional modules', async () => {
    const db = await freshDb('instance_blog');
    await initializeInstance(db, configFromPreset({ ...answers, type: 'blog' }), {
      registry,
      source: 'wizard',
      admin,
    });
    expect(await enabledOptionalModules(db)).toEqual(['ai', 'insights', 'tracking']);
    const editor = (await listRoles(db)).find((r) => r.key === 'editor')!;
    expect(editor.permissions).toEqual(['pages.edit']);
    // The blog preset's default post category, in the primary language.
    expect((await exportInstanceConfig(db)).posts.categories).toEqual([
      { name: { 'zh-Hans': '综合' }, slug: { 'zh-Hans': 'general' } },
    ]);
  });

  it('exports a configuration that recreates the same instance on an empty database', async () => {
    const source = await freshDb('instance_export_a');
    const preset = configFromPreset({
      ...answers,
      contentLanguages: ['zh-Hans', 'en', 'ar'],
      type: 'corporate',
    });
    const config = validateConfig({
      ...preset,
      // Chapter 28: the same route templates too, not only the defaults.
      frontend: {
        ...preset.frontend,
        routes: { post: '/{locale}/news/{slug}', author: '/{locale}/team/{slug}' },
        reservedSlugs: ['search'],
      },
      posts: {
        categories: [
          { name: { 'zh-Hans': '新闻', en: 'News' }, slug: 'news' },
          { name: { ar: 'أدلة', en: 'Guides' }, slug: { ar: 'adilla', en: 'guides' } },
        ],
      },
    });
    await initializeInstance(source, config, { registry, source: 'wizard', admin });
    const exported = await exportInstanceConfig(source);
    expect(exported).toEqual(config);
    expect(exported.frontend.routes).toMatchObject({
      post: '/{locale}/news/{slug}',
      author: '/{locale}/team/{slug}',
      page: '/{locale}/{slug}',
    });

    const target = await freshDb('instance_export_b');
    await initializeInstance(target, parseConfigYaml(stringifyConfig(exported)), {
      registry,
      source: 'config-file',
    });
    expect(await exportInstanceConfig(target)).toEqual(config);
    expect(await instanceState(target)).toEqual({ initialized: true, hasAdmin: false });
  });

  it('exports the catalog definitions and rebuilds them on an empty database (docs/adr/0037)', async () => {
    const source = await freshDb('instance_catalog_a');
    const preset = configFromPreset({
      ...answers,
      contentLanguages: ['zh-Hans', 'en', 'ar'],
      type: 'corporate',
    });
    const config = validateConfig({
      ...preset,
      catalog: {
        types: [
          { key: 'products', name: { 'zh-Hans': '产品', en: 'Products' } },
          { key: 'services', name: { en: 'Services' }, enabled: false },
        ],
        categories: [
          { type: 'services', name: { en: 'Repairs' }, slug: 'repairs', showFilters: false },
          { type: 'products', name: { 'zh-Hans': '泵', en: 'Pumps' }, slug: 'pumps' },
          {
            type: 'products',
            name: { ar: 'صمامات', en: 'Valves' },
            slug: { ar: 'simamat', en: 'valves' },
          },
        ],
        specs: [
          {
            key: 'flow',
            name: { 'zh-Hans': '流量', en: 'Flow' },
            unit: 'm³/h',
            type: 'number',
            filterable: true,
            onCard: true,
            types: ['products'],
          },
          {
            key: 'material',
            name: { en: 'Material' },
            type: 'enum',
            multiple: true,
            // Named by the slug of any language; the export names the first one it has.
            categories: [
              { locale: 'en', slug: 'valves' },
              { locale: 'en', slug: 'repairs' },
            ],
            options: [
              { key: 'steel', label: { 'zh-Hans': '钢', en: 'Steel' } },
              { key: 'brass', label: { en: 'Brass' } },
            ],
          },
          { key: 'note', name: { en: 'Note' }, type: 'text' },
        ],
        brandsEnabled: false,
        brands: [
          { key: 'acme', name: { en: 'Acme' } },
          { key: 'bolt', name: { 'zh-Hans': '博尔特', en: 'Bolt' } },
        ],
      },
    });
    await initializeInstance(source, config, { registry, source: 'wizard', admin });
    const exported = await exportInstanceConfig(source);
    // Categories come out in the order of their types; scopes name each category by its slug
    // in the first content language it has.
    expect(exported.catalog).toEqual({
      ...config.catalog,
      categories: [
        config.catalog.categories[1],
        config.catalog.categories[2],
        config.catalog.categories[0],
      ],
      specs: [
        config.catalog.specs[0],
        {
          ...config.catalog.specs[1],
          categories: [
            { locale: 'en', slug: 'valves' },
            { locale: 'en', slug: 'repairs' },
          ],
        },
        config.catalog.specs[2],
      ],
    });
    expect({ ...exported, catalog: null }).toEqual({ ...config, catalog: null });

    const target = await freshDb('instance_catalog_b');
    await initializeInstance(target, parseConfigYaml(stringifyConfig(exported)), {
      registry,
      source: 'config-file',
    });
    expect(await exportInstanceConfig(target)).toEqual(exported);

    // What every request and every catalog save reads is the settings: two queries (the
    // sections and the module switches), and one more for the brand switch — never the post
    // categories or the catalog's types, categories, specs, options and brands, however many
    // there are. Only the export reads those.
    const tables = /"(post_categories|catalog_types|categories|spec_\w+|brands)"/;
    const settings = await recordQueries(() => instanceSettings(source));
    expect(settings).toHaveLength(2);
    expect(settings.filter((text) => tables.test(text))).toEqual([]);
    expect(await instanceSettings(source)).not.toHaveProperty('catalog');
    expect(await instanceSettings(source)).not.toHaveProperty('posts');
    const setup = await recordQueries(() => catalogSetup(source));
    expect(setup).toHaveLength(3);
    expect(setup.filter((text) => tables.test(text))).toEqual([]);
    expect(await catalogSetup(source)).toMatchObject({ brandsEnabled: false, primary: 'zh-Hans' });
    const whole = await recordQueries(() => exportInstanceConfig(source));
    expect(whole.filter((text) => tables.test(text)).length).toBeGreaterThan(4);
  });

  it('starts local only, even from the export of a mirrored instance (docs/adr/0029, 0030)', async () => {
    const db = await freshDb('instance_mirror');
    const preset = configFromPreset({ ...answers, type: 'blog' });
    const config = validateConfig({
      ...preset,
      storage: { ...preset.storage, mode: 'mirror', origin: 'r2' },
    });
    expect(config.storage.origin).toBe('r2');
    await initializeInstance(db, config, { registry, source: 'config-file' });
    expect((await exportInstanceConfig(db)).storage).toEqual({
      ...config.storage,
      mode: 'local',
      origin: 'local',
    });
  });

  it('after an unattended start, creates only the first admin, once', async () => {
    const db = await freshDb('instance_file');
    await initializeInstance(db, configFromPreset({ ...answers, type: 'blog' }), {
      registry,
      source: 'config-file',
    });
    await createInitialAdmin(db, admin);
    expect(await instanceState(db)).toEqual({ initialized: true, hasAdmin: true });
    await expect(
      createInitialAdmin(db, { ...admin, email: 'other@example.com' }),
    ).rejects.toBeInstanceOf(AlreadyInitializedError);
  });
});
