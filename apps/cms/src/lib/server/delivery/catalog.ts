// Delivery endpoints of the catalog module (docs/spec/README.md chapter 17, "目录接口";
// docs/adr/0039): `/catalog/{type}/categories`, `/catalog/{type}/items` with the spec and brand
// filters, and `/catalog/{type}/items/{slug}`. `{type}` is the key of an enabled catalog type.
//
// What is given out: categories with a version in the language; items that are published in it
// and whose category has a version in it (their address needs its slug, docs/adr/0038); of an
// item's spec values those of the specs that apply to its type or category. Names of types,
// specs, options and brands fall back to the primary language, since they are dictionary
// entries an admin may not have translated; content never falls back.
import { richTextCatalogItems, richTextMedia, type RichTextDoc } from '@bluepax/cms-blocks';
import type {
  CatalogBrand,
  CatalogCategory,
  CatalogCategoryCard,
  CatalogCategoryList,
  CatalogCategoryRef,
  CatalogFilters,
  CatalogItem,
  CatalogItemList,
  CatalogItemSummary,
  CatalogSelector,
  CatalogSpecValue,
  CatalogTypeRef,
  Media,
  Site,
} from '@bluepax/cms-client/contract';
import {
  allQueries,
  schema,
  type ContentStatus,
  type ItemDownload,
  type Localized,
  type RichTextJson,
  type SeoFields,
  type SpecType,
} from '@bluepax/db';
import { absoluteUrl, isCatalogKey, routePath } from '@bluepax/presets';
import { and, asc, count, desc, eq, inArray, isNotNull, max, sql, type SQL } from 'drizzle-orm';
import { addressesOf, entryPath } from '../content/routes.ts';
import { emptySeo } from '../content/seo.ts';
import { SHARED, findCopy } from '../content/working-copies.ts';
import { brandsEnabled } from '../modules/catalog/common.ts';
import {
  readContent,
  readShared,
  type ItemShared,
  type SpecValue,
} from '../modules/catalog/items.ts';
import { preselectedBusinessType } from '../modules/inquiries/form.ts';
import { queryTerms, searchQuery } from '../search/query.ts';
import { richTextPlain } from '../search/text.ts';
import {
  DeliveryError,
  iso,
  notFound,
  pagination,
  requestLocale,
  slugParam,
  type DeliveryContext,
} from './context.ts';
import { listingPage } from './listing.ts';
import { richTextHtml } from './html.ts';
import { compact } from './posts.ts';
import { buildSeo, firstImage, PublisherCache, websiteNode } from './seo.ts';

const types = schema.catalogTypes;
const c = schema.categories;
const ct = schema.categoriesTranslations;
const i = schema.catalogItems;
const it = schema.catalogItemsTranslations;
const v = schema.catalogItemSpecs;

type TypeRow = typeof types.$inferSelect;

/** The name of a dictionary entry: in the language, else in the primary one. */
function named(ctx: DeliveryContext, names: Localized, locale: string): string {
  return names[locale] || names[ctx.routing.primary] || '';
}

const invalid = (parameter: string, message: string) =>
  new DeliveryError(400, 'invalid_query', message, { parameter });

const latest = (...times: (Date | null | undefined)[]): Date | null => {
  const known = times.filter((time): time is Date => time != null);
  return known.length === 0 ? null : new Date(Math.max(...known.map((time) => time.getTime())));
};

// ---------------------------------------------------------------------------------------------
// Types and categories

/** The enabled catalog type with a key; anything else answers 404. */
async function enabledType(ctx: DeliveryContext, key: string): Promise<TypeRow> {
  if (!isCatalogKey(key)) throw notFound('catalog type');
  const [row] = await ctx.db
    .select()
    .from(types)
    .where(and(eq(types.key, key), eq(types.enabled, true)));
  if (!row) throw notFound('catalog type');
  return row;
}

const typePath = (ctx: DeliveryContext, key: string, locale: string) =>
  routePath(ctx.routing.templates.catalogType, { locale, type: key });

/** A type's page exists in a language once the type has a category there (chapter 16). */
async function typeHasPage(ctx: DeliveryContext, typeId: string, locale: string) {
  const [row] = await ctx.db
    .select({ id: c.id })
    .from(c)
    .innerJoin(ct, eq(ct.entityId, c.id))
    .where(and(eq(c.catalogTypeId, typeId), eq(ct.locale, locale)))
    .limit(1);
  return row !== undefined;
}

function typeRef(
  ctx: DeliveryContext,
  type: Pick<TypeRow, 'id' | 'key' | 'name'>,
  locale: string,
  hasPage: boolean,
): CatalogTypeRef {
  return {
    id: type.id,
    key: type.key,
    name: named(ctx, type.name, locale),
    path: hasPage ? typePath(ctx, type.key, locale) : null,
  };
}

function categoryPath(ctx: DeliveryContext, typeKey: string, locale: string, slug: string) {
  return routePath(ctx.routing.templates.catalogCategory, {
    locale,
    type: typeKey,
    category: slug,
  });
}

/**
 * The enabled catalog types of `/site`, in their order, each with the address of its page in
 * the languages that have one. None while the module is off.
 */
export async function siteCatalogTypes(
  ctx: DeliveryContext,
  locale: string,
): Promise<{ types: Site['catalogTypes']; lastModified: Date | null }> {
  if (!ctx.active.has('catalog')) return { types: [], lastModified: null };
  const rows = await ctx.db
    .select()
    .from(types)
    .where(eq(types.enabled, true))
    .orderBy(asc(types.sortOrder), asc(types.createdAt), asc(types.id));
  const paths = await addressesOf(
    ctx.db,
    ctx.routing,
    'catalogType',
    rows.map((row) => row.id),
  );
  return {
    types: rows.map((row) => ({
      id: row.id,
      key: row.key,
      name: named(ctx, row.name, locale),
      paths: paths.get(row.id) ?? {},
    })),
    lastModified: latest(...rows.map((row) => row.updatedAt)),
  };
}

