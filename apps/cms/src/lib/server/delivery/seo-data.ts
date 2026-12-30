// The SEO data of the Delivery API (docs/spec/README.md chapter 17, "SEO 数据与事件";
// docs/adr/0023): `GET /seo/sitemap` and its segments, `/seo/robots`, `/seo/llms`,
// `/seo/redirects` and `/feed`. Every address comes from the route templates; the frontend turns
// the data into files (the SDK writes the XML, robots.txt and llms.txt come finished).
import {
  FEED_SIZE,
  LLMS_CATALOG_ITEMS,
  LLMS_POSTS,
  REDIRECTS_PAGE_SIZE,
  SITEMAP_PAGE_SIZE,
  SITEMAP_TYPES,
  type Feed,
  type Llms,
  type RedirectList,
  type CrawlerList,
  type Robots,
  type SitemapIndex,
  type SitemapSegment,
  type SitemapType,
} from '@bluepax/cms-client/contract';
import { schema, type SeoFields } from '@bluepax/db';
import {
  absoluteUrl,
  isListRoute,
  LIST_ROUTE_KINDS,
  routePath,
  type RouteKind,
} from '@bluepax/presets';
import { and, asc, count, eq, max, sql } from 'drizzle-orm';
import { entryPath } from '../content/routes.ts';
import { emptySeo } from '../content/seo.ts';
import { locationOf } from '../modules/seo/paths.ts';
import { crawlerRules } from '../modules/seo/crawlers.ts';
import { readRobots, readSeoData } from '../modules/seo/settings.ts';
import { DeliveryError, iso, requestLocale, type DeliveryContext } from './context.ts';
import type { HandlerResult } from './operations.ts';
import { listPosts } from './posts.ts';
import { listPageTexts } from './list-pages.ts';
import { ogImageOf } from './media.ts';

/** One language version that has an address, with what decides whether it is listed. */
interface Listed {
  type: SitemapType;
  id: string;
  locale: string;
  route: RouteKind;
  slug: string;
  title: string;
  description: string;
  seo: SeoFields;
  /** For posts: when it was first published (newest first in llms.txt). */
  publishedAt: Date | null;
  lastModified: Date | null;
  sortOrder: number;
  /** Catalog entries: the key of their type, for `{type}`. */
  typeKey?: string;
  /** Catalog categories and items: the category's slug in the language, for `{category}`. */
  category?: string;
}

/**
 * The page of all posts and the page of all post categories (docs/adr/0069), listed among the
 * pages: a segment type of their own would be one that frontends with an older SDK do not serve.
 * They change with what they list.
 */
async function listPageRows(ctx: DeliveryContext): Promise<Listed[]> {
  const p = schema.postsTranslations;
  const c = schema.postCategoriesTranslations;
  const settings = await readSeoData(ctx.db, 'seo.lists');
  const languages = {
    postList: () =>
      ctx.db
        .select({
          locale: p.locale,
          updatedAt:
            sql<Date>`max(coalesce(${p.modifiedAt}, ${p.publishedAt}, ${p.updatedAt}))`.mapWith(
              p.updatedAt,
            ),
        })
        .from(p)
        .where(eq(p.status, 'published'))
        .groupBy(p.locale),
    postCategoryList: () =>
      ctx.db
        .select({ locale: c.locale, updatedAt: max(c.updatedAt) })
        .from(c)
        .groupBy(c.locale),
  };
  const result: Listed[] = [];
  for (const [sortOrder, type] of LIST_ROUTE_KINDS.entries()) {
    if (ctx.routing.templates[type] === '') continue;
    for (const { locale, updatedAt } of await languages[type]()) {
      result.push({
        type: 'page',
        id: type,
        locale,
        route: type,
        slug: '',
        ...listPageTexts(settings, type, locale),
        seo: emptySeo(),
        publishedAt: null,
        lastModified: updatedAt,
        sortOrder,
      });
    }
  }
  return result;
}

