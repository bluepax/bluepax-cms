// The content scan of the insights dashboards (chapter 14, "内容体检" and "内容就绪度";
// docs/adr/0056): every kind of problem is listed while it is there and gone at the next scan
// once it is put right (docs/acceptance/1.1.md, K4); one scan at a time; what the panels read;
// the daily schedule; and that a scan costs the same number of statements however much content
// there is. Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyBlockData } from '@bluepax/cms-blocks';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
  type SeoFields,
} from '@bluepax/db';
import { freshTestDatabase, recordQueries } from '@bluepax/db/testing';
import type { Jobs } from '@bluepax/jobs';
import { configFromPreset, ROUTE_KINDS } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONTENT_AUDIT_CATEGORIES,
  CONTENT_CATEGORIES,
  CONTENT_LIMITS,
  CONTENT_READINESS_CATEGORIES,
} from '#lib/insights.ts';
import { listAudit } from '../../audit.ts';
import { publishedAddresses, routingSetup } from '../../content/routes.ts';
import { emptySeo } from '../../content/seo.ts';
import { daysBefore, zonedDay } from '../../dashboard.ts';
import { activeModules, initializeInstance, instanceSettings } from '../../instance.ts';
import { switchModule, whileModuleActive } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { createCategory } from '../catalog/categories.ts';
import { changeItemStatus, createItem, createItemTranslation } from '../catalog/items.ts';
import type { MediaContext } from '../media/library.ts';
import { changeStatus, createPage, createTranslation } from '../pages/pages.ts';
import { changePostStatus, createPost, createPostTranslation } from '../posts/posts.ts';
import { scanContent } from './content-scan.ts';
import {
  contentReport,
  requestContentScan,
  runContentScan,
  SCAN_SCHEDULE,
  SCAN_STALE_MS,
  ScanRunningError,
  syncScanSchedule,
  type ReportInput,
  scanRunning,
} from './content-scans.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const DAY = 86_400_000;
/** Of whoever looks at the panels. */
const ZONE = 'Asia/Shanghai';
const LOCALES = ['en', 'zh-CN'] as const;
type Locale = (typeof LOCALES)[number];
type Kind = 'page' | 'post' | 'item';

const paragraph = (text: string, href?: string) => ({
  type: 'paragraph',
  content: [
    { type: 'text', text, ...(href ? { marks: [{ type: 'link', attrs: { href } }] } : {}) },
  ],
});
const doc = (...content: unknown[]) => ({ type: 'doc' as const, content });
/** A text of exactly `n` words, the links (one word each) included. */
const words = (n: number, hrefs: string[] = []) =>
  doc(
    paragraph(Array.from({ length: n - hrefs.length }, () => 'word').join(' ')),
    ...hrefs.map((href) => paragraph('link', href)),
  );
/** A text of exactly `n` Chinese characters, the links (one each) included. */
const characters = (n: number, hrefs: string[] = []) =>
  doc(paragraph('字'.repeat(n - hrefs.length)), ...hrefs.map((href) => paragraph('链', href)));
const plain = (body: { content: unknown[] }) =>
  (body.content as { content?: { text: string }[] }[])
    .map((node) => (node.content ?? []).map((text) => text.text).join(''))
    .join('\n');