/** `GET /catalog/{type}/categories`: the type and its categories in a language, not paged. */
export async function listCatalogCategories(
  ctx: DeliveryContext,
  typeKey: string,
  params: URLSearchParams,
): Promise<{ body: CatalogCategoryList; lastModified: Date | null }> {
  const locale = requestLocale(ctx, params.get('locale'));
  const type = await enabledType(ctx, typeKey);
  const slug = slugParam(params.get('slug'));
  const rows = await ctx.db
    .select({
      id: c.id,
      cover: c.cover,
      showFilters: c.showFilters,
      updatedAt: c.updatedAt,
      slug: ct.slug,
      name: ct.name,
      description: ct.description,
      seo: ct.seo,
      translatedAt: ct.updatedAt,
    })
    .from(c)
    .innerJoin(ct, eq(ct.entityId, c.id))
    .where(
      and(
        eq(c.catalogTypeId, type.id),
        eq(ct.locale, locale),
        slug ? eq(ct.slug, slug) : undefined,
      ),
    )
    .orderBy(asc(c.sortOrder), asc(c.createdAt), asc(c.id));
  const ids = rows.map((row) => row.id);
  const counts =
    ids.length === 0
      ? []
      : await ctx.db
          .select({ id: i.categoryId, n: count() })
          .from(it)
          .innerJoin(i, eq(i.id, it.entityId))
          .where(and(eq(it.locale, locale), eq(it.status, 'published'), inArray(i.categoryId, ids)))
          .groupBy(i.categoryId);
  const hasPage = rows.length > 0 || (slug !== null && (await typeHasPage(ctx, type.id, locale)));
  const alternates = await addressesOf(ctx.db, ctx.routing, 'catalogCategory', ids);
  const typeAlternates = hasPage
    ? (await addressesOf(ctx.db, ctx.routing, 'catalogType', [type.id])).get(type.id)!
    : {};
  await ctx.media.load(rows.flatMap((row) => [row.cover, row.seo.ogImage]));
  const publishers = new PublisherCache(ctx);
  const typeName = named(ctx, type.name, locale);

  const categories: CatalogCategory[] = [];
  for (const row of rows) {
    const path = categoryPath(ctx, type.key, locale, row.slug);
    const cover = ctx.media.get(row.cover);
    categories.push({
      id: row.id,
      locale,
      slug: row.slug,
      name: row.name,
      description: row.description,
      cover,
      showFilters: row.showFilters,
      itemCount: counts.find((entry) => entry.id === row.id)?.n ?? 0,
      path,
      seo: await buildSeo(ctx, publishers, {
        type: 'catalogCategory',
        locale,
        path,
        alternates: alternates.get(row.id)!,
        listing: slug
          ? await listingPage(ctx, { type: 'catalogCategory', id: row.id }, params)
          : null,
        title: row.name,
        description: row.description,
        seo: row.seo,
        image: firstImage([ctx.media.get(row.seo.ogImage), cover]),
        jsonLd: () =>
          compact({
            '@type': 'CollectionPage',
            name: row.name,
            description: row.seo.metaDescription || row.description || undefined,
            isPartOf: websiteNode(ctx, locale),
          }),
      }),
    });
  }
  const ref = typeRef(ctx, type, locale, hasPage);
  const body: CatalogCategoryList = {
    locale,
    type: {
      ...ref,
      // A type has a name only: the description and the share image are the site's defaults.
      seo:
        ref.path === null
          ? null
          : await buildSeo(ctx, publishers, {
              type: 'catalogType',
              locale,
              path: ref.path,
              alternates: typeAlternates,
              // With `slug` the page in question is the category's, not the type's.
              listing: slug
                ? null
                : await listingPage(ctx, { type: 'catalogType', id: type.id }, params),
              title: typeName,
              description: '',
              seo: emptySeo(),
              image: null,
              jsonLd: () => ({
                '@type': 'CollectionPage',
                name: typeName,
                isPartOf: websiteNode(ctx, locale),
              }),
            }),
    },
    categories,
  };
  return {
    body,
    lastModified: latest(
      type.updatedAt,
      ...rows.flatMap((row) => [row.updatedAt, row.translatedAt]),
    ),
  };
}

// ---------------------------------------------------------------------------------------------
// The spec dictionary and the brands

interface Spec {
  id: string;
  key: string;
  name: Localized;
  unit: string;
  type: SpecType;
  filterable: boolean;
  onCard: boolean;
  /** In dictionary order. */
  options: { id: string; key: string; label: Localized }[];
  typeIds: Set<string>;
  categoryIds: Set<string>;
}

const dictionaries = new WeakMap<DeliveryContext, Promise<Spec[]>>();

/** Every spec with its options and scopes, in dictionary order; read once per request. */
function specDictionary(ctx: DeliveryContext): Promise<Spec[]> {
  let value = dictionaries.get(ctx);
  if (!value) {
    value = (async () => {
      const d = schema.specDefinitions;
      const o = schema.specOptions;
      const s = schema.specScopes;
      const [specs, options, scopes] = await allQueries(ctx.db, [
        () => ctx.db.select().from(d).orderBy(asc(d.sortOrder), asc(d.createdAt)),
        () => ctx.db.select().from(o).orderBy(asc(o.sortOrder), asc(o.createdAt)),
        () => ctx.db.select().from(s),
      ]);
      return specs.map((spec) => ({
        id: spec.id,
        key: spec.key,
        name: spec.name,
        unit: spec.unit,
        type: spec.type,
        filterable: spec.filterable,
        onCard: spec.onCard,
        options: options
          .filter((option) => option.specId === spec.id)
          .map((option) => ({ id: option.id, key: option.key, label: option.label })),
        typeIds: new Set(
          scopes.flatMap((x) => (x.specId === spec.id && x.catalogTypeId ? [x.catalogTypeId] : [])),
        ),
        categoryIds: new Set(
          scopes.flatMap((x) => (x.specId === spec.id && x.categoryId ? [x.categoryId] : [])),
        ),
      }));
    })();
    dictionaries.set(ctx, value);
  }
  return value;
}

/** Whether a spec applies to an item (chapter 8, "适用的目录与品类"). */
const applies = (spec: Spec, item: { catalogTypeId: string; categoryId: string }) =>
  spec.typeIds.has(item.catalogTypeId) || spec.categoryIds.has(item.categoryId);

