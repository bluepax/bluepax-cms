import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageSchema, regionListSchema, siteSchema } from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset, parseConfigYaml, stringifyConfig } from '@bluepax/presets';
import { createLocalDriver, type StorageDriver } from '@bluepax/storage';
import { desc, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { listAudit } from '../../audit.ts';
import { handleDeliveryRequest } from '../../delivery/http.ts';
import { openApiDocument } from '../../delivery/openapi.ts';
import { activeModules, exportInstanceConfig, initializeInstance } from '../../instance.ts';
import { describeUsages } from '../../media-usages.ts';
import { blockUsage } from '../pages/block-usage.ts';
import { ModuleSwitchError, switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { previewSecret } from '../api/frontend.ts';
import { issueDeliveryToken } from '../api/tokens.ts';
import { rotateWebhookSecret, saveWebhookSettings } from '../api/webhooks.ts';
import { uploadMedia, usagesOf, type MediaContext } from '../media/library.ts';
import { processMedia } from '../media/processing.ts';
import { PageError } from '../pages/errors.ts';
import { createPage, pagesSetup, saveTranslation } from '../pages/pages.ts';
import { createEntity, deleteEntity } from '../site/entities.ts';
import { saveLanguages } from '../site/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import { networkBlockUses, networkOptions } from './references.ts';
import {
  createOffice,
  createRegion,
  deleteOffice,
  deleteRegion,
  listRegions,
  readRelationTypes,
  saveRelationTypes,
  updateOffice,
  updateRegion,
  type OfficeInput,
} from './regions.ts';

// Chapter 9, "区域与分部" and block 10; chapter 17, `GET /regions` (docs/adr/0036): what admins
// can store, what is refused, what a language of the frontend gets, and what happens while the
// module is switched off. Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

const CMS = 'https://cms.example.com';
const KEY = Buffer.alloc(32, 7);
const LIMITS = { image: 20, document: 50, video: 200 };

describe.skipIf(!baseUrl)('regions module', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let storage: StorageDriver;
  let media: MediaContext;
  let root: string;
  let actor: { id: string; ip: string };
  let token: string;
  const ids: Record<string, string> = {};

  const office = (input: Partial<OfficeInput>): OfficeInput => ({
    regionId: ids.europe!,
    name: { en: 'Office' },
    company: {},
    country: '',
    city: {},
    relationType: '',
    tags: {},
    coverage: {},
    address: {},
    phone: '',
    email: '',
    logo: null,
    linkType: 'none',
    linkUrl: '',
    sortOrder: 0,
    ...input,
  });

  async function refused(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    const { fields, reason, details } = error as InvalidInputError;
    return { fields, reason, details };
  }

  async function call(path: string) {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1${path}`, {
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
    const text = await response.text();
    return { response, status: response.status, body: text ? JSON.parse(text) : null };
  }

  /** Calls an endpoint; the body must be exactly what the contract describes. */
  async function get<S extends z.ZodType>(path: string, contract: S): Promise<z.output<S>> {
    const { status, body } = await call(path);
    expect(status, JSON.stringify(body)).toBe(200);
    const parsed = contract.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  const offer = async () =>
    (await pagesSetup(db, registry, await activeModules(db, registry))).offer;

  async function publishPage(slug: string, data: Record<string, unknown>) {
    const page = await createPage(media, { locale: 'en', title: slug, slug }, actor);
    await saveTranslation(
      media,
      page,
      'en',
      { title: slug, slug, seo: {}, blocks: [{ type: 'service-network', data }] },
      actor,
      { offer: await offer(), status: 'publish' },
    );
    return page;
  }

  const regionEvents = async () =>
    db
      .select({ payload: schema.webhookDeliveries.payload })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.event, 'regions.updated'))
      .orderBy(desc(schema.webhookDeliveries.createdAt));

  const audits = async (action: string) =>
    (await listAudit(db, { limit: 100 })).filter((entry) => entry.action === action);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-regions-'));
    storage = createLocalDriver({ root, publicBaseUrl: '/uploads' });
    pool = createPool(await freshTestDatabase(baseUrl!, 'regions'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    media = { db, storage };
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Corp',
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

  it('is an active module of a corporate site, with its migration set and block', async () => {
    expect((await activeModules(db, registry)).has('regions')).toBe(true);
    expect(migrationSetNames()).toContain('regions');
    expect((await offer()).blocks).toContain('service-network');
    expect((await get('/site', siteSchema)).modules).toContain('regions');
    expect(await get('/regions', regionListSchema)).toEqual({
      locale: 'en',
      regions: [],
      relationTypes: [],
    });
  });

  describe('relation types', () => {
    it('needs a valid, unique key and a name in the primary language', async () => {
      expect(
        (
          await refused(
            saveRelationTypes(db, [{ key: 'branch', label: { 'zh-CN': '分公司' } }], actor),
          )
        ).fields,
      ).toEqual(['relationTypes.0.label.en']);
      expect(
        (await refused(saveRelationTypes(db, [{ key: 'Branch', label: { en: 'Branch' } }], actor)))
          .fields,
      ).toEqual(['relationTypes.0.key']);
      expect(
        (
          await refused(
            saveRelationTypes(
              db,
              [
                { key: 'branch', label: { en: 'Branch' } },
                { key: 'branch', label: { en: 'Branch again' } },
              ],
              actor,
            ),
          )
        ).fields,
      ).toEqual(['relationTypes.1.key']);
      expect(
        (
          await refused(
            saveRelationTypes(
              db,
              [{ key: 'branch', label: { en: 'Branch', fr: 'Filiale' } }],
              actor,
            ),
          )
        ).fields,
      ).toEqual(['relationTypes.0.label.fr']);
      expect(await readRelationTypes(db)).toEqual([]);
    });

    it('is stored in the instance configuration, audited and announced', async () => {
      const before = (await regionEvents()).length;
      await saveRelationTypes(
        db,
        [
          { key: 'branch', label: { en: 'Branch', 'zh-CN': '分公司' } },
          { key: 'distributor', label: { en: 'Distributor' } },
        ],
        actor,
      );
      const config = await exportInstanceConfig(db);
      expect(config.regions.relationTypes).toEqual([
        { key: 'branch', label: { en: 'Branch', 'zh-CN': '分公司' } },
        { key: 'distributor', label: { en: 'Distributor' } },
      ]);
      // The exported file reads back as the same configuration.
      expect(parseConfigYaml(stringifyConfig(config)).regions).toEqual(config.regions);
      expect((await audits('regions.relation_types_update'))[0]).toMatchObject({
        details: { before: [], after: ['branch', 'distributor'] },
      });
      expect((await regionEvents()).length).toBe(before + 1);
      // Saving the same list again changes nothing.
      await saveRelationTypes(db, config.regions.relationTypes, actor);
      expect((await regionEvents()).length).toBe(before + 1);
      expect((await get('/regions?locale=zh-CN', regionListSchema)).relationTypes).toEqual([
        { key: 'branch', label: '分公司' },
        { key: 'distributor', label: '' },
      ]);
    });
  });

  describe('regions and offices', () => {
    it('needs a name in the primary language', async () => {
      expect(
        (await refused(createRegion(db, { name: { 'zh-CN': '欧洲' }, sortOrder: 0 }, actor)))
          .fields,
      ).toEqual(['name.en']);
      ids.europe = await createRegion(
        db,
        { name: { en: 'Europe', 'zh-CN': '欧洲' }, sortOrder: 2 },
        actor,
      );
      ids.asia = await createRegion(db, { name: { en: 'Asia' }, sortOrder: 1 }, actor);
      ids.empty = await createRegion(db, { name: { en: 'Oceania' }, sortOrder: 3 }, actor);
      expect(
        (await refused(createOffice(media, office({ name: { 'zh-CN': '柏林' } }), actor))).fields,
      ).toEqual(['name.en']);
      expect((await audits('regions.region_create')).length).toBe(3);
    });

    it('checks the fields of an office', async () => {
      const fields = async (input: Partial<OfficeInput>) =>
        (await refused(createOffice(media, office(input), actor))).fields;
      expect(await fields({ regionId: crypto.randomUUID() })).toEqual(['regionId']);
      expect(await fields({ relationType: 'franchise' })).toEqual(['relationType']);
      expect(await fields({ country: 'Germany' })).toEqual(['country']);
      expect(await fields({ email: 'not an address' })).toEqual(['email']);
      expect(await fields({ linkType: 'external' })).toEqual(['linkUrl']);
      expect(await fields({ linkType: 'external', linkUrl: 'javascript:alert(1)' })).toEqual([
        'linkUrl',
      ]);
      expect(await fields({ linkType: 'page' as never })).toEqual(['linkType']);
      expect(
        await fields({ tags: { en: Array.from({ length: 21 }, (_, i) => `tag ${i}`) } }),
      ).toEqual(['tags.en']);
      expect(await fields({ logo: crypto.randomUUID() })).toEqual(['logo']);
      const document = await uploadMedia(
        media,
        { name: 'terms.pdf', data: Buffer.from('%PDF-1.4\n%%EOF\n') },
        null,
        LIMITS,
        actor,
      ).catch(() => null);
      if (document) expect(await fields({ logo: document.id })).toEqual(['logo']);
    });

    it('stores offices with their logo and registers where the logo is used', async () => {
      ids.logo = (
        await uploadMedia(
          media,
          {
            name: 'berlin.png',
            data: await sharp({
              create: { width: 64, height: 64, channels: 3, background: '#224466' },
            })
              .png()
              .toBuffer(),
          },
          null,
          LIMITS,
          actor,
        )
      ).id;
      ids.berlin = await createOffice(
        media,
        office({
          name: { en: 'Berlin office', 'zh-CN': '柏林办事处' },
          company: { en: 'Example GmbH' },
          country: 'de',
          city: { en: 'Berlin', 'zh-CN': '柏林' },
          relationType: 'branch',
          tags: { en: ['Sales', 'Service', 'Sales', ''], 'zh-CN': ['销售'] },
          coverage: { en: 'Germany, Austria and Switzerland' },
          address: { en: 'Example Street 1\n10115 Berlin' },
          phone: '+49 30 000000',
          email: 'berlin@example.com',
          logo: ids.logo,
          linkType: 'contact',
          linkUrl: 'https://ignored.example.com',
          sortOrder: 2,
        }),
        actor,
      );
      ids.paris = await createOffice(
        media,
        office({
          name: { en: 'Paris partner' },
          country: 'FR',
          relationType: 'distributor',
          linkType: 'external',
          linkUrl: 'https://partner.example.com/fr',
          sortOrder: 1,
        }),
        actor,
      );
      ids.tokyo = await createOffice(
        media,
        office({ regionId: ids.asia!, name: { en: 'Tokyo office' } }),
        actor,
      );
      const europe = (await listRegions(db)).find((region) => region.id === ids.europe)!;
      expect(europe.offices.map((o) => o.id)).toEqual([ids.paris, ids.berlin]);
      expect(europe.offices[1]).toMatchObject({
        country: 'DE',
        tags: { en: ['Sales', 'Service'], 'zh-CN': ['销售'] },
        linkType: 'contact',
        linkUrl: '',
      });
      const usages = await usagesOf(db, ids.logo!);
      expect(usages).toMatchObject([
        { module: 'regions', targetType: 'office', targetId: ids.berlin, field: 'logo' },
      ]);
      expect(await describeUsages(db, usages)).toMatchObject([
        {
          label: 'media_usage_office_logo',
          href: `/regions/offices/${ids.berlin}`,
          name: 'Berlin office',
        },
      ]);
    });

    it('keeps the texts of languages a form did not send, and moves offices', async () => {
      await updateRegion(db, ids.europe!, { name: { en: 'Europe' }, sortOrder: 2 }, actor);
      // Both languages are content languages, so a missing one is cleared.
      expect((await listRegions(db)).find((r) => r.id === ids.europe)!.name).toEqual({
        en: 'Europe',
      });
      await updateRegion(
        db,
        ids.europe!,
        { name: { en: 'Europe', 'zh-CN': '欧洲' }, sortOrder: 2 },
        actor,
      );
      await updateOffice(
        media,
        ids.tokyo!,
        office({ regionId: ids.asia!, name: { en: 'Tokyo office' }, city: { en: 'Tokyo' } }),
        actor,
      );
      expect((await audits('regions.office_update')).length).toBe(1);
      expect(
        (await refused(updateOffice(media, crypto.randomUUID(), office({}), actor))).fields,
      ).toEqual(['not_found']);
    });

    it('does not remove a relation type that offices use', async () => {
      expect(
        await refused(
          saveRelationTypes(
            db,
            [{ key: 'branch', label: { en: 'Branch', 'zh-CN': '分公司' } }],
            actor,
          ),
        ),
      ).toMatchObject({
        fields: ['relationTypes'],
        reason: 'in_use',
        details: { keys: ['distributor'] },
      });
      expect((await readRelationTypes(db)).map((type) => type.key)).toEqual([
        'branch',
        'distributor',
      ]);
    });

    it('does not delete a region that has offices', async () => {
      expect(await refused(deleteRegion(db, ids.asia!, actor))).toMatchObject({
        reason: 'has_offices',
        details: { offices: 1 },
      });
    });
  });

  describe('GET /regions', () => {
    it('gives a language its regions and offices, in order', async () => {
      const list = await get('/regions', regionListSchema);
      expect(list.locale).toBe('en');
      // Oceania has no offices; regions follow their sort order.
      expect(list.regions.map((region) => region.name)).toEqual(['Asia', 'Europe']);
      const [paris, berlin] = list.regions[1]!.offices;
      expect(paris).toMatchObject({
        name: 'Paris partner',
        country: 'FR',
        relationType: { key: 'distributor', label: 'Distributor' },
        logo: null,
        link: { type: 'external', url: 'https://partner.example.com/fr' },
      });
      expect(berlin).toMatchObject({
        id: ids.berlin,
        name: 'Berlin office',
        company: 'Example GmbH',
        country: 'DE',
        city: 'Berlin',
        relationType: { key: 'branch', label: 'Branch' },
        tags: ['Sales', 'Service'],
        coverage: 'Germany, Austria and Switzerland',
        address: 'Example Street 1\n10115 Berlin',
        phone: '+49 30 000000',
        email: 'berlin@example.com',
        link: { type: 'contact', url: null },
      });
      expect(berlin!.logo).toMatchObject({ id: ids.logo, kind: 'image' });
    });

    it('leaves out what has no name in the language', async () => {
      const list = await get('/regions?locale=zh-CN', regionListSchema);
      expect(list.regions).toHaveLength(1);
      expect(list.regions[0]).toMatchObject({ name: '欧洲' });
      expect(list.regions[0]!.offices.map((o) => o.name)).toEqual(['柏林办事处']);
      expect(list.regions[0]!.offices[0]).toMatchObject({
        city: '柏林',
        company: '',
        tags: ['销售'],
        relationType: { key: 'branch', label: '分公司' },
      });
    });

    it('revalidates, and changes with every save', async () => {
      const first = await call('/regions');
      const etag = first.response.headers.get('etag');
      expect(etag).toBeTruthy();
      const again = await handleDeliveryRequest(
        new Request(`${CMS}/api/delivery/v1/regions`, {
          headers: { authorization: `Bearer ${token}`, 'if-none-match': etag! },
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
      expect(again.status).toBe(304);
      await updateRegion(db, ids.asia!, { name: { en: 'Asia Pacific' }, sortOrder: 1 }, actor);
      expect((await call('/regions')).response.headers.get('etag')).not.toBe(etag);
      expect((await call('/regions?locale=fr')).status).toBe(400);
    });

    it('is in the OpenAPI document with its webhook event', async () => {
      const document = openApiDocument() as {
        paths: Record<string, unknown>;
        webhooks?: Record<string, unknown>;
      };
      expect(Object.keys(document.paths)).toContain('/regions');
      expect(JSON.stringify(document)).toContain('regions.updated');
    });
  });

  describe('service network block', () => {
    it('only names legal entities and regions that exist', async () => {
      ids.entity = await createEntity(
        db,
        {
          legalName: { en: 'Example Corp Ltd' },
          role: {},
          registrationNumber: '',
          registrationNumberPublic: false,
          taxId: '',
          taxIdPublic: false,
          email: '',
          phone: '',
          sortOrder: 1,
        },
        actor,
      );
      ids.entity2 = await createEntity(
        db,
        {
          legalName: { en: 'Example Trading Ltd' },
          role: {},
          registrationNumber: '',
          registrationNumberPublic: false,
          taxId: '',
          taxIdPublic: false,
          email: '',
          phone: '',
          sortOrder: 2,
        },
        actor,
      );
      const error = await publishPage('broken', {
        title: 'Network',
        regionIds: [ids.europe, crypto.randomUUID()],
        legalEntityIds: [crypto.randomUUID()],
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(PageError);
      expect((error as PageError).details.fields).toEqual([
        'blocks.0.data.regionIds.1',
        'blocks.0.data.legalEntityIds.0',
      ]);
      expect(await networkOptions(db)).toMatchObject({
        entities: [{ id: ids.entity }, { id: ids.entity2 }],
        regions: [{ id: ids.asia }, { id: ids.europe }, { id: ids.empty }],
      });
    });

    it('delivers everything by default, or what is picked in the picked order', async () => {
      await publishPage('network', { title: 'Our network' });
      const all = (await get('/pages/network', pageSchema)).blocks[0]!;
      expect(all.data).toEqual({
        title: 'Our network',
        showLegalEntities: true,
        showRegions: true,
        legalEntityIds: [],
        regionIds: [],
      });
      expect(all.legalEntities!.map((e) => e.legalName)).toEqual([
        'Example Corp Ltd',
        'Example Trading Ltd',
      ]);
      expect(all.regions!.map((r) => r.name)).toEqual(['Asia Pacific', 'Europe']);
      expect(all.regions![1]!.offices.map((o) => o.name)).toEqual([
        'Paris partner',
        'Berlin office',
      ]);

      await publishPage('picked', {
        title: 'Picked',
        legalEntityIds: [ids.entity2, ids.entity],
        regionIds: [ids.europe],
      });
      const picked = (await get('/pages/picked', pageSchema)).blocks[0]!;
      expect(picked.legalEntities!.map((e) => e.id)).toEqual([ids.entity2, ids.entity]);
      expect(picked.regions!.map((r) => r.id)).toEqual([ids.europe]);

      await publishPage('entities-only', { showRegions: false });
      const entitiesOnly = (await get('/pages/entities-only', pageSchema)).blocks[0]!;
      expect(entitiesOnly.legalEntities).toHaveLength(2);
      expect(entitiesOnly.regions).toEqual([]);
    });

    it('protects what a block names from deletion', async () => {
      expect(await networkBlockUses(db, { regionId: ids.europe! })).toEqual(['en: picked']);
      await deleteOffice(db, ids.tokyo!, actor);
      expect(await usagesOf(db, ids.logo!)).toHaveLength(1);
      // Asia has no offices now and no block names it: it can go.
      await deleteRegion(db, ids.asia!, actor);
      await deleteOffice(db, ids.paris!, actor);
      expect(await refused(deleteRegion(db, ids.europe!, actor))).toMatchObject({
        reason: 'has_offices',
      });
      expect(await refused(deleteEntity(db, ids.entity!, actor))).toMatchObject({
        fields: ['form'],
        reason: 'in_blocks',
        details: { pages: ['en: picked'] },
      });
    });

    it('announces changes with the paths of the pages that show the block', async () => {
      const [latest] = await regionEvents();
      const payload = latest!.payload as { paths: string[]; allPaths: boolean };
      expect(payload.allPaths).toBe(false);
      expect([...payload.paths].sort()).toEqual(['/en/entities-only', '/en/network', '/en/picked']);
    });
  });

  describe('media events', () => {
    it('names the pages with the block when the logo of an office gets new files', async () => {
      await db.delete(schema.webhookDeliveries);
      expect(await processMedia(media, ids.logo!, { final: true })).toBe('done');
      const [sent] = await db
        .select({
          event: schema.webhookDeliveries.event,
          payload: schema.webhookDeliveries.payload,
        })
        .from(schema.webhookDeliveries);
      expect(sent?.event).toBe('media.processed');
      const payload = sent!.payload as { paths: string[]; allPaths: boolean };
      expect(payload.allPaths).toBe(false);
      expect([...payload.paths].sort()).toEqual(['/en/entities-only', '/en/network', '/en/picked']);
    });
  });

  describe('while the module is switched off', () => {
    it('asks to confirm, hides the endpoint and the block, keeps the data', async () => {
      const usage = await blockUsage(db, registry, 'regions');
      expect(usage).toBe(3);
      const error = await switchModule(db, registry, { id: 'regions', enabled: false }, actor).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ModuleSwitchError);
      expect((error as ModuleSwitchError).code).toBe('confirm_required');
      expect((error as ModuleSwitchError).details).toEqual({ count: 3 });

      await switchModule(db, registry, { id: 'regions', enabled: false, confirm: usage }, actor);
      expect((await call('/regions')).status).toBe(404);
      expect((await get('/site', siteSchema)).modules).not.toContain('regions');
      expect((await get('/pages/network', pageSchema)).blocks).toEqual([]);
      expect((await offer()).blocks).not.toContain('service-network');
      // Data and settings stay.
      expect((await listRegions(db)).map((r) => r.id)).toEqual([ids.europe, ids.empty]);
      expect(await readRelationTypes(db)).toHaveLength(2);
      const [stored] = await db
        .select({ n: schema.pageBlocks.id })
        .from(schema.pageBlocks)
        .where(eq(schema.pageBlocks.type, 'service-network'));
      expect(stored).toBeDefined();

      await switchModule(db, registry, { id: 'regions', enabled: true }, actor);
      const list = await get('/regions', regionListSchema);
      expect(list.regions.map((r) => r.name)).toEqual(['Europe']);
      expect(list.regions[0]!.offices.map((o) => o.name)).toEqual(['Berlin office']);
      const block = (await get('/pages/network', pageSchema)).blocks[0]!;
      expect(block.type).toBe('service-network');
      expect(block.regions!.map((r) => r.name)).toEqual(['Europe']);
    });
  });

  describe('content languages', () => {
    it('drops the names of relation types in a removed language', async () => {
      await saveLanguages(db, { content: [{ code: 'en' }], primary: 'en', admin: 'en' }, actor);
      expect(await readRelationTypes(db)).toEqual([
        { key: 'branch', label: { en: 'Branch' } },
        { key: 'distributor', label: { en: 'Distributor' } },
      ]);
    });
  });
});
