// The `seo` object of page N of a list (docs/spec/README.md chapter 17; docs/adr/0086): canonical,
// `og.url`, hreflang, `x-default` and the page's own JSON-LD `url` carry the page number, only the
// languages whose list has that page are named, and page 1 and requests without `listPage` stay as
// they were. Which languages have a page is checked against what the list endpoints answer.
// Needs PostgreSQL (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Seo } from '@bluepax/cms-client/contract';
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
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptySeo } from '../content/seo.ts';
import { activeModules, initializeInstance } from '../instance.ts';
import { switchModule } from '../module-switches.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { previewSecret } from '../modules/api/frontend.ts';
import { issueDeliveryToken } from '../modules/api/tokens.ts';
import { handleDeliveryRequest } from './http.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const SITE = 'https://www.example.com';

/** Entries of every list per language; the primary language, zh-CN, is not the longest. */
const ENTRIES = { en: 5, 'zh-CN': 3, de: 1 } as const;
type Locale = keyof typeof ENTRIES;
const LOCALES = Object.keys(ENTRIES) as Locale[];
const seo = emptySeo();
const doc = { type: 'doc', content: [] } as never;

describe.skipIf(!baseUrl)('delivery api: pages of a list', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let token: string;

  async function call(path: string) {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1${path}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      {
        db,
        storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }),
        registry,
        origin: CMS,
        clientIp: '203.0.113.9',
        previewSecret: () => previewSecret(db, Buffer.alloc(32, 9)),
      },
    );
    return { status: response.status, body: await response.json() };
  }

  async function get(path: string) {
    const { status, body } = await call(path);
    expect(status, `${path}: ${JSON.stringify(body)}`).toBe(200);
    return body;
  }

  /** What each kind of list belongs to, where its `seo` is and what the list itself is. */
  const KINDS: Record<
    string,
    {
      path: (locale: Locale) => string;
      of: (locale: Locale) => string;
      // A method, so that each kind can name the part of the answer it reads.
      seo(body: unknown): Seo;
      list: (locale: Locale) => string;
    }
  > = {
    postList: {
      path: (l) => `/${l.toLowerCase()}/blog`,
      of: (l) => `/list-pages/postList?locale=${l}`,
      seo: (body: { seo: Seo }) => body.seo,
      list: (l) => `/posts?locale=${l}`,
    },
    postCategoryList: {
      path: (l) => `/${l.toLowerCase()}/blog/category`,
      of: (l) => `/list-pages/postCategoryList?locale=${l}`,
      seo: (body: { seo: Seo }) => body.seo,
      list: (l) => `/post-categories?locale=${l}`,
    },
    postCategory: {
      path: (l) => `/${l.toLowerCase()}/blog/category/news-${l.toLowerCase()}`,
      of: (l) => `/post-categories?locale=${l}&slug=news-${l.toLowerCase()}`,
      seo: (body: { items: { seo: Seo }[] }) => body.items[0]!.seo,
      list: (l) => `/posts?locale=${l}&category=news-${l.toLowerCase()}`,
    },
    tag: {
      path: (l) => `/${l.toLowerCase()}/blog/tag/tips-${l.toLowerCase()}`,
      of: (l) => `/tags?locale=${l}&slug=tips-${l.toLowerCase()}`,
      seo: (body: { items: { seo: Seo }[] }) => body.items[0]!.seo,
      list: (l) => `/posts?locale=${l}&tag=tips-${l.toLowerCase()}`,
    },
    author: {
      path: (l) => `/${l.toLowerCase()}/authors/ada-${l.toLowerCase()}`,
      of: (l) => `/authors/ada-${l.toLowerCase()}?locale=${l}`,
      seo: (body: { seo: Seo }) => body.seo,
      list: (l) => `/posts?locale=${l}&author=ada-${l.toLowerCase()}`,
    },
    catalogType: {
      path: (l) => `/${l.toLowerCase()}/products`,
      of: (l) => `/catalog/products/categories?locale=${l}`,
      seo: (body: { type: { seo: Seo } }) => body.type.seo,
      list: (l) => `/catalog/products/items?locale=${l}`,
    },
    catalogCategory: {
      path: (l) => `/${l.toLowerCase()}/products/pumps-${l.toLowerCase()}`,
      of: (l) => `/catalog/products/categories?locale=${l}&slug=pumps-${l.toLowerCase()}`,
      seo: (body: { categories: { seo: Seo }[] }) => body.categories[0]!.seo,
      list: (l) => `/catalog/products/items?locale=${l}&category=pumps-${l.toLowerCase()}`,
    },
  };

  async function seoOf(kind: string, locale: Locale, listing = ''): Promise<Seo> {
    const { of, seo: pick } = KINDS[kind]!;
    return pick(await get(of(locale) + listing));
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-delivery-listing-'));
    pool = createPool(await freshTestDatabase(baseUrl!, 'delivery_listing'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Corp',
        contentLanguages: ['zh-CN', 'en', 'de'],
        primaryLanguage: 'zh-CN',
        adminLocale: 'en',
        frontendBaseUrl: SITE,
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
    const actor = { id: adminId!, ip: '203.0.113.7' };
    if (!(await activeModules(db, registry)).has('catalog')) {
      await switchModule(db, registry, { id: 'catalog', enabled: true }, actor);
    }
    token = (await issueDeliveryToken(db, { name: 'f', scopes: ['delivery:read'] }, actor)).token;

    await db.delete(schema.postCategories);
    await db.delete(schema.tags);
    await db.delete(schema.authors);
    await db.delete(schema.catalogTypes);
    const versions = (slug: string) =>
      LOCALES.map((locale) => ({
        locale,
        slug: `${slug}-${locale.toLowerCase()}`,
        name: `${slug} ${locale}`,
        seo,
      }));
    // Five categories in English, three in Chinese, one in German: the first has all of them.
    const categories = await db
      .insert(schema.postCategories)
      .values(Array.from({ length: 5 }, (_, sortOrder) => ({ sortOrder })))
      .returning({ id: schema.postCategories.id });
    for (const [n, { id }] of categories.entries()) {
      await db.insert(schema.postCategoriesTranslations).values(
        versions(n === 0 ? 'news' : `more${n}`)
          .filter((v) => n < ENTRIES[v.locale])
          .map((v) => ({ ...v, entityId: id })),
      );
    }
    const [tag] = await db.insert(schema.tags).values({}).returning({ id: schema.tags.id });
    await db
      .insert(schema.tagsTranslations)
      .values(versions('tips').map((v) => ({ ...v, entityId: tag!.id })));
    const [author] = await db
      .insert(schema.authors)
      .values({ publicPage: true })
      .returning({ id: schema.authors.id });
    await db
      .insert(schema.authorsTranslations)
      .values(versions('ada').map((v) => ({ ...v, entityId: author!.id })));
    const [type] = await db
      .insert(schema.catalogTypes)
      .values({ key: 'products', name: { en: 'Products' } })
      .returning({ id: schema.catalogTypes.id });
    const [pumps] = await db
      .insert(schema.categories)
      .values({ catalogTypeId: type!.id })
      .returning({ id: schema.categories.id });
    await db
      .insert(schema.categoriesTranslations)
      .values(versions('pumps').map((v) => ({ ...v, entityId: pumps!.id })));

    // Every post and item has all three languages; those beyond the count are drafts.
    for (let n = 0; n < 5; n++) {
      const status = (locale: Locale) => (n < ENTRIES[locale] ? 'published' : 'draft') as never;
      const publishedAt = new Date(Date.UTC(2026, 0, n + 1));
      const [post] = await db.insert(schema.posts).values({}).returning({ id: schema.posts.id });
      await db.insert(schema.postsTranslations).values(
        versions(`post${n}`).map(({ name, ...v }) => ({
          ...v,
          title: name,
          body: doc,
          entityId: post!.id,
          status: status(v.locale),
          publishedAt,
        })),
      );
      const link = { postId: post!.id, sortOrder: 0 };
      await db.insert(schema.postCategoryLinks).values({ ...link, categoryId: categories[0]!.id });
      await db.insert(schema.postTagLinks).values({ ...link, tagId: tag!.id });
      await db.insert(schema.postAuthorLinks).values({ ...link, authorId: author!.id });
      const [item] = await db
        .insert(schema.catalogItems)
        .values({ catalogTypeId: type!.id, categoryId: pumps!.id })
        .returning({ id: schema.catalogItems.id });
      await db.insert(schema.catalogItemsTranslations).values(
        versions(`item${n}`).map((v) => ({
          ...v,
          description: doc,
          entityId: item!.id,
          status: status(v.locale),
          publishedAt,
        })),
      );
    }
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.each(Object.keys(KINDS))('points page N of a %s at itself', async (kind) => {
    const { path, list } = KINDS[kind]!;
    // Two a page: three pages in English, two in Chinese, one in German.
    for (const page of [2, 3]) {
      const has: Locale[] = [];
      for (const locale of LOCALES) {
        const { items } = await get(`${list(locale)}&page=${page}&pageSize=2`);
        if (items.length > 0) has.push(locale);
      }
      expect(has).toEqual(page === 2 ? ['en', 'zh-CN'] : ['en']);

      const own = `${SITE}${path('en')}?page=${page}`;
      const value = await seoOf(kind, 'en', `&listPage=${page}&listPageSize=2`);
      expect(value.canonical).toBe(own);
      expect(value.og.url).toBe(own);
      expect(value.jsonLd.url).toBe(own);
      // The entities of the page keep their own addresses.
      expect(value.jsonLd).toMatchObject(
        kind === 'author'
          ? { mainEntity: { url: `${SITE}${path('en')}` } }
          : { publisher: { url: SITE }, isPartOf: { url: `${SITE}/en` } },
      );
      expect(Object.fromEntries(value.hreflang.map((h) => [h.hreflang, h.href]))).toEqual({
        ...Object.fromEntries(has.map((l) => [l, `${SITE}${path(l)}?page=${page}`])),
        // Only while the primary language has the page.
        ...(page === 2 && { 'x-default': `${SITE}${path('zh-CN')}?page=2` }),
      });
    }
    // The other side names the same addresses.
    const english = await seoOf(kind, 'en', '&listPage=2&listPageSize=2');
    const chinese = await seoOf(kind, 'zh-CN', '&listPage=2&listPageSize=2');
    expect(chinese.canonical).toBe(`${SITE}${path('zh-CN')}?page=2`);
    expect(chinese.hreflang).toEqual(english.hreflang);
  });

  it.each(Object.keys(KINDS))('leaves page 1 of a %s as it was', async (kind) => {
    const plain = await seoOf(kind, 'en');
    expect(plain.canonical).toBe(`${SITE}${KINDS[kind]!.path('en')}`);
    expect(JSON.stringify(plain)).not.toContain('page=');
    expect(plain.hreflang.map((h) => h.hreflang).sort()).toEqual([
      'de',
      'en',
      'x-default',
      'zh-CN',
    ]);
    expect(await seoOf(kind, 'en', '&listPage=1&listPageSize=2')).toEqual(plain);
  });

  it('counts 20 a page unless told otherwise, and refuses what is no page', async () => {
    // Five posts are one page of 20: no language has a second one.
    expect((await seoOf('postList', 'en', '&listPage=2')).hreflang).toEqual([]);
    for (const query of ['listPage=0', 'listPage=x', 'listPage=10001', 'listPageSize=101']) {
      const { status, body } = await call(`/list-pages/postList?locale=en&${query}`);
      expect(status, query).toBe(400);
      expect(body.error.code, query).toBe('invalid_query');
    }
  });

  it('pages only what the request names', async () => {
    // Without `slug` every category would be on page 2 of its posts.
    const terms = await get('/post-categories?locale=en&listPage=2&listPageSize=2');
    expect(JSON.stringify(terms)).not.toContain('page=');
    // With `slug` the page is the category's, not the type's.
    const catalog = await get(
      '/catalog/products/categories?locale=en&slug=pumps-en&listPage=2&listPageSize=2',
    );
    expect(catalog.type.seo.canonical).toBe(`${SITE}/en/products`);
    expect(catalog.categories[0].seo.canonical).toBe(`${SITE}/en/products/pumps-en?page=2`);
  });

  it('keeps a canonical URL entered by hand, unless it is the page itself', async () => {
    const t = schema.tagsTranslations;
    const enter = (canonical: string) =>
      db
        .update(t)
        .set({ seo: { ...seo, canonical } })
        .where(eq(t.slug, 'tips-en'));
    await enter('https://other.example.org/tips');
    const elsewhere = await seoOf('tag', 'en', '&listPage=2&listPageSize=2');
    expect(elsewhere.canonical).toBe('https://other.example.org/tips');
    expect(elsewhere.jsonLd.url).toBe('https://other.example.org/tips');
    await enter(`${SITE}/en/blog/tag/tips-en`);
    const own = await seoOf('tag', 'en', '&listPage=2&listPageSize=2');
    expect(own.canonical).toBe(`${SITE}/en/blog/tag/tips-en?page=2`);
    await enter('');
  });
});