/** The same as a condition on the item of a query. */
function appliesSql(spec: Spec): SQL {
  const conditions: SQL[] = [];
  if (spec.typeIds.size > 0) conditions.push(inArray(i.catalogTypeId, [...spec.typeIds]));
  if (spec.categoryIds.size > 0) conditions.push(inArray(i.categoryId, [...spec.categoryIds]));
  if (conditions.length === 0) return sql`false`;
  return sql`(${sql.join(conditions, sql` or `)})`;
}

const brandSwitches = new WeakMap<DeliveryContext, Promise<boolean>>();

/** Whether items have a brand (the dictionary's switch); read once per request. */
function brandsOn(ctx: DeliveryContext): Promise<boolean> {
  let value = brandSwitches.get(ctx);
  if (!value) {
    value = brandsEnabled(ctx.db);
    brandSwitches.set(ctx, value);
  }
  return value;
}

type BrandRow = typeof schema.brands.$inferSelect;

/** Brands by ID, in dictionary order; none while the dictionary is off. */
async function brandRows(
  ctx: DeliveryContext,
  ids: readonly (string | null)[],
): Promise<BrandRow[]> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0 || !(await brandsOn(ctx))) return [];
  const b = schema.brands;
  return ctx.db
    .select()
    .from(b)
    .where(inArray(b.id, wanted))
    .orderBy(asc(b.sortOrder), asc(b.createdAt));
}

/** A brand in a language; its logo must have been loaded. */
function brandOf(ctx: DeliveryContext, row: BrandRow, locale: string): CatalogBrand {
  return {
    id: row.id,
    key: row.key,
    name: named(ctx, row.name, locale),
    logo: ctx.media.get(row.logo),
  };
}

/** The live spec values of items, by item and spec, in the form of `ItemShared.specs`. */
async function liveSpecs(
  ctx: DeliveryContext,
  ids: readonly string[],
): Promise<Map<string, Record<string, SpecValue>>> {
  const result = new Map<string, Record<string, SpecValue>>(ids.map((id) => [id, {}]));
  if (ids.length === 0) return result;
  const rows = await ctx.db
    .select({
      itemId: v.itemId,
      specId: v.specId,
      locale: v.locale,
      num: v.numValue,
      text: v.textValue,
      optionId: v.optionId,
    })
    .from(v)
    .where(inArray(v.itemId, [...ids]));
  for (const row of rows) {
    const specs = result.get(row.itemId)!;
    const current = specs[row.specId];
    if (row.optionId) {
      const options = current && 'options' in current ? current.options : [];
      specs[row.specId] = { options: [...options, row.optionId] };
    } else if (row.num !== null) {
      specs[row.specId] = { num: Number(row.num) };
    } else if (row.text !== null) {
      const text = current && 'text' in current ? current.text : {};
      specs[row.specId] = { text: { ...text, [row.locale]: row.text } };
    }
  }
  return result;
}

/**
 * The spec values an item gives out, in dictionary order: only of specs that apply to it, and
 * only those with a value in the language. `cardOnly` keeps the specs marked for cards.
 */
function specValues(
  ctx: DeliveryContext,
  dictionary: readonly Spec[],
  item: { catalogTypeId: string; categoryId: string },
  values: Record<string, SpecValue>,
  locale: string,
  cardOnly: boolean,
): CatalogSpecValue[] {
  const result: CatalogSpecValue[] = [];
  for (const spec of dictionary) {
    if (!applies(spec, item) || (cardOnly && !spec.onCard)) continue;
    const value = values[spec.id];
    if (!value) continue;
    const base = {
      key: spec.key,
      name: named(ctx, spec.name, locale),
      unit: spec.unit,
      type: spec.type,
      onCard: spec.onCard,
      number: null,
      text: null,
      options: [],
    } satisfies CatalogSpecValue;
    if (spec.type === 'number' && 'num' in value) {
      result.push({ ...base, number: value.num });
    } else if (spec.type === 'text' && 'text' in value) {
      const text = value.text[locale];
      if (text) result.push({ ...base, text });
    } else if (spec.type === 'enum' && 'options' in value) {
      const options = spec.options
        .filter((option) => value.options.includes(option.id))
        .map((option) => ({ key: option.key, label: named(ctx, option.label, locale) }));
      if (options.length > 0) result.push({ ...base, options });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Item cards

const cardColumns = {
  id: it.entityId,
  locale: it.locale,
  slug: it.slug,
  name: it.name,
  seo: it.seo,
  status: it.status,
  publishedAt: it.publishedAt,
  modifiedAt: it.modifiedAt,
  updatedAt: it.updatedAt,
  catalogTypeId: i.catalogTypeId,
  categoryId: i.categoryId,
  model: i.model,
  brandId: i.brandId,
  gallery: i.gallery,
  sharedUpdatedAt: i.updatedAt,
  categorySlug: ct.slug,
  categoryName: ct.name,
  typeKey: types.key,
};

interface CardRow {
  id: string;
  locale: string;
  slug: string;
  name: string;
  seo: SeoFields;
  status: ContentStatus;
  publishedAt: Date | null;
  modifiedAt: Date | null;
  updatedAt: Date;
  catalogTypeId: string;
  categoryId: string;
  model: string;
  brandId: string | null;
  gallery: string[];
  sharedUpdatedAt: Date;
  categorySlug: string;
  categoryName: string;
  typeKey: string;
}

/**
 * Item languages with their item, their category in the same language and their type: an item
 * whose category has no version in the language is not in it.
 */
function cardQuery(ctx: DeliveryContext) {
  return ctx.db
    .select(cardColumns)
    .from(it)
    .innerJoin(i, eq(i.id, it.entityId))
    .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, it.locale)))
    .innerJoin(types, eq(types.id, i.catalogTypeId));
}

function categoryRef(ctx: DeliveryContext, row: CardRow): CatalogCategoryRef {
  return {
    id: row.categoryId,
    slug: row.categorySlug,
    name: row.categoryName,
    path: categoryPath(ctx, row.typeKey, row.locale, row.categorySlug),
  };
}