async function rowsOf(ctx: DeliveryContext, type: SitemapType): Promise<Listed[]> {
  const db = ctx.db;
  // Nothing of the catalog has an address while its module is off.
  if (type.startsWith('catalog') && !ctx.active.has('catalog')) return [];
  switch (type) {
    case 'page': {
      const t = schema.pagesTranslations;
      const rows = await db
        .select({
          id: t.entityId,
          locale: t.locale,
          slug: t.slug,
          title: t.title,
          seo: t.seo,
          updatedAt: t.updatedAt,
          isHome: schema.pages.isHome,
        })
        .from(t)
        .innerJoin(schema.pages, eq(schema.pages.id, t.entityId))
        .where(eq(t.status, 'published'));
      const pages = rows.map((r): Listed => ({
        type,
        id: r.id,
        locale: r.locale,
        route: r.isHome ? 'home' : 'page',
        slug: r.slug,
        title: r.title,
        description: '',
        seo: r.seo,
        publishedAt: null,
        lastModified: r.updatedAt,
        sortOrder: 0,
      }));
      return [...pages, ...(await listPageRows(ctx))];
    }
    case 'post': {
      const t = schema.postsTranslations;
      const rows = await db
        .select({
          id: t.entityId,
          locale: t.locale,
          slug: t.slug,
          title: t.title,
          excerpt: t.excerpt,
          seo: t.seo,
          publishedAt: t.publishedAt,
          modifiedAt: t.modifiedAt,
          updatedAt: t.updatedAt,
        })
        .from(t)
        .where(eq(t.status, 'published'));
      return rows.map((r) => ({
        type,
        id: r.id,
        locale: r.locale,
        route: 'post',
        slug: r.slug,
        title: r.title,
        description: r.excerpt,
        seo: r.seo,
        publishedAt: r.publishedAt,
        lastModified: r.modifiedAt ?? r.publishedAt ?? r.updatedAt,
        sortOrder: 0,
      }));
    }
    case 'postCategory':
    case 'tag': {
      const t = type === 'tag' ? schema.tagsTranslations : schema.postCategoriesTranslations;
      const main = type === 'tag' ? null : schema.postCategories;
      const rows = main
        ? await db
            .select({
              id: t.entityId,
              locale: t.locale,
              slug: t.slug,
              name: t.name,
              description: t.description,
              seo: t.seo,
              updatedAt: t.updatedAt,
              sortOrder: main.sortOrder,
            })
            .from(t)
            .innerJoin(main, eq(main.id, t.entityId))
        : (
            await db
              .select({
                id: t.entityId,
                locale: t.locale,
                slug: t.slug,
                name: t.name,
                description: t.description,
                seo: t.seo,
                updatedAt: t.updatedAt,
              })
              .from(t)
          ).map((r) => ({ ...r, sortOrder: 0 }));
      return rows.map((r) => ({
        type,
        id: r.id,
        locale: r.locale,
        route: type,
        slug: r.slug,
        title: r.name,
        description: r.description,
        seo: r.seo,
        publishedAt: null,
        lastModified: r.updatedAt,
        sortOrder: r.sortOrder,
      }));
    }
    case 'author': {
      const t = schema.authorsTranslations;
      const rows = await db
        .select({
          id: t.entityId,
          locale: t.locale,
          slug: t.slug,
          name: t.name,
          bio: t.bio,
          seo: t.seo,
          updatedAt: t.updatedAt,
        })
        .from(t)
        .innerJoin(schema.authors, eq(schema.authors.id, t.entityId))
        .where(eq(schema.authors.publicPage, true));
      return rows.map((r) => ({
        type,
        id: r.id,
        locale: r.locale,
        route: 'author',
        slug: r.slug,
        title: r.name,
        description: r.bio,
        seo: r.seo,
        publishedAt: null,
        lastModified: r.updatedAt,
        sortOrder: 0,
      }));
    }
    case 'catalogType': {
      // A type's page exists in the languages it has a category in; it has a name only, in
      // that language or else in the primary one, and changes with its categories.
      const types = schema.catalogTypes;
      const c = schema.categories;
      const t = schema.categoriesTranslations;
      const rows = await db
        .select({
          id: types.id,
          key: types.key,
          name: types.name,
          sortOrder: types.sortOrder,
          locale: t.locale,
          updatedAt: sql<Date>`greatest(${types.updatedAt}, max(${t.updatedAt}))`.mapWith(
            t.updatedAt,
          ),
        })
        .from(types)
        .innerJoin(c, eq(c.catalogTypeId, types.id))
        .innerJoin(t, eq(t.entityId, c.id))
        .where(eq(types.enabled, true))
        .groupBy(types.id, t.locale);
      return rows.map((r) => ({
        type,
        id: r.id,
        locale: r.locale,
        route: 'catalogType',
        slug: '',
        title: r.name[r.locale] || r.name[ctx.routing.primary] || '',
        description: '',
        seo: emptySeo(),
        publishedAt: null,
        lastModified: r.updatedAt,
        sortOrder: r.sortOrder,
        typeKey: r.key,
      }));
    }
    case 'catalogCategory': {
      const types = schema.catalogTypes;
      const c = schema.categories;
      const t = schema.categoriesTranslations;
      const rows = await db
        .select({
          id: t.entityId,
          locale: t.locale,
          slug: t.slug,
          name: t.name,
          description: t.description,
          seo: t.seo,
          updatedAt: t.updatedAt,
          sortOrder: c.sortOrder,
          key: types.key,
        })
        .from(t)
        .innerJoin(c, eq(c.id, t.entityId))
        .innerJoin(types, eq(types.id, c.catalogTypeId))
        .where(eq(types.enabled, true));
      return rows.map((r) => ({
        type,
        id: r.id,
        locale: r.locale,
        route: 'catalogCategory',
        slug: r.slug,
        title: r.name,
        description: r.description,
        seo: r.seo,
        publishedAt: null,
        lastModified: r.updatedAt,
        sortOrder: r.sortOrder,
        typeKey: r.key,
        category: r.slug,
      }));
    }
    case 'catalogItem': {
      // The category must have a version in the item's language (docs/adr/0038).
      const types = schema.catalogTypes;
      const i = schema.catalogItems;
      const t = schema.catalogItemsTranslations;
      const ct = schema.categoriesTranslations;
      const rows = await db
        .select({
          id: t.entityId,
          locale: t.locale,
          slug: t.slug,
          name: t.name,
          seo: t.seo,
          publishedAt: t.publishedAt,
          modifiedAt: t.modifiedAt,
          updatedAt: t.updatedAt,
          key: types.key,
          category: ct.slug,
        })
        .from(t)
        .innerJoin(i, eq(i.id, t.entityId))
        .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, t.locale)))
        .innerJoin(types, eq(types.id, i.catalogTypeId))
        .where(and(eq(t.status, 'published'), eq(types.enabled, true)));
      return rows.map((r) => ({
        type,
        id: r.id,
        locale: r.locale,
        route: 'catalogItem',
        slug: r.slug,
        title: r.name,
        description: r.seo.summary ?? '',
        seo: r.seo,
        publishedAt: r.publishedAt,
        lastModified: r.modifiedAt ?? r.publishedAt ?? r.updatedAt,
        sortOrder: 0,
        typeKey: r.key,
        category: r.category,
      }));
    }
  }
}

