import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageSchema } from '@bluepax/cms-client/contract';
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
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from './audit.ts';
import { availableBlocks, setAvailableBlocks } from './available-blocks.ts';
import { emptySeo } from './content/seo.ts';
import { handleDeliveryRequest } from './delivery/http.ts';
import { activeModules, exportInstanceConfig, initializeInstance } from './instance.ts';
import { switchModule } from './module-switches.ts';
import { migrationSetNames, registry } from './modules.ts';
import { previewSecret } from './modules/api/frontend.ts';
import { issueDeliveryToken } from './modules/api/tokens.ts';
import { rotateWebhookSecret, saveWebhookSettings } from './modules/api/webhooks.ts';
import type { MediaContext } from './modules/media/library.ts';
import { blockTypeUsage } from './modules/pages/block-usage.ts';
import { createPage, pagesSetup, saveTranslation } from './modules/pages/pages.ts';
import { InvalidInputError } from './modules/site/values.ts';

// Chapter 3, "模块开关" (docs/adr/0037): the available blocks. A module's blocks join the list
// when an admin first switches it on; after that the admin ticks them on the modules page.
// Unticking blocks that are given out and in use asks first, and the pages API follows the
// ticks. Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));

const CMS = 'https://cms.example.com';
const KEY = Buffer.alloc(32, 7);