function itemPath(ctx: DeliveryContext, row: CardRow): string {
  return entryPath(ctx.routing.templates, {
    type: 'catalogItem',
    route: 'catalogItem',
    id: row.id,
    locale: row.locale,
    slug: row.slug,
    typeKey: row.typeKey,
    category: row.categorySlug,
  });
}

/**
 * Cards of items in one language. `values` replaces the live spec values of items (a preview
 * of the shared fields' working copy); `brands` are brand rows the caller has read already,
 * those of the items among them (their logos are loaded here, with the images).
 */
async function cards(
  ctx: DeliveryContext,
  rows: readonly CardRow[],
  options: {
    allSpecs?: boolean;
    values?: Map<string, Record<string, SpecValue>>;
    brands?: readonly BrandRow[];
  } = {},
): Promise<CatalogItemSummary[]> {
  const known =
    options.brands ??
    (await brandRows(
      ctx,
      rows.map((row) => row.brandId),
    ));
  await ctx.media.load([...rows.map((row) => row.gallery[0]), ...known.map((row) => row.logo)]);
  if (rows.length === 0) return [];
  const locale = rows[0]!.locale;
  const brands = new Map(known.map((row) => [row.id, brandOf(ctx, row, locale)]));
  const dictionary = await specDictionary(ctx);
  const live = await liveSpecs(
    ctx,
    rows.filter((row) => !options.values?.has(row.id)).map((row) => row.id),
  );
  return rows.map((row) => ({
    id: row.id,
    locale: row.locale,
    slug: row.slug,
    path: itemPath(ctx, row),
    name: row.name,
    model: row.model,
    summary: row.seo.summary ?? '',
    image: ctx.media.get(row.gallery[0]),
    category: categoryRef(ctx, row),
    brand: (row.brandId && brands.get(row.brandId)) || null,
    specs: specValues(
      ctx,
      dictionary,
      row,
      options.values?.get(row.id) ?? live.get(row.id) ?? {},
      locale,
      !options.allSpecs,
    ),
    publishedAt: iso(row.publishedAt),
    modifiedAt: iso(row.modifiedAt),
  }));
}

/** Published in the language, of an enabled type. */
const liveIn = (locale: string): SQL[] => [
  eq(it.locale, locale),
  eq(it.status, 'published'),
  eq(types.enabled, true),
];

const editorOrder = [asc(i.sortOrder), asc(it.name), asc(it.entityId)];

/**
 * Cards of published items in a language: picked IDs in their order (those that are not live
 * in it are left out), or the first of a category in the editor's order.
 */
export async function publishedItemCards(
  ctx: DeliveryContext,
  locale: string,
  options: { ids?: readonly string[]; categoryId?: string | null; limit: number },
): Promise<CatalogItemSummary[]> {
  if (!ctx.active.has('catalog')) return [];
  const where = liveIn(locale);
  if (options.ids) {
    if (options.ids.length === 0) return [];
    where.push(inArray(it.entityId, [...options.ids]));
  }
  if (options.categoryId) where.push(eq(i.categoryId, options.categoryId));
  const rows = await cardQuery(ctx)
    .where(and(...where))
    .orderBy(...editorOrder)
    .limit(options.limit);
  const ordered = options.ids
    ? options.ids.flatMap((id) => rows.find((row) => row.id === id) ?? [])
    : rows;
  return cards(ctx, ordered);
}

// ---------------------------------------------------------------------------------------------
// The list and its filters

/** Most keys of one filter parameter. */
const MAX_FILTER_VALUES = 50;
const NUMBER = /^-?\d{1,15}(\.\d{1,10})?$/;

/** The values of a parameter given once or several times, each a comma-separated list. */
function listParam(params: URLSearchParams, name: string): string[] {
  const values = params
    .getAll(name)
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value !== '');
  if (values.length > MAX_FILTER_VALUES || values.some((value) => !isCatalogKey(value))) {
    throw invalid(name, `${name} takes at most ${MAX_FILTER_VALUES} keys, separated by commas`);
  }
  return [...new Set(values)];
}

function numberParam(params: URLSearchParams, name: string): number | null {
  const value = (params.get(name) ?? '').trim();
  if (value === '') return null;
  if (!NUMBER.test(value)) throw invalid(name, `${name} must be a number`);
  return Number(value);
}

/**
 * The spec filters of a request (chapter 17): `spec.<key>=a,b` for a filterable enum spec (any
 * of the options), `spec.<key>.min` / `.max` for a filterable number spec. A parameter that
 * names anything else is refused with 400; an empty value is as if it was left out, so a form
 * can send every field. Hidden values do not count: the spec must apply to the item.
 */
function specFilters(params: URLSearchParams, dictionary: readonly Spec[]): SQL[] {
  const conditions: SQL[] = [];
  const names = [...new Set([...params.keys()].filter((name) => name.startsWith('spec.')))];
  const ranges = new Map<Spec, { min: number | null; max: number | null }>();
  for (const name of names) {
    const rest = name.slice('spec.'.length);
    const bound = rest.endsWith('.min') ? 'min' : rest.endsWith('.max') ? 'max' : null;
    const key = bound ? rest.slice(0, -4) : rest;
    const spec = dictionary.find((entry) => entry.key === key);
    const wanted = bound ? 'number' : 'enum';
    if (!spec || !spec.filterable || spec.type !== wanted) {
      throw invalid(
        name,
        'spec.<key> takes option keys of a filterable enum spec, spec.<key>.min and ' +
          'spec.<key>.max the bounds of a filterable number spec',
      );
    }
    if (bound) {
      const range = ranges.get(spec) ?? { min: null, max: null };
      range[bound] = numberParam(params, name);
      ranges.set(spec, range);
      continue;
    }
    const keys = listParam(params, name);
    if (keys.length === 0) continue;
    conditions.push(
      sql`exists (select 1 from ${v} where ${v.itemId} = ${i.id} and ${v.specId} = ${spec.id} and ${v.optionId} is not null and ${inArray(v.textValue, keys)}) and ${appliesSql(spec)}`,
    );
  }
  for (const [spec, { min, max: upper }] of ranges) {
    if (min === null && upper === null) continue;
    const bounds = sql.join(
      [
        ...(min === null ? [] : [sql`${v.numValue} >= ${min}`]),
        ...(upper === null ? [] : [sql`${v.numValue} <= ${upper}`]),
      ],
      sql` and `,
    );
    conditions.push(
      sql`exists (select 1 from ${v} where ${v.itemId} = ${i.id} and ${v.specId} = ${spec.id} and ${bounds}) and ${appliesSql(spec)}`,
    );
  }
  return conditions.map((condition) => sql`(${condition})`);
}