/** A listed language version with its address. */
interface Placed extends Listed {
  path: string;
  loc: string;
}

/**
 * Language versions of a type that search engines may index: published, in a content language,
 * not `noindex` and without a canonical URL that points elsewhere.
 */
async function indexable(ctx: DeliveryContext, type: SitemapType): Promise<Placed[]> {
  const { baseUrl } = ctx.config.frontend;
  const languages = new Set(ctx.routing.languages);
  const rows = await rowsOf(ctx, type);
  return rows.flatMap((row) => {
    if (!languages.has(row.locale) || !row.seo.robots.index) return [];
    const path = entryPath(ctx.routing.templates, {
      type: row.type,
      id: row.id,
      route: row.route,
      locale: row.locale,
      slug: row.slug,
      ...(row.typeKey !== undefined && { typeKey: row.typeKey }),
      ...(row.category !== undefined && { category: row.category }),
    });
    const loc = absoluteUrl(baseUrl, path);
    if (row.seo.canonical && row.seo.canonical !== loc) return [];
    return [{ ...row, path, loc }];
  });
}

const later = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);

/** The sitemap entries of a type, in a stable order, with their alternates. */
async function sitemapEntries(ctx: DeliveryContext, type: SitemapType) {
  const listed = await indexable(ctx, type);
  const byId = new Map<string, Placed[]>();
  for (const entry of listed) {
    const list = byId.get(entry.id);
    if (list) list.push(entry);
    else byId.set(entry.id, [entry]);
  }
  const order = new Map(ctx.routing.languages.map((code, i) => [code, i]));
  return listed
    .map((entry) => {
      const versions = (byId.get(entry.id) ?? []).sort(
        (a, b) => order.get(a.locale)! - order.get(b.locale)!,
      );
      const alternates =
        versions.length < 2
          ? []
          : [
              ...versions.map((v) => ({ hreflang: v.locale, href: v.loc })),
              ...versions
                .filter((v) => v.locale === ctx.routing.primary)
                .map((v) => ({ hreflang: 'x-default', href: v.loc })),
            ];
      return { loc: entry.loc, lastModified: entry.lastModified, alternates };
    })
    .sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));
}