describe.skipIf(!baseUrl)('available blocks', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let media: MediaContext;
  let root: string;
  let actor: { id: string; ip: string };
  let token: string;

  async function refused(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    const { fields, reason, details } = error as InvalidInputError;
    return { fields, reason, details };
  }

  async function pageBlocks(slug: string): Promise<string[]> {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1/pages/${slug}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      {
        db,
        storage,
        registry,
        origin: CMS,
        clientIp: '203.0.113.9',
        previewSecret: () => previewSecret(db, KEY),
      },
    );
    expect(response.status).toBe(200);
    return pageSchema.parse(await response.json()).blocks.map((block) => block.type);
  }

  const offer = async () =>
    (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
  const available = async () => (await exportInstanceConfig(db)).blocks.available;
  /** The list with some blocks taken out or put in. */
  const list = async (change: { without?: string[]; plus?: string[] }) => [
    ...(await available()).filter((key) => !change.without?.includes(key)),
    ...(change.plus ?? []),
  ];

  const siteUpdates = async () =>
    (
      await db
        .select({ id: schema.webhookDeliveries.id })
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.event, 'site.updated'))
    ).length;
  const blockAudits = async () =>
    (await listAudit(db, { limit: 100 })).filter((entry) => entry.action === 'site.blocks_update');

  /** Saves a page language; `publish` puts it live, else it stays a draft or a working copy. */
  async function save(page: string, slug: string, blocks: unknown[], publish: boolean) {
    await saveTranslation(media, page, 'en', { title: slug, slug, seo: {}, blocks }, actor, {
      offer: await offer(),
      ...(publish && { status: 'publish' as const }),
    });
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-blocks-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    pool = createPool(await freshTestDatabase(baseUrl!, 'available_blocks'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    media = { db, storage };
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'blog',
        name: 'Example Blog',
        contentLanguages: ['en', 'zh-CN'],
        primaryLanguage: 'en',
        adminLocale: 'en',
        frontendBaseUrl: 'https://www.example.com',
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
    actor = { id: adminId!, ip: '203.0.113.7' };
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;
    await saveWebhookSettings(
      db,
      { url: 'https://www.example.com/hook', allowPrivate: false },
      actor,
    );
    await rotateWebhookSecret(db, Buffer.alloc(32, 5), actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('lists every block with its tick and its module', async () => {
    const blocks = await availableBlocks(db, registry);
    expect(blocks).toHaveLength(13);
    expect(blocks.find((b) => b.key === 'hero')).toEqual({
      key: 'hero',
      available: true,
      module: 'pages',
      moduleActive: true,
    });
    // The blog preset leaves the service network out, and regions is off.
    expect(blocks.find((b) => b.key === 'service-network')).toEqual({
      key: 'service-network',
      available: false,
      module: 'regions',
      moduleActive: false,
    });
    // Every block has a module; blocks 7 and 8 are the catalog's (docs/adr/0040).
    expect(blocks.filter((b) => b.module === null)).toEqual([]);
    expect(blocks.filter((b) => b.module === 'catalog').map((b) => b.key)).toEqual([
      'category-entry',
      'catalog-list',
    ]);
  });

  it('adds a module’s blocks the first time an admin switches it on', async () => {
    expect(await available()).not.toContain('service-network');
    expect(await switchModule(db, registry, { id: 'regions', enabled: true }, actor)).toEqual({
      changed: true,
      granted: [],
      blocksAdded: ['service-network'],
    });
    // In the order of the block list.
    const now = await available();
    expect(now.slice(now.indexOf('featured-posts'), now.indexOf('latest-posts') + 1)).toEqual([
      'featured-posts',
      'service-network',
      'latest-posts',
    ]);
    expect((await offer()).blocks).toContain('service-network');
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'site.module_enable',
      targetId: 'regions',
      details: { editorPermissions: [], blocksAdded: ['service-network'] },
    });
  });

  it('refuses unknown blocks and an empty list', async () => {
    const before = await available();
    expect(
      await refused(setAvailableBlocks(db, registry, { blocks: ['hero', 'carousel'] }, actor)),
    ).toMatchObject({ fields: ['blocks'], reason: 'unknown_block' });
    expect(await refused(setAvailableBlocks(db, registry, { blocks: [] }, actor))).toMatchObject({
      fields: ['blocks'],
      reason: 'empty',
    });
    expect(await available()).toEqual(before);
    expect(await blockAudits()).toHaveLength(0);
  });

  it('asks before unticking blocks in use; the pages API follows the ticks', async () => {
    // `about` is live with the block; `team` is live without it and has it in its working
    // copy; `about` has it in its working copy too and still counts once.
    const about = await createPage(media, { locale: 'en', title: 'about', slug: 'about' }, actor);
    await save(about, 'about', [{ type: 'rich-text', data: {} }], true);
    await save(
      about,
      'about',
      [
        { type: 'rich-text', data: {} },
        { type: 'rich-text', data: {} },
      ],
      false,
    );
    const team = await createPage(media, { locale: 'en', title: 'team', slug: 'team' }, actor);
    await save(team, 'team', [], true);
    await save(team, 'team', [{ type: 'rich-text', data: {} }], false);
    expect(await blockTypeUsage(db, ['rich-text'])).toBe(2);
    expect(await blockTypeUsage(db, ['rich-text', 'stats'])).toBe(2);
    expect(await blockTypeUsage(db, ['stats'])).toBe(0);
    expect(await blockTypeUsage(db, [])).toBe(0);
    expect(await pageBlocks('about')).toEqual(['rich-text']);

    const events = await siteUpdates();
    const without = await list({ without: ['rich-text'] });
    expect(await refused(setAvailableBlocks(db, registry, { blocks: without }, actor))).toEqual({
      fields: ['blocks'],
      reason: 'confirm_required',
      details: { count: 2 },
    });
    expect(
      await refused(setAvailableBlocks(db, registry, { blocks: without, confirm: 1 }, actor)),
    ).toMatchObject({ reason: 'confirm_required', details: { count: 2 } });
    // Nothing was written.
    expect(await available()).toContain('rich-text');
    expect(await blockAudits()).toHaveLength(0);
    expect(await siteUpdates()).toBe(events);

    expect(await setAvailableBlocks(db, registry, { blocks: without, confirm: 2 }, actor)).toEqual({
      changed: true,
      added: [],
      removed: ['rich-text'],
    });
    expect(await available()).not.toContain('rich-text');
    expect((await blockAudits())[0]).toMatchObject({
      targetType: 'settings',
      targetId: 'blocks',
      details: { added: [], removed: ['rich-text'], pagesUsingBlocks: 2 },
    });
    expect(await siteUpdates()).toBe(events + 1);
    // The block stays in the content and is no longer given out.
    expect(await pageBlocks('about')).toEqual([]);
    const stored = await db
      .select({ id: schema.pageBlocks.id })
      .from(schema.pageBlocks)
      .where(eq(schema.pageBlocks.type, 'rich-text'));
    expect(stored).toHaveLength(1);

    // The same list again: no change, no audit entry, no event.
    expect(await setAvailableBlocks(db, registry, { blocks: without }, actor)).toEqual({
      changed: false,
      added: [],
      removed: [],
    });
    expect(await blockAudits()).toHaveLength(1);
    expect(await siteUpdates()).toBe(events + 1);

    // Ticking it again needs no confirmation and brings the block back; the order of the
    // submitted list does not matter.
    expect(
      await setAvailableBlocks(
        db,
        registry,
        { blocks: ['rich-text', ...without, 'rich-text'] },
        actor,
      ),
    ).toEqual({ changed: true, added: ['rich-text'], removed: [] });
    expect((await available()).at(-1)).toBe('rich-text');
    expect(await pageBlocks('about')).toEqual(['rich-text']);
    expect(await siteUpdates()).toBe(events + 2);
  });

  it('keeps an unticked block out when its module goes off and on again', async () => {
    // A page language that uses the module's block, written as the pages module stores it.
    const [page] = await db.insert(schema.pages).values({}).returning({ id: schema.pages.id });
    const [translation] = await db
      .insert(schema.pagesTranslations)
      .values({
        entityId: page!.id,
        locale: 'en',
        slug: 'network',
        title: 'network',
        status: 'published',
        seo: emptySeo(),
      })
      .returning({ id: schema.pagesTranslations.id });
    await db
      .insert(schema.pageBlocks)
      .values({ translationId: translation!.id, sortOrder: 0, type: 'service-network', data: {} });

    // The block is given out now, so unticking it asks.
    const without = await list({ without: ['service-network'] });
    expect(
      await refused(setAvailableBlocks(db, registry, { blocks: without }, actor)),
    ).toMatchObject({ reason: 'confirm_required', details: { count: 1 } });
    await setAvailableBlocks(db, registry, { blocks: without, confirm: 1 }, actor);
    expect((await offer()).blocks).not.toContain('service-network');

    await switchModule(db, registry, { id: 'regions', enabled: false, confirm: 1 }, actor);
    expect(await switchModule(db, registry, { id: 'regions', enabled: true }, actor)).toEqual({
      changed: true,
      granted: [],
      blocksAdded: [],
    });
    expect(await available()).not.toContain('service-network');
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'site.module_enable',
      details: { blocksAdded: [] },
    });

    // While the module is off its blocks are not given out, so ticks change without a question,
    // whatever the content holds; so do blocks no module provides.
    await setAvailableBlocks(
      db,
      registry,
      { blocks: await list({ plus: ['service-network', 'catalog-list'] }) },
      actor,
    );
    await switchModule(db, registry, { id: 'regions', enabled: false, confirm: 1 }, actor);
    expect(
      await setAvailableBlocks(db, registry, { blocks: without, confirm: null }, actor),
    ).toEqual({ changed: true, added: [], removed: ['catalog-list', 'service-network'] });
    expect((await blockAudits())[0]).toMatchObject({
      details: { removed: ['catalog-list', 'service-network'], pagesUsingBlocks: 0 },
    });
  });
});