const SORTS = ['order', 'newest', 'name'] as const;
type Sort = (typeof SORTS)[number];

function sortParam(params: URLSearchParams): Sort | null {
  const value = params.get('sort');
  if (value === null || value === '') return null;
  if (!(SORTS as readonly string[]).includes(value)) {
    throw invalid('sort', `sort must be one of ${SORTS.join(', ')}`);
  }
  return value as Sort;
}

const ORDERS: Record<Sort, SQL[]> = {
  order: editorOrder,
  newest: [sql`${it.publishedAt} desc nulls last`, desc(it.entityId)],
  name: [asc(it.name), asc(it.entityId)],
};

/** Similarity from which a model matches with typing errors (pg_trgm's default threshold). */
const MODEL_SIMILARITY = 0.3;

/**
 * `q` of the list (chapter 24, "全文检索"): the name's search vector matches every word, or the
 * model matches — compared without case, spaces and punctuation (`bluepax_model_key`), it
 * contains the query, or is similar enough to it (pg_trgm). `rank` puts a model that contains
 * the query first, then by similarity and by the rank of the name.
 *
 * The model and the name are in different tables, so one `or` over the join would read every
 * item. Each condition picks its items through its own index instead (`union`), and the list
 * takes those (docs/adr/0041).
 */
async function queryMatch(
  ctx: DeliveryContext,
  locale: string,
  q: string,
): Promise<{ where: SQL; rank: SQL }> {
  const words = await searchQuery(ctx.db, locale, queryTerms(q));
  const key = sql`bluepax_model_key(${q})`;
  const pattern = sql`'%' || replace(replace(replace(${key}, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`;
  const contains = sql`(${key} <> '' and ${i.modelKey} like ${pattern})`;
  const similar = sql`(${i.modelKey} % ${key} and similarity(${i.modelKey}, ${key}) >= ${MODEL_SIMILARITY})`;
  const found = [
    sql`select ${i.id} from ${i} where ${contains}`,
    sql`select ${i.id} from ${i} where ${similar}`,
  ];
  if (words.query) {
    found.push(
      sql`select ${it.entityId} from ${it} where ${it.locale} = ${locale} and ${it.searchVector} @@ ${words.query}::tsquery`,
    );
  }
  const nameRank = words.query
    ? sql`ts_rank(${it.searchVector}, ${words.query}::tsquery, 1)`
    : sql`0`;
  return {
    where: sql`${it.entityId} in (${sql.join(found, sql` union `)})`,
    rank: sql`(case when ${contains} then 2 else 0 end + similarity(${i.modelKey}, ${key}) + ${nameRank})`,
  };
}

/**
 * What a scope of live items can be filtered by (see `catalogFiltersSchema`): the rows of its
 * brands, whose logos the caller loads, and the specs.
 */
async function filtersOf(
  ctx: DeliveryContext,
  locale: string,
  scope: SQL[],
  dictionary: readonly Spec[],
): Promise<{ brands: BrandRow[]; specs: CatalogFilters['specs'] }> {
  const brandIds = (await brandsOn(ctx))
    ? await ctx.db
        .selectDistinct({ id: i.brandId })
        .from(it)
        .innerJoin(i, eq(i.id, it.entityId))
        .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, it.locale)))
        .where(and(...scope, isNotNull(i.brandId)))
    : [];
  const brands = await brandRows(
    ctx,
    brandIds.map((row) => row.id),
  );
  return { brands, specs: await specFiltersOf(ctx, locale, scope, dictionary) };
}

/** The filterable specs that the live items of a scope have a value for, with what they hold. */
async function specFiltersOf(
  ctx: DeliveryContext,
  locale: string,
  scope: SQL[],
  dictionary: readonly Spec[],
): Promise<CatalogFilters['specs']> {
  const candidates = dictionary.filter(
    (spec) => spec.filterable && (spec.type === 'enum' || spec.type === 'number'),
  );
  const s = schema.specScopes;
  const used =
    candidates.length === 0
      ? []
      : await ctx.db
          .select({
            specId: v.specId,
            optionId: v.optionId,
            min: sql<string | null>`min(${v.numValue})`,
            max: sql<string | null>`max(${v.numValue})`,
          })
          .from(v)
          .innerJoin(i, eq(i.id, v.itemId))
          .innerJoin(it, eq(it.entityId, i.id))
          .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, it.locale)))
          .where(
            and(
              ...scope,
              inArray(
                v.specId,
                candidates.map((spec) => spec.id),
              ),
              // Values of specs that do not apply to the item (any more) are hidden.
              sql`exists (select 1 from ${s} where ${s.specId} = ${v.specId} and (${s.catalogTypeId} = ${i.catalogTypeId} or ${s.categoryId} = ${i.categoryId}))`,
            ),
          )
          .groupBy(v.specId, v.optionId);
  const specs: CatalogFilters['specs'] = [];
  for (const spec of candidates) {
    const rows = used.filter((row) => row.specId === spec.id);
    const base = { key: spec.key, name: named(ctx, spec.name, locale), unit: spec.unit };
    if (spec.type === 'enum') {
      const options = spec.options
        .filter((option) => rows.some((row) => row.optionId === option.id))
        .map((option) => ({ key: option.key, label: named(ctx, option.label, locale) }));
      if (options.length > 0) specs.push({ ...base, type: 'enum', options, min: null, max: null });
    } else {
      const row = rows.find((entry) => entry.optionId === null && entry.min !== null);
      if (row) {
        specs.push({
          ...base,
          type: 'number',
          options: [],
          min: Number(row.min),
          max: Number(row.max),
        });
      }
    }
  }
  return specs;
}