/** An address the sitemap lists. */
export interface SitemapAddress {
  /** What the address shows, and the ID of that content; a list page's own type (type `page`). */
  type: SitemapType;
  id: string;
  path: string;
  url: string;
  locale: string;
  /** A home page. */
  home: boolean;
  lastModified: Date | null;
}

/**
 * Every address the sitemap lists, with its frontend path: what the crawler statistics compare
 * the visits with (docs/adr/0057) and what the index status is checked for (docs/adr/0058).
 */
export async function sitemapAddresses(ctx: DeliveryContext): Promise<SitemapAddress[]> {
  const addresses: SitemapAddress[] = [];
  for (const type of SITEMAP_TYPES) {
    for (const entry of await indexable(ctx, type)) {
      addresses.push({
        type,
        id: entry.id,
        path: entry.path,
        url: entry.loc,
        locale: entry.locale,
        home: entry.route === 'home',
        lastModified: entry.lastModified,
      });
    }
  }
  return addresses;
}

export async function sitemapIndex(ctx: DeliveryContext): Promise<HandlerResult> {
  const segments: SitemapIndex['segments'] = [];
  let latest: Date | null = null;
  for (const type of SITEMAP_TYPES) {
    const entries = await sitemapEntries(ctx, type);
    for (let start = 0, page = 1; start < entries.length; start += SITEMAP_PAGE_SIZE, page++) {
      const part = entries.slice(start, start + SITEMAP_PAGE_SIZE);
      const modified = part.reduce<Date | null>((m, e) => later(m, e.lastModified), null);
      latest = later(latest, modified);
      segments.push({ type, page, count: part.length, lastModified: iso(modified) });
    }
  }
  const body: SitemapIndex = { pageSize: SITEMAP_PAGE_SIZE, segments };
  return { body, lastModified: latest };
}

export async function sitemapSegment(
  ctx: DeliveryContext,
  type: string,
  params: URLSearchParams,
): Promise<HandlerResult> {
  if (!(SITEMAP_TYPES as readonly string[]).includes(type)) {
    throw new DeliveryError(404, 'not_found', 'No sitemap segment of this type');
  }
  const value = params.get('page');
  const page = value === null || value === '' ? 1 : /^\d{1,6}$/.test(value) ? Number(value) : 0;
  if (page < 1) {
    throw new DeliveryError(400, 'invalid_query', 'page must be an integer from 1', {
      parameter: 'page',
    });
  }
  const entries = await sitemapEntries(ctx, type as SitemapType);
  const part = entries.slice((page - 1) * SITEMAP_PAGE_SIZE, page * SITEMAP_PAGE_SIZE);
  if (part.length === 0 && page > 1) throw new DeliveryError(404, 'not_found', 'No such page');
  const modified = part.reduce<Date | null>((m, e) => later(m, e.lastModified), null);
  const body: SitemapSegment = {
    type: type as SitemapType,
    page,
    pageSize: SITEMAP_PAGE_SIZE,
    total: entries.length,
    entries: part.map((e) => ({ ...e, lastModified: iso(e.lastModified) })),
  };
  return { body, lastModified: modified };
}

// ---------------------------------------------------------------------------------------------
// robots.txt

/** `{frontend base URL}/sitemap.xml`, where the frontend serves the index. */
export function sitemapUrl(ctx: DeliveryContext): string {
  return absoluteUrl(ctx.config.frontend.baseUrl, '/sitemap.xml');
}

export function robotsText(
  robots: { index: boolean; blockedAiCrawlers: readonly string[]; extra: string },
  sitemap: string | null,
): string {
  const groups: string[] = [];
  if (!robots.index) {
    groups.push('User-agent: *\nDisallow: /');
  } else {
    groups.push('User-agent: *\nAllow: /');
    for (const agent of robots.blockedAiCrawlers) groups.push(`User-agent: ${agent}\nDisallow: /`);
  }
  if (robots.extra) groups.push(robots.extra);
  if (sitemap) groups.push(`Sitemap: ${sitemap}`);
  return `${groups.join('\n\n')}\n`;
}