describe.skipIf(!baseUrl)('content scan', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  const id = {} as Record<Kind | 'image' | 'file' | 'author' | 'spec', string>;
  /** The addresses of the live versions, e.g. `path.post.en`. */
  const path = { page: {}, post: {}, item: {} } as Record<Kind, Record<Locale, string>>;

  const TABLE = {
    page: schema.pagesTranslations,
    post: schema.postsTranslations,
    item: schema.catalogItemsTranslations,
  } as const;
  const version = (kind: Kind, locale: Locale) =>
    and(eq(TABLE[kind].entityId, id[kind]), eq(TABLE[kind].locale, locale));

  async function setSeo(kind: Kind, locale: Locale, patch: Partial<SeoFields>) {
    const table = TABLE[kind];
    const [row] = await db.select({ seo: table.seo }).from(table).where(version(kind, locale));
    await db
      .update(table)
      .set({ seo: { ...row!.seo, ...patch } })
      .where(version(kind, locale));
  }
  async function setBlocks(locale: Locale, blocks: { type: string; data: unknown }[]) {
    const [row] = await db
      .select({ id: schema.pagesTranslations.id })
      .from(schema.pagesTranslations)
      .where(version('page', locale));
    await db.delete(schema.pageBlocks).where(eq(schema.pageBlocks.translationId, row!.id));
    if (blocks.length === 0) return;
    await db
      .insert(schema.pageBlocks)
      .values(blocks.map((block, sortOrder) => ({ translationId: row!.id, sortOrder, ...block })));
  }
  const richText = (body: unknown) => ({
    type: 'rich-text',
    data: { ...emptyBlockData('rich-text'), body },
  });
  const picture = (image: string) => ({
    type: 'text-media',
    data: { ...emptyBlockData('text-media'), image },
  });
  /** The page as it should be: a link to the post and a picture. */
  const goodBlocks = (locale: Locale) => [
    richText(doc(paragraph('Read the guide', path.post[locale]))),
    picture(id.image),
  ];
  async function setBody(locale: Locale, body: ReturnType<typeof doc>) {
    await db
      .update(schema.postsTranslations)
      .set({ body: body as never, bodyText: plain(body) })
      .where(version('post', locale));
  }
  const goodBody = (locale: Locale, more: string[] = []) =>
    locale === 'en'
      ? words(CONTENT_LIMITS.postWords, [path.item.en, ...more])
      : characters(CONTENT_LIMITS.postCharacters, [path.item['zh-CN'], ...more]);
  async function setDescription(locale: Locale, body: ReturnType<typeof doc>) {
    await db
      .update(schema.catalogItemsTranslations)
      .set({ description: body as never, descriptionText: plain(body) })
      .where(version('item', locale));
  }
  const setItem = (patch: { model?: string; gallery?: string[] }) =>
    db.update(schema.catalogItems).set(patch).where(eq(schema.catalogItems.id, id.item));
  const setCover = (cover: string | null) =>
    db.update(schema.posts).set({ cover }).where(eq(schema.posts.id, id.post));

  async function scan(now?: Date) {
    return scanContent(db, {
      settings: await instanceSettings(db),
      active: await activeModules(db, registry),
      now,
    });
  }
  /** What a scan finds, as `category kind locale`. */
  const found = async () =>
    (await scan()).issues.map((issue) => `${issue.category} ${issue.entityType} ${issue.locale}`);

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'insaudit_scan'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example Corp',
      contentLanguages: [...LOCALES],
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
    actor = { id: adminId!, ip: '203.0.113.7' };
    for (const module of ['catalog', 'insights'] as const) {
      if (!(await activeModules(db, registry)).has(module)) {
        await switchModule(db, registry, { id: module, enabled: true }, actor);
      }
    }
    root = await mkdtemp(join(tmpdir(), 'bluepax-insaudit-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };

    // One page, one post and one catalog item, live in both languages.
    id.page = await createPage(ctx, { locale: 'en', title: 'About us', slug: 'about' }, actor);
    await createTranslation(
      ctx,
      id.page,
      { locale: 'zh-CN', title: '关于我们', slug: 'about' },
      actor,
    );
    id.post = await createPost(ctx, { locale: 'en', title: 'Pump guide', slug: 'guide' }, actor);
    await createPostTranslation(
      ctx,
      id.post,
      { locale: 'zh-CN', title: '水泵选型指南', slug: 'guide' },
      actor,
    );
    const [type] = await db
      .insert(schema.catalogTypes)
      .values({ key: 'products', name: { en: 'Products' }, sortOrder: 10 })
      .returning({ id: schema.catalogTypes.id });
    const category = await createCategory(
      db,
      { typeId: type!.id, locale: 'en', name: 'Pumps', slug: 'pumps' },
      actor,
    );
    await db.insert(schema.categoriesTranslations).values({
      entityId: category,
      locale: 'zh-CN',
      slug: 'pumps',
      name: '水泵',
      seo: emptySeo(),
    });
    id.item = await createItem(
      ctx,
      { locale: 'en', name: 'Pump A100', slug: 'a100', categoryId: category },
      actor,
    );
    await createItemTranslation(
      ctx,
      id.item,
      { locale: 'zh-CN', name: 'A100 水泵', slug: 'a100' },
      actor,
    );
    for (const locale of LOCALES) {
      await changeStatus(db, id.page, locale, 'publish', actor);
      await changePostStatus(db, id.post, locale, 'publish', actor);
      await changeItemStatus(db, id.item, locale, 'publish', actor);
    }
    const settings = await instanceSettings(db);
    const addresses = await publishedAddresses(
      db,
      routingSetup(settings).templates,
      ROUTE_KINDS,
      true,
    );
    for (const address of addresses) {
      const kind = ({ page: 'page', post: 'post', catalogItem: 'item' } as Record<string, Kind>)[
        address.type
      ];
      if (kind && address.id === id[kind]) path[kind][address.locale as Locale] = address.path;
    }

    // Everything the rules ask for.
    const file = (kind: string, name: string, n: number, alt: Record<string, string>) => ({
      kind,
      name,
      mimeType: kind === 'image' ? 'image/jpeg' : 'application/pdf',
      size: 1,
      sha256: String(n).repeat(64),
      key: `2026/12/${n}`,
      alt,
    });
    const media = await db
      .insert(schema.media)
      .values([
        file('image', 'pump.jpg', 1, { en: 'A pump', 'zh-CN': '一台水泵' }),
        // Only images need an alternative text.
        file('document', 'manual.pdf', 2, {}),
      ])
      .returning({ id: schema.media.id });
    id.image = media[0]!.id;
    id.file = media[1]!.id;
    const [author] = await db
      .insert(schema.authors)
      .values({})
      .returning({ id: schema.authors.id });
    id.author = author!.id;
    await db
      .insert(schema.postAuthorLinks)
      .values({ postId: id.post, authorId: id.author, sortOrder: 0 });
    const [spec] = await db
      .insert(schema.specDefinitions)
      .values({ key: 'power', name: { en: 'Power' }, type: 'number' })
      .returning({ id: schema.specDefinitions.id });
    id.spec = spec!.id;
    await db
      .insert(schema.catalogItemSpecs)
      .values({ itemId: id.item, specId: id.spec, numValue: '5' });
    await setCover(id.image);
    await setItem({ model: 'A100', gallery: [id.image, id.file] });
    for (const locale of LOCALES) {
      await setBlocks(locale, goodBlocks(locale));
      await setBody(locale, goodBody(locale));
      for (const kind of ['page', 'post', 'item'] as const) {
        await setSeo(kind, locale, {
          metaDescription: `About the ${kind}`,
          summary: `The ${kind} in one sentence.`,
        });
      }
    }
    await setDescription('en', words(CONTENT_LIMITS.itemWords));
    await setDescription('zh-CN', characters(CONTENT_LIMITS.itemCharacters));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('the rules', () => {
    it('finds nothing wrong with content that has everything', async () => {
      const outcome = await scan();
      expect(outcome.issues).toEqual([]);
      expect(outcome.scanned).toBe(6);
      expect(Object.keys(outcome.counts)).toEqual([...CONTENT_CATEGORIES]);
      expect(Object.values(outcome.counts).every((count) => count === 0)).toBe(true);
    });

    it('lists a missing language version until it is live', async () => {
      await changeStatus(db, id.page, 'zh-CN', 'unpublish', actor);
      const { issues, scanned } = await scan();
      expect(scanned).toBe(5);
      // Named by the primary language's title; the language is the one that is missing.
      expect(issues).toEqual([
        {
          category: 'missing-translation',
          entityType: 'page',
          entityId: id.page,
          locale: 'zh-CN',
          title: 'About us',
          detail: { from: ['en'], titleLocale: 'en' },
        },
      ]);
      await changeStatus(db, id.page, 'zh-CN', 'publish', actor);
      expect(await found()).toEqual([]);

      await changeItemStatus(db, id.item, 'en', 'unpublish', actor);
      const item = (await scan()).issues.filter((issue) => issue.entityType === 'catalog_item');
      expect(item).toMatchObject([
        { category: 'missing-translation', locale: 'en', title: 'A100 水泵' },
      ]);
      await changeItemStatus(db, id.item, 'en', 'publish', actor);
      expect(await found()).toEqual([]);
    });

    it('lists a missing meta description until it is written', async () => {
      await setSeo('post', 'en', { metaDescription: '  ' });
      expect(await found()).toEqual(['missing-meta post en']);
      await setSeo('post', 'en', { metaDescription: 'About the post' });
      expect(await found()).toEqual([]);
    });

    it('lists a search title wider than 60 until it is shortened', async () => {
      await setSeo('page', 'en', { metaTitle: 'a'.repeat(61) });
      // The meta title is not there: the title itself counts, wide characters twice.
      await db
        .update(schema.pagesTranslations)
        .set({ title: '关'.repeat(31) })
        .where(version('page', 'zh-CN'));
      const { issues } = await scan();
      expect(issues.map((issue) => [issue.category, issue.locale, issue.detail])).toEqual([
        ['long-title', 'en', { width: 61 }],
        ['long-title', 'zh-CN', { width: 62 }],
      ]);
      await setSeo('page', 'en', { metaTitle: 'a'.repeat(60) });
      await db
        .update(schema.pagesTranslations)
        .set({ title: '关'.repeat(30) })
        .where(version('page', 'zh-CN'));
      expect(await found()).toEqual([]);
      await setSeo('page', 'en', { metaTitle: '' });
      await db
        .update(schema.pagesTranslations)
        .set({ title: '关于我们' })
        .where(version('page', 'zh-CN'));
    });

    it('lists versions of one language that share a search title until they differ', async () => {
      await setSeo('post', 'en', { metaTitle: ' ABOUT  us ' });
      const { issues } = await scan();
      expect(
        issues.map((issue) => `${issue.category} ${issue.entityType} ${issue.locale}`),
      ).toEqual(['duplicate-title page en', 'duplicate-title post en']);
      expect(issues[0]!.detail).toEqual({
        count: 1,
        others: [{ kind: 'post', id: id.post, title: 'Pump guide' }],
      });
      // The same title in another language is not a duplicate.
      await setSeo('post', 'en', { metaTitle: '' });
      await setSeo('post', 'zh-CN', { metaTitle: 'About us' });
      expect(await found()).toEqual([]);
      await setSeo('post', 'zh-CN', { metaTitle: '' });
    });

    it('lists images without an alternative text in the language until it is written', async () => {
      await db
        .update(schema.media)
        .set({ alt: { en: 'A pump', 'zh-CN': ' ' } })
        .where(eq(schema.media.id, id.image));
      const { issues } = await scan();
      // The picture of the page, the cover of the post, the gallery of the item — never the
      // document next to it, and no other language's text stands in.
      expect(
        issues.map((issue) => `${issue.category} ${issue.entityType} ${issue.locale}`),
      ).toEqual([
        'missing-alt page zh-CN',
        'missing-alt post zh-CN',
        'missing-alt catalog_item zh-CN',
      ]);
      expect(issues[0]!.detail).toEqual({
        count: 1,
        images: [{ id: id.image, name: 'pump.jpg' }],
      });
      await db
        .update(schema.media)
        .set({ alt: { en: 'A pump', 'zh-CN': '一台水泵' } })
        .where(eq(schema.media.id, id.image));
      expect(await found()).toEqual([]);

      // An image inside the text counts as well.
      const [bare] = await db
        .insert(schema.media)
        .values({
          kind: 'image',
          name: 'chart.png',
          mimeType: 'image/png',
          size: 1,
          sha256: '3'.repeat(64),
          key: '2026/12/3',
        })
        .returning({ id: schema.media.id });
      const body = goodBody('en');
      body.content.push({ type: 'image', attrs: { mediaId: bare!.id } });
      await setBody('en', body);
      expect(await found()).toEqual(['missing-alt post en']);
      await setBody('en', goodBody('en'));
      expect(await found()).toEqual([]);
    });

    it('lists thin posts and catalog items until they are long enough, never pages', async () => {
      await setBody('en', words(CONTENT_LIMITS.postWords - 1, [path.item.en]));
      await setBody('zh-CN', characters(CONTENT_LIMITS.postCharacters - 1, [path.item['zh-CN']]));
      await setDescription('en', words(CONTENT_LIMITS.itemWords - 1));
      await setDescription('zh-CN', characters(CONTENT_LIMITS.itemCharacters - 1));
      const { issues } = await scan();
      expect(issues.map((issue) => [issue.entityType, issue.locale, issue.detail])).toEqual([
        ['post', 'en', { words: 299, characters: 0 }],
        ['post', 'zh-CN', { words: 0, characters: 499 }],
        ['catalog_item', 'zh-CN', { words: 0, characters: 99 }],
        ['catalog_item', 'en', { words: 49, characters: 0 }],
      ]);
      expect(issues.every((issue) => issue.category === 'thin-content')).toBe(true);
      for (const locale of LOCALES) await setBody(locale, goodBody(locale));
      await setDescription('en', words(CONTENT_LIMITS.itemWords));
      await setDescription('zh-CN', characters(CONTENT_LIMITS.itemCharacters));
      expect(await found()).toEqual([]);
    });

    it('has nothing to say about content without a link of the site (docs/adr/0088)', async () => {
      await setBlocks('en', [picture(id.image)]);
      await setBody('zh-CN', characters(CONTENT_LIMITS.postCharacters));
      const { issues, counts } = await scan();
      expect(issues).toEqual([]);
      expect(Object.keys(counts)).toEqual([...CONTENT_CATEGORIES]);
      // Files of the frontend, whose names may have a `%20`, are no broken links
      // (docs/adr/0062); nor is a link of the page to itself.
      await setBlocks('en', [
        richText(doc(paragraph('Here', `https://www.example.com${path.page.en}#top`))),
        richText(doc(paragraph('Map', '/sitemap.xml'))),
        richText(doc(paragraph('Sheet', '/downloads/Product%20Sheet.pdf'))),
        picture(id.image),
      ]);
      expect(await found()).toEqual([]);
      await setBlocks('en', goodBlocks('en'));
      await setBody('zh-CN', goodBody('zh-CN'));
      expect(await found()).toEqual([]);
    });

    it('lists links to addresses that answer 404 or 410 until they are corrected', async () => {
      await db
        .insert(schema.redirects)
        .values({ fromPath: '/en/gone', status: 410, source: 'manual' });
      await setBody('en', goodBody('en', ['/en/nope', 'https://www.example.com/en/gone?x=1']));
      const { issues } = await scan();
      expect(issues).toMatchObject([
        {
          category: 'broken-links',
          entityType: 'post',
          locale: 'en',
          detail: {
            count: 2,
            links: [
              { url: '/en/nope', status: 404 },
              { url: 'https://www.example.com/en/gone?x=1', status: 410 },
            ],
          },
        },
      ]);
      // Other sites are never judged, nor the frontend's own sections.
      await setBody(
        'en',
        goodBody('en', ['https://other.example/en/nope', '/en/blog', '/sitemap.xml']),
      );
      expect(await found()).toEqual([]);
      // In a block of a page as well.
      await setBlocks('zh-CN', [
        richText(doc(paragraph('坏链', '/zh-cn/nope'))),
        picture(id.image),
      ]);
      expect(await found()).toEqual(['broken-links page zh-CN']);
      await setBlocks('zh-CN', goodBlocks('zh-CN'));
      await setBody('en', goodBody('en'));
      expect(await found()).toEqual([]);
    });

    it('lists links that are redirected until they name the new address', async () => {
      await db
        .insert(schema.redirects)
        .values({ fromPath: '/en/old-about', toPath: path.page.en, status: 301, source: 'manual' });
      await setBody('en', goodBody('en', ['/en/old-about']));
      const { issues } = await scan();
      expect(issues).toMatchObject([
        {
          category: 'redirected-links',
          entityType: 'post',
          locale: 'en',
          detail: { count: 1, links: [{ url: '/en/old-about', to: path.page.en }] },
        },
      ]);
      await setBody('en', goodBody('en', [path.page.en]));
      expect(await found()).toEqual([]);
      await setBody('en', goodBody('en'));
    });

    it('lists versions without a one-sentence answer until it is written', async () => {
      await setSeo('item', 'en', { summary: '' });
      await setSeo('page', 'zh-CN', { summary: ' ' });
      expect(await found()).toEqual(['no-summary page zh-CN', 'no-summary catalog_item en']);
      await setSeo('item', 'en', { summary: 'A pump for clean water.' });
      await setSeo('page', 'zh-CN', { summary: '一句话。' });
      expect(await found()).toEqual([]);
    });

    it('lists posts and items whose structured data lacks a field until it is filled', async () => {
      await db.delete(schema.postAuthorLinks).where(eq(schema.postAuthorLinks.postId, id.post));
      await setCover(null);
      await setItem({ model: ' ', gallery: [id.file] });
      const { issues } = await scan();
      expect(issues.map((issue) => [issue.entityType, issue.locale, issue.detail])).toEqual([
        ['post', 'en', { missing: ['author', 'image'] }],
        ['post', 'zh-CN', { missing: ['author', 'image'] }],
        ['catalog_item', 'zh-CN', { missing: ['image', 'model'] }],
        ['catalog_item', 'en', { missing: ['image', 'model'] }],
      ]);
      expect(issues.every((issue) => issue.category === 'incomplete-schema')).toBe(true);

      // Any image the structured data can take will do for a post: here the share image of one
      // language, then the site's default share image.
      await db
        .insert(schema.postAuthorLinks)
        .values({ postId: id.post, authorId: id.author, sortOrder: 0 });
      await setItem({ model: 'A100', gallery: [id.image, id.file] });
      await setSeo('post', 'en', { ogImage: id.image });
      expect(await found()).toEqual(['incomplete-schema post zh-CN']);
      await setSeo('post', 'en', { ogImage: null });
      await db
        .insert(schema.settings)
        .values({ key: 'seo.defaults', value: { image: id.image } })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value: { image: id.image } } });
      expect(await found()).toEqual([]);
      await db.delete(schema.settings).where(eq(schema.settings.key, 'seo.defaults'));
      await setCover(id.image);
      expect(await found()).toEqual([]);
    });

    it('lists versions not changed for more than twelve months until they are', async () => {
      const now = new Date();
      const old = new Date(now.getTime() - (CONTENT_LIMITS.staleDays + 1) * DAY);
      await db
        .update(schema.pagesTranslations)
        .set({ updatedAt: old })
        .where(version('page', 'en'));
      await db
        .update(schema.postsTranslations)
        .set({ modifiedAt: old })
        .where(version('post', 'zh-CN'));
      // Never changed after it went live: the day it went live counts.
      await db
        .update(schema.catalogItemsTranslations)
        .set({ modifiedAt: null, publishedAt: old })
        .where(version('item', 'en'));
      const { issues } = await scan(now);
      expect(
        issues.map((issue) => `${issue.category} ${issue.entityType} ${issue.locale}`),
      ).toEqual(['stale page en', 'stale post zh-CN', 'stale catalog_item en']);
      expect(issues[0]!.detail).toEqual({ at: old.toISOString() });

      const recent = new Date(now.getTime() - (CONTENT_LIMITS.staleDays - 1) * DAY);
      await db
        .update(schema.pagesTranslations)
        .set({ updatedAt: recent })
        .where(version('page', 'en'));
      await db
        .update(schema.postsTranslations)
        .set({ modifiedAt: recent })
        .where(version('post', 'zh-CN'));
      await db
        .update(schema.catalogItemsTranslations)
        .set({ modifiedAt: recent })
        .where(version('item', 'en'));
      expect((await scan(now)).issues).toEqual([]);
    });

    it('lists catalog items without any spec value until one is filled in', async () => {
      await db.delete(schema.catalogItemSpecs).where(eq(schema.catalogItemSpecs.itemId, id.item));
      expect(await found()).toEqual(['no-specs catalog_item zh-CN', 'no-specs catalog_item en']);
      // A value written in one language only serves that language.
      const [text] = await db
        .insert(schema.specDefinitions)
        .values({ key: 'material', name: { en: 'Material' }, type: 'text' })
        .returning({ id: schema.specDefinitions.id });
      await db
        .insert(schema.catalogItemSpecs)
        .values({ itemId: id.item, specId: text!.id, locale: 'en', textValue: 'Steel' });
      expect(await found()).toEqual(['no-specs catalog_item zh-CN']);
      await db
        .insert(schema.catalogItemSpecs)
        .values({ itemId: id.item, specId: id.spec, numValue: '5' });
      expect(await found()).toEqual([]);
    });

    it('leaves the catalog out while it is switched off', async () => {
      await setSeo('item', 'en', { summary: '' });
      await switchModule(db, registry, { id: 'catalog', enabled: false }, actor);
      const outcome = await scan();
      expect(outcome.scanned).toBe(4);
      expect(Object.keys(outcome.counts)).not.toContain('no-specs');
      expect(outcome.issues.filter((issue) => issue.entityType === 'catalog_item')).toEqual([]);
      await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
      await setSeo('item', 'en', { summary: 'A pump for clean water.' });
      expect(await found()).toEqual([]);
    });

    it('costs the same statements however much content there is', async () => {
      const before = await recordQueries(() => scan());
      for (let n = 0; n < 12; n += 1) {
        const page = await createPage(
          ctx,
          { locale: 'en', title: `Extra page ${n}`, slug: `extra-${n}` },
          actor,
        );
        await changeStatus(db, page, 'en', 'publish', actor);
        const post = await createPost(
          ctx,
          { locale: 'en', title: `Extra post ${n}`, slug: `extra-${n}` },
          actor,
        );
        await changePostStatus(db, post, 'en', 'publish', actor);
      }
      const after = await recordQueries(() => scan());
      expect(after).toHaveLength(before.length);
      expect(after.length).toBeLessThanOrEqual(22);
      const outcome = await scan();
      expect(outcome.scanned).toBe(30);
      // Each of the 24 lacks its other language, a description and an answer; the posts
      // are thin and lack an author and an image as well.
      expect(outcome.counts).toMatchObject({
        'missing-translation': 24,
        'missing-meta': 24,
        'thin-content': 12,
        'no-summary': 24,
        'incomplete-schema': 12,
        stale: 0,
      });
      expect(outcome.issues).toHaveLength(96);
    });
  });

  // From here on the instance has the 24 extra versions above: 96 problems, 60 of the audit
  // and 24 + 12 of the readiness.
  describe('running a scan', () => {
    const sent: { name: string; data: unknown }[] = [];
    const jobs = {
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return 'job';
      },
    } as unknown as Pick<Jobs, 'send'>;
    const scans = () =>
      db
        .select()
        .from(schema.contentScans)
        .orderBy(schema.contentScans.createdAt, schema.contentScans.id);
    const issueCount = async (scanId?: string) =>
      (
        await db
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.contentIssues)
          .where(scanId ? eq(schema.contentIssues.scanId, scanId) : undefined)
      )[0]!.n;
    let first: string;

    it('queues a scan someone asked for, audited, and refuses a second one meanwhile', async () => {
      first = await requestContentScan(db, jobs, actor);
      expect(sent).toEqual([{ name: 'content-scan', data: { scanId: first } }]);
      expect(await scans()).toMatchObject([
        { id: first, status: 'queued', source: 'manual', requestedBy: actor.id, finishedAt: null },
      ]);
      const [entry] = await listAudit(db, { limit: 1 });
      expect(entry).toMatchObject({
        action: 'insights.content_scan',
        targetType: 'content_scan',
        targetId: first,
        ip: actor.ip,
        actorEmail: 'owner@example.com',
      });
      await expect(requestContentScan(db, jobs, actor)).rejects.toBeInstanceOf(ScanRunningError);
      // Nor does the daily job start one next to it.
      expect(await runContentScan({ db, registry }, {})).toBeNull();
      expect(await scans()).toHaveLength(1);
      expect(sent).toHaveLength(1);
    });

    it('runs the scan once and stores what it found', async () => {
      expect(await runContentScan({ db, registry }, { scanId: first })).toBe(first);
      const [row] = await scans();
      expect(row).toMatchObject({ status: 'done', scanned: 30, error: null });
      expect(row!.startedAt).not.toBeNull();
      expect(row!.finishedAt).not.toBeNull();
      expect(row!.counts).toMatchObject({ 'missing-meta': 24, 'broken-links': 0 });
      expect(await issueCount(first)).toBe(96);
      // A job delivered twice does nothing the second time.
      expect(await runContentScan({ db, registry }, { scanId: first })).toBeNull();
      expect(await runContentScan({ db, registry }, { scanId: actor.id })).toBeNull();
      expect(await issueCount()).toBe(96);
    });

    it('replaces the problems at the next scan and keeps the counts of the earlier one', async () => {
      // Put one thing right: the next scan no longer lists it.
      const [extra] = await db
        .select({ id: schema.pagesTranslations.id, seo: schema.pagesTranslations.seo })
        .from(schema.pagesTranslations)
        .where(eq(schema.pagesTranslations.title, 'Extra page 0'));
      await db
        .update(schema.pagesTranslations)
        .set({ seo: { ...extra!.seo, metaDescription: 'Now written' } })
        .where(eq(schema.pagesTranslations.id, extra!.id));
      const second = await runContentScan({ db, registry }, {});
      expect(second).not.toBeNull();
      const rows = await scans();
      expect(rows).toMatchObject([
        { id: first, status: 'done', counts: { 'missing-meta': 24 } },
        { id: second, status: 'done', source: 'schedule', requestedBy: null },
      ]);
      expect(rows[1]!.counts).toMatchObject({ 'missing-meta': 23 });
      expect(await issueCount(first)).toBe(0);
      expect(await issueCount(second!)).toBe(95);
    });

    it('treats a scan without progress as interrupted, and lets a new one start', async () => {
      const stuck = await requestContentScan(db, jobs, actor);
      await db
        .update(schema.contentScans)
        .set({ updatedAt: new Date(Date.now() - SCAN_STALE_MS - 60_000) })
        .where(eq(schema.contentScans.id, stuck));
      const next = await requestContentScan(db, jobs, actor);
      const rows = await scans();
      expect(rows.find((row) => row.id === stuck)).toMatchObject({
        status: 'failed',
        error: 'interrupted',
      });
      // The interrupted one writes nothing, should its job arrive after all.
      expect(await runContentScan({ db, registry }, { scanId: stuck })).toBeNull();
      expect(await runContentScan({ db, registry }, { scanId: next })).toBe(next);
      expect(await issueCount(next)).toBe(95);
      expect(await issueCount()).toBe(95);
    });

    it('records a scan that fails and keeps the results of the last good one', async () => {
      const good = (await scans()).findLast((row) => row.status === 'done')!.id;
      const [site] = await db.select().from(schema.settings).where(eq(schema.settings.key, 'site'));
      // A stored configuration that no longer reads makes the scan fail.
      await db
        .update(schema.settings)
        .set({ value: { ...(site!.value as object), name: 7 } })
        .where(eq(schema.settings.key, 'site'));
      const failing = await requestContentScan(db, jobs, actor);
      await expect(runContentScan({ db, registry }, { scanId: failing })).rejects.toThrow();
      await db
        .update(schema.settings)
        .set({ value: site!.value })
        .where(eq(schema.settings.key, 'site'));
      expect((await scans()).find((row) => row.id === failing)).toMatchObject({
        status: 'failed',
        error: 'error',
      });
      expect(await issueCount(good)).toBe(95);
      const settings = await instanceSettings(db);
      const report = await contentReport({
        db,
        panel: 'audit',
        active: await activeModules(db, registry),
        editable: [],
        timeZone: ZONE,
        languages: settings.languages.content,
        days: 7,
      });
      expect(report).toMatchObject({ failed: true, running: false, scan: { id: good } });
    });

    it('forgets scans older than 90 days', async () => {
      const [old] = await db
        .insert(schema.contentScans)
        .values({
          status: 'done',
          source: 'schedule',
          counts: {},
          createdAt: new Date(Date.now() - (CONTENT_LIMITS.keepDays + 1) * DAY),
          finishedAt: new Date(Date.now() - (CONTENT_LIMITS.keepDays + 1) * DAY),
        })
        .returning({ id: schema.contentScans.id });
      const [kept] = await db
        .insert(schema.contentScans)
        .values({
          status: 'done',
          source: 'schedule',
          counts: {},
          createdAt: new Date(Date.now() - (CONTENT_LIMITS.keepDays - 1) * DAY),
          finishedAt: new Date(Date.now() - (CONTENT_LIMITS.keepDays - 1) * DAY),
        })
        .returning({ id: schema.contentScans.id });
      await runContentScan({ db, registry }, {});
      const ids = (await scans()).map((row) => row.id);
      expect(ids).not.toContain(old!.id);
      expect(ids).toContain(kept!.id);
    });

    it('does nothing while the module is switched off, and keeps what it has', async () => {
      const handler = whileModuleActive(
        db,
        registry,
        'insights',
        async (job: { data: { scanId?: string } }) => {
          await runContentScan({ db, registry }, job.data);
        },
      );
      const before = await scans();
      await switchModule(db, registry, { id: 'insights', enabled: false }, actor);
      await handler({ data: {} });
      expect(await scans()).toEqual(before);
      expect(await issueCount()).toBe(95);
      await switchModule(db, registry, { id: 'insights', enabled: true }, actor);
      await handler({ data: {} });
      expect(await scans()).toHaveLength(before.length + 1);
    });
  });

  describe('what the panels read', () => {
    let latest: string;
    const report = async (input: Partial<ReportInput> = {}) => {
      const settings = await instanceSettings(db);
      return contentReport({
        db,
        panel: 'audit',
        active: await activeModules(db, registry),
        editable: ['page', 'post', 'catalog_item'],
        timeZone: ZONE,
        languages: settings.languages.content,
        days: 7,
        ...input,
      });
    };

    beforeAll(async () => {
      await db.delete(schema.contentScans);
    });

    it('shows nothing before the first scan, and that one is on its way', async () => {
      expect(await scanRunning(db)).toBe(false);
      expect(await report()).toEqual({
        scan: null,
        running: false,
        failed: false,
        categories: [],
        total: 0,
        trend: Array.from({ length: 7 }, (_, n) => ({
          day: daysBefore(zonedDay(new Date(), ZONE), 6 - n),
          count: null,
        })),
      });
      const jobs = { send: async () => 'job' } as unknown as Pick<Jobs, 'send'>;
      const queued = await requestContentScan(db, jobs, actor);
      expect(await report()).toMatchObject({ scan: null, running: true, failed: false });
      // What a panel asks meanwhile, with one small query (docs/adr/0062): the same answer.
      expect(await scanRunning(db)).toBe(true);
      // A scan nobody took for ten minutes no longer counts as running.
      expect(await scanRunning(db, new Date(Date.now() + 11 * 60_000))).toBe(false);
      latest = (await runContentScan({ db, registry }, { scanId: queued }))!;
      expect(await scanRunning(db)).toBe(false);
    });

    it('lists each category of its panel with its number, the first 50 of each', async () => {
      const audit = await report();
      expect(audit.scan).toMatchObject({ id: latest, scanned: 30, source: 'manual' });
      expect(audit.running).toBe(false);
      expect(audit.categories.map((category) => category.category)).toEqual([
        ...CONTENT_AUDIT_CATEGORIES,
      ]);
      const count = (name: string, from = audit) =>
        from.categories.find((category) => category.category === name)!.count;
      expect(count('missing-translation')).toBe(24);
      expect(count('missing-meta')).toBe(23);
      expect(count('broken-links')).toBe(0);
      expect(audit.total).toBe(59);

      const readiness = await report({ panel: 'readiness' });
      expect(readiness.categories.map((category) => category.category)).toEqual([
        ...CONTENT_READINESS_CATEGORIES,
      ]);
      expect(readiness.total).toBe(36);
      expect(count('no-summary', readiness)).toBe(24);

      // More than 50 of one kind: the number is whole, the list is cut.
      await db.insert(schema.contentIssues).values(
        Array.from({ length: 40 }, (_, n) => ({
          scanId: latest,
          category: 'missing-meta',
          entityType: 'catalog_item',
          entityId: id.item,
          locale: 'en',
          title: `Made up ${n}`,
          detail: {},
          position: 1000 + n,
        })),
      );
      const many = (await report()).categories.find(
        (category) => category.category === 'missing-meta',
      )!;
      expect(many.count).toBe(63);
      expect(many.issues).toHaveLength(CONTENT_LIMITS.listed);
      // In the order of the scan: the made-up ones come last and are cut first.
      expect(many.issues.filter((issue) => issue.kind === 'catalog_item')).toHaveLength(27);
    });

    it('leaves out what a version up to 1.4.2 listed for want of internal links', async () => {
      // As that version left it: a number of its own, and its entries until the next scan
      // replaces them (docs/adr/0088).
      const before = await report();
      const [old] = await db
        .select({ counts: schema.contentScans.counts })
        .from(schema.contentScans)
        .where(eq(schema.contentScans.id, latest));
      await db
        .update(schema.contentScans)
        .set({ counts: { ...old!.counts, 'no-internal-links': 24 } })
        .where(eq(schema.contentScans.id, latest));
      await db.insert(schema.contentIssues).values(
        LOCALES.map((locale, n) => ({
          scanId: latest,
          category: 'no-internal-links',
          entityType: 'page',
          entityId: id.page,
          locale,
          title: `Links to nothing ${n}`,
          detail: {},
          position: 3000 + n,
        })),
      );
      // Neither the list, nor the total, nor the trend knows of it, on either panel.
      expect(await report()).toEqual(before);
      const readiness = await report({ panel: 'readiness' });
      expect(readiness.categories.map((category) => category.category)).toEqual([
        ...CONTENT_READINESS_CATEGORIES,
      ]);
      expect(readiness.total).toBe(36);
    });

    it('links to the editor only for what the account may edit, and hides kinds that are off', async () => {
      const [issue] = (await report()).categories[0]!.issues;
      expect(issue).toMatchObject({ kind: 'page', locale: 'zh-CN', dir: 'ltr' });
      expect(issue!.href).toBe(`/pages/${issue!.href!.split('/')[2]!.split('?')[0]}?locale=zh-CN`);
      // A title is shown in the direction of its own language, which for a missing language
      // version is not the language of the entry.
      await db.insert(schema.contentIssues).values(
        [{ from: ['en'], titleLocale: 'en' }, { from: ['en'] }].map((detail, n) => ({
          scanId: latest,
          category: 'long-title',
          entityType: 'page',
          entityId: id.page,
          locale: 'ar',
          title: `Made up ${n}`,
          detail,
          position: 2000 + n,
        })),
      );
      const made = (await report()).categories.find(
        (category) => category.category === 'long-title',
      )!;
      expect(made.issues.map((entry) => entry.dir)).toEqual(['ltr', 'rtl']);
      const viewer = await report({ editable: ['post'] });
      const kinds = viewer.categories.flatMap((category) => category.issues);
      expect(
        kinds.filter((entry) => entry.kind === 'page').every((entry) => entry.href === null),
      ).toBe(true);
      expect(
        kinds.filter((entry) => entry.kind === 'post').every((entry) => entry.href !== null),
      ).toBe(true);
      expect(kinds.some((entry) => entry.kind === 'post')).toBe(true);

      const active = new Set(await activeModules(db, registry));
      active.delete('catalog');
      const without = await report({ active });
      const meta = without.categories.find((category) => category.category === 'missing-meta')!;
      expect(meta.count).toBe(23);
      expect(meta.issues.some((entry) => entry.kind === 'catalog_item')).toBe(false);
    });

    it('draws the trend from the last scan of each day of the viewer', async () => {
      const today = zonedDay(new Date(), ZONE);
      const at = (day: string, time: string) =>
        sql`(${day}::date + ${time}::time) at time zone ${ZONE}`;
      const past = (day: string, time: string, counts: Record<string, number>) => ({
        status: 'done' as const,
        source: 'schedule' as const,
        counts,
        createdAt: at(day, time),
        finishedAt: at(day, time),
      });
      const two = daysBefore(today, 2);
      await db.insert(schema.contentScans).values([
        past(two, '03:00', { 'missing-meta': 9, 'no-summary': 100 }),
        past(two, '15:00', { 'missing-meta': 4, 'broken-links': 1, 'no-summary': 7 }),
        // Outside seven days, inside 28.
        past(daysBefore(today, 10), '03:00', { 'long-title': 2 }),
      ]);
      const week = await report();
      expect(week.trend.map((point) => point.count)).toEqual([null, null, null, null, 5, null, 59]);
      expect(week.trend.at(-1)!.day).toBe(today);
      expect(week.trend[4]!.day).toBe(two);
      const readiness = await report({ panel: 'readiness' });
      expect(readiness.trend.map((point) => point.count)).toEqual([
        null,
        null,
        null,
        null,
        7,
        null,
        36,
      ]);
      const month = await report({ days: 28 });
      expect(month.trend).toHaveLength(28);
      expect(month.trend[17]).toEqual({ day: daysBefore(today, 10), count: 2 });
      // The newest finished scan is still the one shown.
      expect(month.scan!.id).toBe(latest);
    });

    it('still shows the latest scan when it is older than the range', async () => {
      await db
        .update(schema.contentScans)
        .set({
          finishedAt: sql`now() - interval '40 days'`,
          createdAt: sql`now() - interval '40 days'`,
        })
        .where(eq(schema.contentScans.status, 'done'));
      const old = await report();
      expect(old.scan).not.toBeNull();
      expect(old.trend.every((point) => point.count === null)).toBe(true);
    });

    it('reads a panel in four statements at most', async () => {
      const settings = await instanceSettings(db);
      const active = await activeModules(db, registry);
      const statements = await recordQueries(() =>
        contentReport({
          db,
          panel: 'audit',
          active,
          editable: [],
          timeZone: ZONE,
          languages: settings.languages.content,
          days: 90,
        }),
      );
      expect(statements.length).toBeLessThanOrEqual(4);
    });
  });

  describe('the daily schedule', () => {
    const fake = (current: { cron: string; tz: string } | null) => {
      const written: unknown[][] = [];
      const jobs = {
        getSchedule: async () => current,
        schedule: async (...args: unknown[]) => {
          written.push(args);
        },
      } as unknown as Pick<Jobs, 'schedule' | 'getSchedule'>;
      return { jobs, written };
    };

    it('is written at 03:00 UTC when it is missing or an older version left another zone', async () => {
      const missing = fake(null);
      await syncScanSchedule(db, missing.jobs);
      expect(missing.written).toEqual([
        [
          'content-scan',
          '0 3 * * *',
          {},
          { key: SCAN_SCHEDULE.key, tz: 'UTC', singletonKey: SCAN_SCHEDULE.key, missed: 'once' },
        ],
      ]);
      const same = fake({ cron: '0 3 * * *', tz: 'UTC' });
      await syncScanSchedule(db, same.jobs);
      expect(same.written).toEqual([]);
      const moved = fake({ cron: '0 3 * * *', tz: 'Asia/Tokyo' });
      await syncScanSchedule(db, moved.jobs);
      expect(moved.written).toHaveLength(1);
    });

    it('waits for the instance to be set up', async () => {
      const empty = createPool(await freshTestDatabase(baseUrl!, 'insaudit_empty'), 2);
      try {
        await runMigrations(empty, migrationSets(migrations, migrationSetNames()));
        const { jobs, written } = fake(null);
        await syncScanSchedule(createDatabase(empty), jobs);
        expect(written).toEqual([]);
      } finally {
        await empty.end();
      }
    });
  });
});