/** `GET /catalog/{type}/items`: published items of a type in a language, with the filters. */
export async function listCatalogItems(
  ctx: DeliveryContext,
  typeKey: string,
  params: URLSearchParams,
): Promise<{ body: CatalogItemList; lastModified: Date | null }> {
  const locale = requestLocale(ctx, params.get('locale'));
  const { page, pageSize, offset } = pagination(params);
  const sort = sortParam(params);
  const type = await enabledType(ctx, typeKey);
  const dictionary = await specDictionary(ctx);
  const filters = specFilters(params, dictionary);
  const brandKeys = listParam(params, 'brand');
  if (brandKeys.length > 0 && !(await brandsOn(ctx))) {
    throw invalid('brand', 'The brand dictionary is switched off');
  }

  const categorySlug = slugParam(params.get('category'));
  let category: { id: string; slug: string; name: string } | undefined;
  if (categorySlug) {
    [category] = await ctx.db
      .select({ id: c.id, slug: ct.slug, name: ct.name })
      .from(c)
      .innerJoin(ct, eq(ct.entityId, c.id))
      .where(and(eq(c.catalogTypeId, type.id), eq(ct.locale, locale), eq(ct.slug, categorySlug)));
  }
  const hasPage = category !== undefined || (await typeHasPage(ctx, type.id, locale));
  const base = {
    page,
    pageSize,
    type: typeRef(ctx, type, locale, hasPage),
  };
  // A category that does not exist in the language has no items and nothing to filter by.
  if (categorySlug && !category) {
    return {
      body: { ...base, items: [], total: 0, category: null, filters: { brands: [], specs: [] } },
      lastModified: null,
    };
  }

  const scope: SQL[] = [
    eq(it.locale, locale),
    eq(it.status, 'published'),
    eq(i.catalogTypeId, type.id),
    ...(category ? [eq(i.categoryId, category.id)] : []),
  ];
  const where = [...scope, ...filters];
  if (brandKeys.length > 0) {
    const b = schema.brands;
    where.push(
      inArray(i.brandId, ctx.db.select({ id: b.id }).from(b).where(inArray(b.key, brandKeys))),
    );
  }
  const q = (params.get('q') ?? '').trim();
  const match = q === '' ? null : await queryMatch(ctx, locale, q);
  if (match) where.push(match.where);

  const [total] = await ctx.db
    .select({ n: count(), latest: max(it.updatedAt), shared: max(i.updatedAt) })
    .from(it)
    .innerJoin(i, eq(i.id, it.entityId))
    .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, it.locale)))
    .where(and(...where));
  const order = sort ? ORDERS[sort] : match ? [desc(match.rank), ...editorOrder] : editorOrder;
  const rows = await cardQuery(ctx)
    .where(and(...where))
    .orderBy(...order)
    .limit(pageSize)
    .offset(offset);
  // The brands of the page's items are among those of the scope: read once, for both.
  const available = await filtersOf(ctx, locale, scope, dictionary);
  const items = await cards(ctx, rows, { brands: available.brands });
  const body: CatalogItemList = {
    ...base,
    items,
    total: total?.n ?? 0,
    category: category
      ? { ...category, path: categoryPath(ctx, type.key, locale, category.slug) }
      : null,
    filters: {
      brands: available.brands.map((row) => brandOf(ctx, row, locale)),
      specs: available.specs,
    },
  };
  return { body, lastModified: latest(total?.latest, total?.shared, type.updatedAt) };
}

// ---------------------------------------------------------------------------------------------
// The catalog in pages, posts and rich text (docs/adr/0040)

/** The enabled catalog type with a key, or null; never while the module is off. */
async function shownType(ctx: DeliveryContext, key: string | null): Promise<TypeRow | null> {
  if (!key || !ctx.active.has('catalog') || !isCatalogKey(key)) return null;
  const [row] = await ctx.db
    .select()
    .from(types)
    .where(and(eq(types.key, key), eq(types.enabled, true)));
  return row ?? null;
}

/**
 * What a category entry block (block 7) shows: the catalog type and its categories in the
 * language, in their order, each with the number of its published items. Nothing while the
 * block names no type, the type is off or the module is.
 */
export async function categoryEntry(
  ctx: DeliveryContext,
  locale: string,
  typeKey: string | null,
): Promise<{ catalogType: CatalogTypeRef | null; categories: CatalogCategoryCard[] }> {
  const type = await shownType(ctx, typeKey);
  if (!type) return { catalogType: null, categories: [] };
  const rows = await ctx.db
    .select({
      id: c.id,
      cover: c.cover,
      slug: ct.slug,
      name: ct.name,
      description: ct.description,
    })
    .from(c)
    .innerJoin(ct, eq(ct.entityId, c.id))
    .where(and(eq(c.catalogTypeId, type.id), eq(ct.locale, locale)))
    .orderBy(asc(c.sortOrder), asc(c.createdAt), asc(c.id));
  const ids = rows.map((row) => row.id);
  const counts =
    ids.length === 0
      ? []
      : await ctx.db
          .select({ id: i.categoryId, n: count() })
          .from(it)
          .innerJoin(i, eq(i.id, it.entityId))
          .where(and(eq(it.locale, locale), eq(it.status, 'published'), inArray(i.categoryId, ids)))
          .groupBy(i.categoryId);
  await ctx.media.load(rows.map((row) => row.cover));
  return {
    catalogType: typeRef(ctx, type, locale, rows.length > 0),
    categories: rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      cover: ctx.media.get(row.cover),
      itemCount: counts.find((entry) => entry.id === row.id)?.n ?? 0,
      path: categoryPath(ctx, type.key, locale, row.slug),
    })),
  };
}

/**
 * What the selector bar of a Hero block offers: the type, its categories in the language and
 * the filterable enum specs that published items of the type have a value for — the same
 * options `GET /catalog/{type}/items` gives as filters. Null while the type is off, the module
 * is, or the type has no page in the language to send the choice to.
 */