export async function robots(ctx: DeliveryContext): Promise<HandlerResult> {
  const value = await readRobots(ctx.db);
  const sitemap = value.index ? sitemapUrl(ctx) : null;
  const body: Robots = { ...value, sitemap, text: robotsText(value, sitemap) };
  return { body };
}

/**
 * `GET /seo/crawlers`: the crawlers whose visits are counted, for the frontend to compare each
 * request's User-Agent with, and whether such events are stored now — they are while the
 * insights module is on (chapter 14, "AI 爬虫统计"; docs/adr/0057).
 */
export async function crawlers(ctx: DeliveryContext): Promise<HandlerResult> {
  const body: CrawlerList = {
    reporting: ctx.active.has('insights'),
    crawlers: await crawlerRules(ctx.db),
  };
  return { body };
}

// ---------------------------------------------------------------------------------------------
// llms.txt (llmstxt.org)

/** The name of a language in itself, e.g. `简体中文` or `English`. */
export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** One line of text: no line breaks, no runs of spaces. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function linkLine(link: { title: string; url: string; description: string }): string {
  const title = oneLine(link.title).replace(/([[\]\\])/g, '\\$1');
  const url = link.url.replace(/[()\s]/g, (c) => encodeURIComponent(c));
  return `- [${title}](${url})${link.description ? `: ${oneLine(link.description)}` : ''}`;
}

export function llmsText(data: Omit<Llms, 'text'>): string {
  const lines = [`# ${oneLine(data.title)}`, ''];
  if (data.summary) lines.push(`> ${oneLine(data.summary)}`, '');
  for (const section of data.sections) {
    const main = [...(section.home ? [section.home] : []), ...section.pages, ...section.lists];
    // A language with nothing listed yet gets no heading.
    const listed =
      main.length +
      section.posts.length +
      section.categories.length +
      section.catalog.length +
      section.catalogItems.length;
    if (listed === 0) continue;
    lines.push(`## ${oneLine(section.name)} (${section.locale})`, '');
    if (main.length > 0) lines.push(...main.map(linkLine), '');
    if (section.posts.length > 0) lines.push('### Posts', '', ...section.posts.map(linkLine), '');
    if (section.categories.length > 0) {
      lines.push('### Categories', '', ...section.categories.map(linkLine), '');
    }
    if (section.catalog.length > 0) {
      lines.push('### Catalog', '', ...section.catalog.map(linkLine), '');
    }
    if (section.catalogItems.length > 0) {
      lines.push('### Catalog items', '', ...section.catalogItems.map(linkLine), '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export async function llms(ctx: DeliveryContext): Promise<HandlerResult> {
  const defaults = await readSeoData(ctx.db, 'seo.defaults');
  const [pages, posts, categories, catalogTypes, catalogCategories, catalogItems] = [
    await indexable(ctx, 'page'),
    await indexable(ctx, 'post'),
    await indexable(ctx, 'postCategory'),
    await indexable(ctx, 'catalogType'),
    await indexable(ctx, 'catalogCategory'),
    await indexable(ctx, 'catalogItem'),
  ];
  const newest = (a: Placed, b: Placed) =>
    (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0) || a.loc.localeCompare(b.loc);
  const link = (entry: Placed) => ({
    title: entry.seo.metaTitle || entry.title,
    url: entry.loc,
    description: entry.seo.metaDescription || entry.description,
  });
  const byTitle = (a: Placed, b: Placed) => a.title.localeCompare(b.title, a.locale);
  const sections: Llms['sections'] = ctx.routing.languages.map((locale) => {
    const home = pages.find((p) => p.locale === locale && p.route === 'home');
    return {
      locale,
      name: languageName(locale),
      home: home
        ? {
            ...link(home),
            description: home.seo.metaDescription || defaults.description[locale] || '',
          }
        : null,
      pages: pages
        .filter((p) => p.locale === locale && p.route === 'page')
        .sort(byTitle)
        .map(link),
      lists: pages
        .filter((p) => p.locale === locale && isListRoute(p.route))
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map(link),
      posts: posts
        .filter((p) => p.locale === locale)
        .sort(newest)
        .slice(0, LLMS_POSTS)
        .map(link),
      categories: categories
        .filter((c) => c.locale === locale)
        .sort((a, b) => a.sortOrder - b.sortOrder || byTitle(a, b))
        .map(link),
      // Every type in its order, followed by its categories in theirs. A category whose type
      // page is not listed (no index) still is.
      catalog: [...new Set([...catalogTypes, ...catalogCategories].map((entry) => entry.typeKey!))]
        .map((key) => ({
          key,
          page: catalogTypes.find((t) => t.locale === locale && t.typeKey === key),
          categories: catalogCategories
            .filter((c) => c.locale === locale && c.typeKey === key)
            .sort((a, b) => a.sortOrder - b.sortOrder || byTitle(a, b)),
        }))
        .sort(
          (a, b) =>
            (a.page?.sortOrder ?? 0) - (b.page?.sortOrder ?? 0) || a.key.localeCompare(b.key),
        )
        .flatMap((group) => [...(group.page ? [group.page] : []), ...group.categories])
        .map(link),
      catalogItems: catalogItems
        .filter((item) => item.locale === locale)
        .sort(newest)
        .slice(0, LLMS_CATALOG_ITEMS)
        .map(link),
    };
  });
  const data = {
    title: ctx.config.site.name,
    summary: defaults.description[ctx.routing.primary] ?? '',
    sections,
  };
  const body: Llms = { ...data, text: llmsText(data) };
  return { body };
}

// ---------------------------------------------------------------------------------------------
// The redirect table

export async function redirectList(
  ctx: DeliveryContext,
  params: URLSearchParams,
): Promise<HandlerResult> {
  const number = (name: string, fallback: number, limit: number) => {
    const value = params.get(name);
    if (value === null || value === '') return fallback;
    const n = /^\d{1,6}$/.test(value) ? Number(value) : 0;
    if (n < 1 || n > limit) {
      throw new DeliveryError(
        400,
        'invalid_query',
        `${name} must be an integer from 1 to ${limit}`,
        {
          parameter: name,
        },
      );
    }
    return n;
  };
  const page = number('page', 1, 10_000);
  const pageSize = number('pageSize', REDIRECTS_PAGE_SIZE.default, REDIRECTS_PAGE_SIZE.max);
  const r = schema.redirects;
  const [total] = await ctx.db.select({ n: count(), latest: max(r.updatedAt) }).from(r);
  const rows = await ctx.db
    .select({ from: r.fromPath, to: r.toPath, status: r.status })
    .from(r)
    .orderBy(asc(r.fromPath))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  const body: RedirectList = {
    items: rows.map((row) => ({
      from: locationOf(row.from),
      to: row.to === null ? null : locationOf(row.to),
      status: row.status,
    })),
    page,
    pageSize,
    total: total?.n ?? 0,
  };
  return { body, lastModified: total?.latest ?? null };
}

// ---------------------------------------------------------------------------------------------
// RSS

export async function feed(ctx: DeliveryContext, params: URLSearchParams): Promise<HandlerResult> {
  const locale = requestLocale(ctx, params.get('locale'));
  const defaults = await readSeoData(ctx.db, 'seo.defaults');
  const { body: list } = await listPosts(
    ctx,
    new URLSearchParams({ locale, pageSize: String(FEED_SIZE) }),
  );
  const { baseUrl } = ctx.config.frontend;
  const items: Feed['items'] = list.items.map((post) => ({
    id: post.id,
    title: post.title,
    url: absoluteUrl(baseUrl, post.path),
    summary: post.excerpt,
    publishedAt: post.publishedAt,
    modifiedAt: post.modifiedAt,
    authors: post.authors.map((a) => a.name),
    categories: post.categories.map((c) => c.name),
    image: ogImageOf(post.cover, locale),
  }));
  const updated = items.reduce<string | null>((latest, item) => {
    const at = item.modifiedAt ?? item.publishedAt;
    return at && (!latest || at > latest) ? at : latest;
  }, null);
  const body: Feed = {
    locale,
    title: ctx.config.site.name,
    description: defaults.description[locale] ?? '',
    link: absoluteUrl(baseUrl, routePath(ctx.routing.templates.home, { locale })),
    updated,
    items,
  };
  return { body, lastModified: updated ? new Date(updated) : null };
}