export async function selectorBar(
  ctx: DeliveryContext,
  locale: string,
  typeKey: string,
): Promise<CatalogSelector | null> {
  const type = await shownType(ctx, typeKey);
  if (!type) return null;
  const categories = await ctx.db
    .select({ id: c.id, slug: ct.slug, name: ct.name })
    .from(c)
    .innerJoin(ct, eq(ct.entityId, c.id))
    .where(and(eq(c.catalogTypeId, type.id), eq(ct.locale, locale)))
    .orderBy(asc(c.sortOrder), asc(c.createdAt), asc(c.id));
  if (categories.length === 0) return null;
  const specs = await specFiltersOf(
    ctx,
    locale,
    [eq(it.locale, locale), eq(it.status, 'published'), eq(i.catalogTypeId, type.id)],
    await specDictionary(ctx),
  );
  return {
    type: typeRef(ctx, type, locale, true),
    categories: categories.map((row) => ({
      ...row,
      path: categoryPath(ctx, type.key, locale, row.slug),
    })),
    specs: specs
      .filter((spec) => spec.type === 'enum')
      .map((spec) => ({ key: spec.key, name: spec.name, options: spec.options })),
  };
}

/**
 * Cards of the catalog items that rich text documents show as cards, by ID: only those
 * published in the language, so the HTML and the frontend leave the others out. No query when
 * the documents hold no card.
 */
export async function catalogCards(
  ctx: DeliveryContext,
  locale: string,
  docs: readonly unknown[],
): Promise<Record<string, CatalogItemSummary>> {
  const ids = [
    ...new Set(
      docs.flatMap((doc) =>
        doc && typeof doc === 'object' && Array.isArray((doc as { content?: unknown }).content)
          ? richTextCatalogItems(doc as RichTextDoc)
          : [],
      ),
    ),
  ];
  const found = await publishedItemCards(ctx, locale, { ids, limit: ids.length });
  return Object.fromEntries(found.map((item) => [item.id, item]));
}

/** Cards of the catalog items a post relates to, in the editor's order. */
export async function relatedItemsOfPost(
  ctx: DeliveryContext,
  locale: string,
  postId: string,
  ids?: readonly string[],
): Promise<CatalogItemSummary[]> {
  if (!ctx.active.has('catalog')) return [];
  const p = schema.postCatalogItems;
  const wanted =
    ids ??
    (
      await ctx.db
        .select({ id: p.itemId })
        .from(p)
        .where(eq(p.postId, postId))
        .orderBy(asc(p.sortOrder))
    ).map((row) => row.id);
  return publishedItemCards(ctx, locale, { ids: wanted, limit: wanted.length });
}

// ---------------------------------------------------------------------------------------------
// One item

const itemColumns = {
  ...cardColumns,
  description: it.description,
  descriptionText: it.descriptionText,
  applications: it.applications,
  downloads: i.downloads,
  typeName: types.name,
  itemBusinessType: i.defaultBusinessType,
  typeBusinessType: types.defaultBusinessType,
};

interface ItemRow extends CardRow {
  description: RichTextJson;
  descriptionText: string;
  applications: string[];
  downloads: ItemDownload[];
  typeName: Localized;
  itemBusinessType: string | null;
  typeBusinessType: string | null;
}

function itemQuery(ctx: DeliveryContext) {
  return ctx.db
    .select(itemColumns)
    .from(it)
    .innerJoin(i, eq(i.id, it.entityId))
    .innerJoin(ct, and(eq(ct.entityId, i.categoryId), eq(ct.locale, it.locale)))
    .innerJoin(types, eq(types.id, i.catalogTypeId));
}

/** Longest description of the meta tags that is cut from the item's description. */
const DESCRIPTION_LENGTH = 160;

/**
 * The full item of a language version (published, or any status for previews). A preview of a
 * working copy passes its content in `row` and the shared fields' working copy in `shared`.
 */
/** The business type an inquiry about the item starts with, if the form offers it. */
function defaultBusinessType(ctx: DeliveryContext, row: ItemRow): string | null {
  if (!ctx.active.has('inquiries')) return null;
  const { inquiries } = ctx.config;
  return (
    preselectedBusinessType(inquiries, row.itemBusinessType) ??
    preselectedBusinessType(inquiries, row.typeBusinessType)
  );
}

async function itemBody(
  ctx: DeliveryContext,
  row: ItemRow,
  options: { preview?: boolean; shared?: ItemShared } = {},
): Promise<CatalogItem> {
  const locale = row.locale;
  const rel = schema.catalogItemRelations;
  const relatedIds =
    options.shared?.relatedIds ??
    (
      await ctx.db
        .select({ id: rel.relatedId })
        .from(rel)
        .where(eq(rel.itemId, row.id))
        .orderBy(asc(rel.sortOrder))
    ).map((entry) => entry.id);
  const [summary] = await cards(ctx, [row], {
    allSpecs: true,
    ...(options.shared && { values: new Map([[row.id, options.shared.specs]]) }),
  });
  const related = await publishedItemCards(ctx, locale, {
    ids: relatedIds,
    limit: relatedIds.length,
  });
  const bodyMedia = richTextMedia(row.description as never);
  const catalogItems = await catalogCards(ctx, locale, [row.description]);
  await ctx.media.load([
    ...bodyMedia,
    ...row.gallery,
    ...row.downloads.map((download) => download.mediaId),
    row.seo.ogImage,
  ]);
  const gallery = row.gallery.flatMap((id) => ctx.media.get(id) ?? []);
  const alternates = (await addressesOf(ctx.db, ctx.routing, 'catalogItem', [row.id])).get(row.id)!;
  // A preview shows the address the previewed version would have.
  if (options.preview) alternates[locale] = summary!.path;
  const type = typeRef(
    ctx,
    { id: row.catalogTypeId, key: row.typeKey, name: row.typeName },
    locale,
    true,
  );
  const { baseUrl } = ctx.config.frontend;
  const text = row.descriptionText.replace(/\s+/g, ' ').trim();
  const description =
    row.seo.summary ||
    (text.length > DESCRIPTION_LENGTH ? `${text.slice(0, DESCRIPTION_LENGTH - 1)}…` : text);
  const seo = await buildSeo(ctx, new PublisherCache(ctx), {
    type: 'catalogItem',
    locale,
    path: summary!.path,
    alternates,
    title: row.name,
    description,
    seo: row.seo,
    image: firstImage([ctx.media.get(row.seo.ogImage), ...gallery]),
    noindex: options.preview,
    // The page of a product: the product itself (no offer, chapter 17) and where it sits.
    jsonLd: ({ canonical, image }) => ({
      '@type': 'ItemPage',
      name: row.name,
      breadcrumb: {
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            name: ctx.config.site.name,
            item: absoluteUrl(baseUrl, routePath(ctx.routing.templates.home, { locale })),
          },
          { name: type.name, item: absoluteUrl(baseUrl, type.path!) },
          { name: summary!.category.name, item: absoluteUrl(baseUrl, summary!.category.path) },
          { name: row.name, item: canonical },
        ].map((entry, index) => ({ '@type': 'ListItem', position: index + 1, ...entry })),
      },
      mainEntity: compact({
        '@type': 'Product',
        name: row.name,
        description: row.seo.metaDescription || description || undefined,
        image:
          gallery.length > 0 ? gallery.map((media) => media.url) : image ? [image.url] : undefined,
        sku: row.model || undefined,
        mpn: row.model || undefined,
        brand: summary!.brand ? { '@type': 'Brand', name: summary!.brand.name } : undefined,
        category: summary!.category.name,
        url: canonical,
        additionalProperty:
          summary!.specs.length > 0
            ? summary!.specs.map((spec) =>
                compact({
                  '@type': 'PropertyValue',
                  name: spec.name,
                  value:
                    spec.number ??
                    spec.text ??
                    spec.options.map((option) => option.label).join(', '),
                  unitText: spec.unit || undefined,
                }),
              )
            : undefined,
      }),
    }),
  });
  return {
    ...summary!,
    type,
    description: row.description as unknown as Record<string, unknown>,
    descriptionHtml: richTextHtml(
      row.description,
      (id) => ctx.media.get(id),
      locale,
      (id) => catalogItems[id] ?? null,
    ),
    applications: row.applications,
    defaultBusinessType: defaultBusinessType(ctx, row),
    gallery,
    downloads: row.downloads.flatMap((download) => {
      const file: Media | null = ctx.media.get(download.mediaId);
      return file ? [{ title: named(ctx, download.title, locale), file }] : [];
    }),
    related,
    media: ctx.media.map(bodyMedia),
    catalogItems,
    seo,
  };
}

/** `GET /catalog/{type}/items/{slug}`. */
export async function getCatalogItem(
  ctx: DeliveryContext,
  typeKey: string,
  slug: string,
  params: URLSearchParams,
): Promise<{ body: CatalogItem; lastModified: Date | null }> {
  const locale = requestLocale(ctx, params.get('locale'));
  if (!isCatalogKey(typeKey)) throw notFound('catalog type');
  const [row] = await itemQuery(ctx).where(
    and(...liveIn(locale), eq(types.key, typeKey), eq(it.slug, slug)),
  );
  if (!row) throw notFound('catalog item');
  return {
    body: await itemBody(ctx, row),
    lastModified: latest(row.updatedAt, row.sharedUpdatedAt),
  };
}

/**
 * Items by ID as they are live in a language, each with all its specs, in the order asked for;
 * those not live in it are left out. What AI writing draws on (docs/adr/0076).
 */
export async function publishedItemsById(
  ctx: DeliveryContext,
  locale: string,
  ids: readonly string[],
): Promise<CatalogItem[]> {
  if (!ctx.active.has('catalog') || ids.length === 0) return [];
  const rows = await itemQuery(ctx).where(and(...liveIn(locale), inArray(it.entityId, [...ids])));
  const found: CatalogItem[] = [];
  for (const id of ids) {
    const row = rows.find((candidate) => candidate.id === id);
    if (row) found.push(await itemBody(ctx, row));
  }
  return found;
}

/**
 * An item language version by ID in any status, for previews: with the working copies of the
 * language and of the shared fields when there are any (docs/adr/0020). Null when the item's
 * category — the one the working copy puts it in — has no version in the language: the item
 * has no address there (docs/adr/0038).
 */
export async function catalogItemForPreview(ctx: DeliveryContext, id: string, locale: string) {
  const [live] = await itemQuery(ctx).where(and(eq(it.entityId, id), eq(it.locale, locale)));
  const [copy, sharedCopy] = await Promise.all([
    findCopy(ctx.db, 'catalog_item', id, locale),
    findCopy(ctx.db, 'catalog_item', id, SHARED),
  ]);
  const content = copy ? readContent(copy.content) : undefined;
  const shared = sharedCopy ? readShared(sharedCopy.content) : undefined;
  let row = live;
  if (shared && shared.categoryId !== live?.categoryId) {
    // The working copy moves the item: read it again below the category it would be in, which
    // may belong to another catalog type.
    [row] = await ctx.db
      .select({ ...itemColumns, catalogTypeId: c.catalogTypeId, categoryId: c.id })
      .from(it)
      .innerJoin(i, eq(i.id, it.entityId))
      .innerJoin(c, eq(c.id, shared.categoryId))
      .innerJoin(ct, and(eq(ct.entityId, c.id), eq(ct.locale, it.locale)))
      .innerJoin(types, eq(types.id, c.catalogTypeId))
      .where(and(eq(it.entityId, id), eq(it.locale, locale)));
  }
  if (!row) return null;
  const shown: ItemRow = {
    ...row,
    ...(content && {
      name: content.name,
      slug: content.slug,
      description: content.description as unknown as RichTextJson,
      descriptionText: richTextPlain(content.description),
      applications: content.applications,
      seo: content.seo,
      updatedAt: copy!.updatedAt,
    }),
    ...(shared && {
      model: shared.model,
      brandId: shared.brandId,
      gallery: shared.gallery,
      downloads: shared.downloads,
      itemBusinessType: shared.defaultBusinessType,
    }),
  };
  return {
    status: row.status,
    workingCopy: copy !== undefined || sharedCopy !== undefined,
    item: await itemBody(ctx, shown, { preview: true, ...(shared && { shared }) }),
  };
}
