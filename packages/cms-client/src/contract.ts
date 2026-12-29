// The Delivery API contract (docs/spec/README.md chapter 17, docs/adr/0012, 0013): Zod schemas of
// every response, published as `@bluepax/cms-client/contract`. The CMS generates its OpenAPI 3.1
// document from them and parses real responses with them in its contract tests, and the client's
// types are inferred from them, so documentation, behaviour and SDK types share one source
// (chapter 28). Pure Zod, no server imports. Importing this module registers the schemas, with
// their `.meta({ id })`, in Zod's global registry.
import { z } from 'zod';
import { LIST_PAGE_TYPES, type ListPageType } from './routes.ts';
import {
  MAX_EVENTS_PER_REQUEST,
  REDIRECTS_PAGE_SIZE,
  SITEMAP_PAGE_SIZE,
  SITEMAP_TYPES,
} from './seo-constants.ts';
import { SEARCH_TYPES } from './search.ts';
import { WEBHOOK_CONTENT_TYPES, WEBHOOK_EVENTS } from './webhook-events.ts';

const isoDate = z.iso.datetime({ offset: true }).describe('ISO 8601, UTC');
const nullableDate = isoDate.nullable();
/** A frontend path from the route templates, e.g. `/en/blog/hello`. */
const path = z.string().describe('Frontend path from the route templates');

export const errorSchema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .meta({ id: 'Error' });

export const mediaVariantSchema = z
  .object({
    name: z.string().describe('`w480`, `w960`, `w1600`, `og`, `favicon`, …'),
    url: z.url(),
    contentType: z.string(),
    width: z.int().nullable(),
    height: z.int().nullable(),
  })
  .meta({ id: 'MediaVariant' });

export const mediaSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['image', 'video', 'document']),
    mimeType: z.string(),
    url: z.url().describe('Absolute URL at the current distribution origin'),
    width: z.int().nullable(),
    height: z.int().nullable(),
    size: z.int(),
    alt: z.record(z.string(), z.string()).describe('Alt text per content language'),
    variants: z.array(mediaVariantSchema),
  })
  .meta({ id: 'Media' });

export const ogImageSchema = z
  .object({
    url: z.url(),
    width: z.int().nullable(),
    height: z.int().nullable(),
    type: z.string(),
    alt: z.string(),
  })
  .meta({ id: 'OgImage' });

export const seoSchema = z
  .object({
    title: z.string(),
    description: z.string(),
    canonical: z.url(),
    robots: z.string().describe('e.g. `index, follow`'),
    og: z.object({
      type: z.enum(['website', 'article', 'profile']),
      title: z.string(),
      description: z.string(),
      url: z.url(),
      siteName: z.string(),
      locale: z.string().describe('e.g. `zh_CN`'),
      image: ogImageSchema.nullable(),
    }),
    hreflang: z.array(z.object({ hreflang: z.string(), href: z.url() })),
    keywords: z.array(z.string()),
    summary: z.string(),
    jsonLd: z.record(z.string(), z.unknown()).describe('schema.org JSON-LD, with `@context`'),
  })
  .meta({ id: 'Seo' });

export const termRefSchema = z
  .object({ id: z.uuid(), slug: z.string(), name: z.string(), path })
  .meta({ id: 'TermRef' });

export const authorRefSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    path: path.nullable().describe('Null when the author has no public author page'),
    avatar: mediaSchema.nullable(),
  })
  .meta({ id: 'AuthorRef' });

export const postSummarySchema = z
  .object({
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    path,
    title: z.string(),
    excerpt: z.string(),
    cover: mediaSchema.nullable(),
    publishedAt: nullableDate,
    modifiedAt: nullableDate,
    categories: z.array(termRefSchema).describe('The first one is the main category'),
    tags: z.array(termRefSchema),
    authors: z.array(authorRefSchema),
  })
  .meta({ id: 'PostSummary' });

export const legalEntitySchema = z
  .object({
    id: z.uuid(),
    legalName: z.string(),
    role: z.string(),
    registrationNumber: z.string().nullable().describe('Null unless public'),
    taxId: z.string().nullable().describe('Null unless public'),
    email: z.string(),
    phone: z.string(),
    locations: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        address: z.object({ street: z.string(), locality: z.string(), region: z.string() }),
        postalCode: z.string(),
        country: z.string(),
        phone: z.string(),
        email: z.string(),
        latitude: z.number().nullable(),
        longitude: z.number().nullable(),
        openingHours: z.string(),
      }),
    ),
  })
  .meta({ id: 'LegalEntity' });

export const relationTypeSchema = z
  .object({
    key: z.string(),
    label: z.string().describe('Empty when the type has no name in the language'),
  })
  .meta({ id: 'RelationType' });

export const regionalOfficeSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    company: z.string(),
    country: z.string().describe('ISO 3166-1 alpha-2, or empty'),
    city: z.string(),
    relationType: relationTypeSchema.nullable(),
    tags: z.array(z.string()),
    coverage: z.string(),
    address: z.string(),
    phone: z.string(),
    email: z.string(),
    logo: mediaSchema.nullable(),
    link: z
      .object({
        type: z.enum(['none', 'external', 'contact']),
        url: z.url().nullable().describe('The address of an `external` link, else null'),
      })
      .describe(
        '`contact`: lead the visitor to the inquiry form with this office (while the inquiries ' +
          "module is off, show the office's contact details instead); `none`: display only",
      ),
  })
  .meta({ id: 'RegionalOffice' });

export const regionSchema = z
  .object({ id: z.uuid(), name: z.string(), offices: z.array(regionalOfficeSchema) })
  .meta({ id: 'Region' });

export const regionListSchema = z
  .object({
    locale: z.string(),
    regions: z
      .array(regionSchema)
      .describe('Regions that have a name and at least one office in the language, in order'),
    relationTypes: z.array(relationTypeSchema),
  })
  .meta({ id: 'RegionList' });

export const networkSchema = z
  .object({
    cloudflare: z.object({
      ranges: z
        .array(z.string())
        .describe("Cloudflare's address ranges (CIDR), the China Network's included"),
      source: z
        .enum(['official', 'builtin'])
        .describe('Read from Cloudflare by the CMS, or the list shipped with its version'),
      updatedAt: nullableDate.describe('When the CMS read them from Cloudflare'),
    }),
  })
  .meta({ id: 'Network' });

export const blockSchema = z
  .object({
    id: z.uuid(),
    type: z.string().describe('Block key; ignore unknown types'),
    data: z.record(z.string(), z.unknown()).describe('Follows the block JSON Schema'),
    html: z
      .record(z.string(), z.string())
      .describe('Safe HTML of the rich text fields of `data`, by field name'),
    posts: z
      .array(postSummarySchema)
      .optional()
      .describe('Posts a featured-posts or latest-posts block shows'),
    legalEntities: z
      .array(legalEntitySchema)
      .optional()
      .describe('Legal entities a service-network block shows'),
    regions: z
      .array(regionSchema)
      .optional()
      .describe('Regions with their offices a service-network block shows'),
    get catalogType() {
      return catalogTypeRefSchema
        .nullable()
        .optional()
        .describe(
          'The catalog type of a category-entry block; null when it names none or the type is off',
        );
    },
    get categories() {
      return z
        .array(catalogCategoryCardSchema)
        .optional()
        .describe('Categories of the type a category-entry block shows, in their order');
    },
    get items() {
      return z
        .array(catalogItemSummarySchema)
        .optional()
        .describe(
          'Cards of the published catalog items a catalog-list block shows: the picked ones in their order, or the first of the category',
        );
    },
    get selector() {
      return catalogSelectorSchema
        .nullable()
        .optional()
        .describe(
          'What the selector bar of a hero block offers; null when the bar is off, the type is off or the catalog module is',
        );
    },
  })
  .meta({ id: 'Block' });

const mediaMap = z
  .record(z.string(), mediaSchema)
  .describe('Media used by block data and rich text, by ID');

/** Lazy: the catalog schemas are defined further down. */
const catalogItemMap = () =>
  z
    .record(z.string(), catalogItemSummarySchema)
    .describe(
      'Cards of the catalog items that rich text shows as cards (`catalogItem` nodes), by ID; only items published in the language',
    );

export const pageSchema = z
  .object({
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    path,
    isHome: z.boolean(),
    title: z.string(),
    publishedAt: nullableDate,
    updatedAt: isoDate,
    blocks: z.array(blockSchema),
    media: mediaMap,
    get catalogItems() {
      return catalogItemMap();
    },
    seo: seoSchema,
  })
  .meta({ id: 'Page' });

export const postSchema = postSummarySchema
  .extend({
    body: z.record(z.string(), z.unknown()).describe('Rich text JSON (see /schema/blocks)'),
    bodyHtml: z.string(),
    keyTakeaways: z.array(z.string()),
    media: mediaMap,
    get relatedItems() {
      return z
        .array(catalogItemSummarySchema)
        .describe(
          'Catalog items the post relates to that are published in the language, in the editor’s order; empty while the catalog module is off',
        );
    },
    get catalogItems() {
      return catalogItemMap();
    },
    seo: seoSchema,
  })
  .meta({ id: 'Post' });

export const termSchema = z
  .object({
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    path,
    seo: seoSchema,
  })
  .meta({ id: 'Term' });

export const listPageSchema = z
  .object({
    type: z.enum(LIST_PAGE_TYPES),
    locale: z.string(),
    title: z.string(),
    description: z.string().describe('Empty when none is entered; `seo` has the fallback'),
    path,
    seo: seoSchema,
  })
  .meta({ id: 'ListPage' });

export const authorSchema = z
  .object({
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    name: z.string(),
    jobTitle: z.string(),
    bio: z.string(),
    avatar: mediaSchema.nullable(),
    sameAs: z.array(z.url()),
    path,
    seo: seoSchema,
  })
  .meta({ id: 'Author' });

function listOf<T extends z.ZodType>(item: T, id: string) {
  return z
    .object({ items: z.array(item), page: z.int(), pageSize: z.int(), total: z.int() })
    .meta({ id });
}

export const postListSchema = listOf(postSummarySchema, 'PostList');
export const termListSchema = listOf(termSchema, 'TermList');
export const authorListSchema = listOf(authorSchema, 'AuthorList');

// ---------------------------------------------------------------------------------------------
// Catalog (chapter 17, "目录接口"; docs/adr/0039). Names of catalog types, specs, options and
// brands are in the requested language, else in the primary one.

export const catalogTypeRefSchema = z
  .object({
    id: z.uuid(),
    key: z.string().describe('The `{type}` of `/catalog/{type}/…` and of the route templates'),
    name: z.string(),
    path: path
      .nullable()
      .describe('The type page; null while the type has no category in the language'),
  })
  .meta({ id: 'CatalogTypeRef' });

export const catalogCategoryRefSchema = z
  .object({ id: z.uuid(), slug: z.string(), name: z.string(), path })
  .meta({ id: 'CatalogCategoryRef' });

/** A category as blocks show it. */
export const catalogCategoryCardSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    cover: mediaSchema.nullable(),
    itemCount: z.int().describe('Published items of the category in the language'),
    path,
  })
  .meta({ id: 'CatalogCategoryCard' });

export const catalogBrandSchema = z
  .object({ id: z.uuid(), key: z.string(), name: z.string(), logo: mediaSchema.nullable() })
  .meta({ id: 'CatalogBrand' });

const catalogSpecOption = z.object({ key: z.string(), label: z.string() });

export const catalogSpecValueSchema = z
  .object({
    key: z.string(),
    name: z.string(),
    unit: z.string().describe('E.g. `mm`; empty without one'),
    type: z.enum(['number', 'text', 'enum']),
    onCard: z.boolean().describe('Whether item cards show this spec'),
    number: z.number().nullable().describe('The value of a number spec, else null'),
    text: z
      .string()
      .nullable()
      .describe('The text of a text spec in the requested language, else null'),
    options: z
      .array(catalogSpecOption)
      .describe('The chosen options of an enum spec, in dictionary order; else empty'),
  })
  .meta({ id: 'CatalogSpecValue' });

export const catalogItemSummarySchema = z
  .object({
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    path,
    name: z.string(),
    model: z.string().describe('Item or model number; empty without one'),
    summary: z.string().describe('The one-sentence answer of the item (`seo.summary`)'),
    image: mediaSchema.nullable().describe('The first image of the gallery'),
    category: catalogCategoryRefSchema,
    brand: catalogBrandSchema
      .nullable()
      .describe('Null without a brand, and while the brand dictionary is switched off'),
    specs: z
      .array(catalogSpecValueSchema)
      .describe(
        'Values of the specs that apply to the item: on a card (lists, related items) those marked for cards, on the item itself all of them',
      ),
    publishedAt: nullableDate,
    modifiedAt: nullableDate,
  })
  .meta({ id: 'CatalogItemSummary' });

export const catalogItemSchema = catalogItemSummarySchema
  .extend({
    type: catalogTypeRefSchema,
    description: z.record(z.string(), z.unknown()).describe('Rich text JSON (see /schema/blocks)'),
    descriptionHtml: z.string(),
    applications: z.array(z.string()).describe('Where the item is used, one short text each'),
    defaultBusinessType: z
      .string()
      .nullable()
      .describe(
        'Business type to preselect in an inquiry about the item, one that `inquiryForm` of `GET /site` offers; null when it offers none of the item or its type',
      ),
    gallery: z.array(mediaSchema),
    downloads: z.array(
      z.object({
        title: z.string().describe('In the requested language, else in the primary one'),
        file: mediaSchema,
      }),
    ),
    related: z
      .array(catalogItemSummarySchema)
      .describe('Related items that are published in the language, in the editor’s order'),
    media: mediaMap,
    catalogItems: catalogItemMap(),
    seo: seoSchema.describe('JSON-LD: a Product with its breadcrumb; no price'),
  })
  .meta({ id: 'CatalogItem' });

/**
 * The selector bar of a hero block: the frontend shows a select for the category and one for
 * each spec, and sends the choice to the list of the type — `category` and `spec.<key>` of
 * `GET /catalog/{type}/items`.
 */
export const catalogSelectorSchema = z
  .object({
    type: catalogTypeRefSchema,
    categories: z
      .array(catalogCategoryRefSchema)
      .describe('Categories of the type in the language, in their order'),
    specs: z
      .array(
        z.object({
          key: z.string().describe('The `<key>` of the `spec.<key>` filter'),
          name: z.string(),
          options: z
            .array(catalogSpecOption)
            .describe('Options that published items of the type have, in dictionary order'),
        }),
      )
      .describe('The filterable enum specs that published items of the type have a value for'),
  })
  .meta({ id: 'CatalogSelector' });

export const catalogCategorySchema = z
  .object({
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    cover: mediaSchema.nullable(),
    showFilters: z.boolean().describe('Whether the frontend shows the filters on this category'),
    itemCount: z.int().describe('Published items of the category in the language'),
    path,
    seo: seoSchema,
  })
  .meta({ id: 'CatalogCategory' });

export const catalogCategoryListSchema = z
  .object({
    locale: z.string(),
    type: catalogTypeRefSchema
      .extend({
        seo: seoSchema.nullable().describe('For the type page; null while there is none'),
      })
      .meta({ id: 'CatalogType' }),
    categories: z.array(catalogCategorySchema).describe('In the editor’s order; not paged'),
  })
  .meta({ id: 'CatalogCategoryList' });

export const catalogFiltersSchema = z
  .object({
    brands: z.array(catalogBrandSchema).describe('Brands of the published items, for `brand`'),
    specs: z.array(
      z.object({
        key: z.string().describe('For `spec.<key>`, or `spec.<key>.min` / `.max`'),
        name: z.string(),
        unit: z.string(),
        type: z.enum(['number', 'enum']),
        options: z.array(catalogSpecOption).describe('Enum specs: the options in use'),
        min: z.number().nullable().describe('Number specs: the smallest value in use'),
        max: z.number().nullable().describe('Number specs: the largest value in use'),
      }),
    ),
  })
  .describe(
    'What the list can be filtered by: of the catalog type, or of the category when `category` is given. Without counts, and the same whatever other filters are set',
  )
  .meta({ id: 'CatalogFilters' });

export const catalogItemListSchema = z
  .object({
    items: z.array(catalogItemSummarySchema),
    page: z.int(),
    pageSize: z.int(),
    total: z.int(),
    type: catalogTypeRefSchema,
    category: catalogCategoryRefSchema
      .nullable()
      .describe('The category of the `category` filter, else null'),
    filters: catalogFiltersSchema,
  })
  .meta({ id: 'CatalogItemList' });

// Site search (chapter 17, "站内搜索"; docs/adr/0024).

export const searchHighlightSchema = z
  .object({ start: z.int(), end: z.int() })
  .describe(
    'A matched word in `snippet`: UTF-16 offsets (JavaScript string indexes), end exclusive',
  )
  .meta({ id: 'SearchHighlight' });

export const searchResultSchema = z
  .object({
    type: z.enum(SEARCH_TYPES),
    id: z.uuid(),
    locale: z.string(),
    slug: z.string(),
    path,
    title: z.string().describe('Title, or the name of a category, tag, author or catalog item'),
    excerpt: z
      .string()
      .describe(
        'Post: excerpt (else SEO description); page: SEO description or summary; category, tag, catalog category: description; author: bio or job title; catalog item: one-sentence summary (else SEO description)',
      ),
    snippet: z
      .string()
      .describe('About 160 characters around the first match in the text, `…` where cut'),
    highlights: z.array(searchHighlightSchema).describe('Empty when the match is not in `snippet`'),
    publishedAt: nullableDate.describe(
      'Pages, posts and catalog items; null for categories, tags and authors',
    ),
    cover: mediaSchema
      .nullable()
      .describe('The cover of a post or the first image of a catalog item; null for other types'),
    model: z
      .string()
      .nullable()
      .describe('The model of a catalog item (may be empty); null for other types'),
  })
  .meta({ id: 'SearchResult' });

export const searchResultsSchema = listOf(searchResultSchema, 'SearchResults');

export interface NavItem {
  id: string;
  label: string;
  href: string | null;
  newTab: boolean;
  target: {
    type:
      | 'page'
      | 'post'
      | 'postCategory'
      | 'catalogType'
      | 'catalogCategory'
      | 'catalogItem'
      | ListPageType;
    /** Null for the list pages, which are no content of their own. */
    id: string | null;
  } | null;
  children: NavItem[];
}

export const navItemSchema: z.ZodType<NavItem> = z
  .object({
    id: z.uuid(),
    label: z.string(),
    href: z
      .string()
      .nullable()
      .describe('Path, URL, mailto: or tel:; null for a heading or a target without an address'),
    newTab: z.boolean(),
    target: z
      .object({
        type: z.enum([
          'page',
          'post',
          'postCategory',
          'catalogType',
          'catalogCategory',
          'catalogItem',
          ...LIST_PAGE_TYPES,
        ]),
        id: z.uuid().nullable().describe('Null for the list pages'),
      })
      .nullable(),
    get children() {
      return z.array(navItemSchema);
    },
  })
  .meta({ id: 'NavItem' });

export const publisherSchema = z
  .object({
    type: z.enum(['organization', 'person']),
    name: z.string(),
    sameAs: z.array(z.url()),
    image: mediaSchema.nullable().describe('Logo (Organization) or avatar (Person)'),
    url: z.url().nullable().describe('Author page of the main author, or the frontend'),
    authorId: z.uuid().nullable(),
  })
  .meta({ id: 'Publisher' });

const routeTemplates = z.object({
  home: z.string(),
  page: z.string(),
  post: z.string(),
  postList: z.string().describe('The page of all posts; empty when the frontend has none'),
  postCategory: z.string(),
  postCategoryList: z
    .string()
    .describe('The page of all post categories; empty when the frontend has none'),
  tag: z.string(),
  author: z.string(),
  catalogType: z.string().describe('`{type}` is the key of a catalog type'),
  catalogCategory: z.string().describe('`{category}` is the slug of the category'),
  catalogItem: z.string(),
});

export const businessTypeSchema = z
  .object({ key: z.string(), name: z.string() })
  .meta({ id: 'BusinessType' });

export const inquiryFormFieldSchema = z
  .object({
    name: z
      .string()
      .describe('`name`, `email`, … for built-in fields, `fields.<key>` for custom ones'),
    builtIn: z.boolean(),
    type: z
      .string()
      .describe(
        '`text`, `textarea`, `email`, `phone`, `country`, `select`, `multiSelect`, `number`, `date` or `dateRange`; show unknown types as a text input',
      ),
    label: z
      .string()
      .describe(
        'Empty for built-in fields: the frontend names them. In the primary language where the requested one has none',
      ),
    hint: z.string(),
    required: z.boolean(),
    options: z.array(z.object({ key: z.string(), label: z.string() })),
    min: z.number().nullable().describe('Least characters of a text, or the smallest number'),
    max: z.number().nullable().describe('Most characters of a text, or the largest number'),
    integer: z.boolean(),
    businessTypes: z
      .array(z.string())
      .describe('Show the field only for these business types; empty for all'),
  })
  .meta({ id: 'InquiryFormField' });

export const inquiryFormSchema = z
  .object({
    version: z
      .string()
      .describe('Send it with every submission; it changes when the form definition does'),
    schema: z
      .record(z.string(), z.unknown())
      .describe(
        'JSON Schema (2020-12) of the `values` of a submission; the Inquiry API checks with the same one. Formats: `email`, `date`, `date-range`, `country`',
      ),
    fields: z.array(inquiryFormFieldSchema).describe('The fields in order, for rendering'),
    turnstileSiteKey: z
      .string()
      .nullable()
      .describe('Cloudflare Turnstile site key when submissions need a token, otherwise null'),
  })
  .meta({ id: 'InquiryForm' });

export const siteSchema = z
  .object({
    type: z.enum(['corporate', 'blog']),
    name: z.string(),
    locale: z.string().describe('The language of the texts in this response'),
    timezone: z.string(),
    languages: z.object({
      content: z.array(z.object({ code: z.string(), dir: z.enum(['ltr', 'rtl']) })),
      primary: z.string(),
    }),
    publisher: publisherSchema,
    legalEntities: z.array(legalEntitySchema),
    contact: z.object({ email: z.string(), phone: z.string() }),
    social: z.array(z.object({ network: z.string(), url: z.url() })),
    im: z.object({ channel: z.string(), number: z.string(), text: z.string() }).nullable(),
    navigation: z.object({ header: z.array(navItemSchema), footer: z.array(navItemSchema) }),
    footer: z.object({ text: z.string() }),
    branding: z.object({
      logo: mediaSchema.nullable(),
      icon: mediaSchema.nullable().describe('Site icon with favicon, Apple Touch and PWA variants'),
      themeColor: z.string(),
    }),
    modules: z.array(z.string()).describe('Active modules, core and optional'),
    catalogTypes: z
      .array(
        z.object({
          id: z.uuid(),
          key: z.string(),
          name: z.string(),
          paths: z
            .record(z.string(), path)
            .describe('The type page per language that has one (a category in it)'),
        }),
      )
      .describe('Enabled catalog types in their order; empty while the catalog module is off'),
    businessTypes: z
      .array(businessTypeSchema)
      .describe('Business types in their order; empty while the inquiries module is off'),
    inquiryForm: inquiryFormSchema
      .nullable()
      .describe('The inquiry form; null while the inquiries module is off'),
    frontend: z.object({
      baseUrl: z.url(),
      routes: routeTemplates,
      reservedSlugs: z.array(z.string()),
    }),
    mediaOrigin: z
      .object({
        driver: z.string().describe('The current distribution origin: `local` or `r2`'),
        baseUrl: z.url().describe('Where media URLs of the current origin start'),
        localBaseUrl: z.url().describe('Where media URLs on the CMS start'),
        r2BaseUrl: z
          .url()
          .nullable()
          .describe(
            'Where media URLs on R2 start while it is the origin, otherwise null. Files not synced to R2 yet, and SVGs, still come from the CMS: allow both prefixes',
          ),
      })
      .describe('Media URL prefixes, e.g. for the Content-Security-Policy'),
    verification: z
      .array(z.object({ name: z.string(), content: z.string() }))
      .describe('Site verification tags of search engines: `<meta name content>` for the head'),
    tracking: z
      .object({
        gtmContainerId: z
          .string()
          .nullable()
          .describe('Google Tag Manager container ID (`GTM-XXXXXXX`), or null'),
        headCode: z
          .string()
          .describe('Custom code for the end of `<head>`, as the admin entered it; may be empty'),
        bodyCode: z
          .string()
          .describe('Custom code for the start of `<body>`, as the admin entered it; may be empty'),
        events: z
          .array(z.string())
          .describe(
            'Conversion events that are switched on, e.g. `im_click`, `phone_click`, `email_click`, `search`; how an event is named and sent is up to the frontend',
          ),
        cspDomains: z
          .array(z.string())
          .describe(
            'Sources the Content-Security-Policy has to allow, also when there is no code above, e.g. `https://www.googletagmanager.com`, `https://*.example.com`',
          ),
      })
      .nullable()
      .describe(
        'What the frontend outputs as tracking code; null while the tracking module is off. Not for previews',
      ),
  })
  .meta({ id: 'Site' });

export const resolutionSchema = z
  .discriminatedUnion('status', [
    z.object({
      status: z.literal(200),
      type: z.enum([
        'page',
        'post',
        'postList',
        'postCategory',
        'postCategoryList',
        'tag',
        'author',
        'catalogType',
        'catalogCategory',
        'catalogItem',
      ]),
      route: z.enum([
        'home',
        'page',
        'post',
        'postList',
        'postCategory',
        'postCategoryList',
        'tag',
        'author',
        'catalogType',
        'catalogCategory',
        'catalogItem',
      ]),
      id: z.uuid().nullable().describe('Null for the list pages (`postList`, `postCategoryList`)'),
      locale: z.string(),
      slug: z
        .string()
        .describe('The slug in that language; the key of a catalog type; empty for the list pages'),
      catalogType: z
        .string()
        .optional()
        .describe('Catalog content: the key of its type, for `GET /catalog/{type}/…`'),
      category: z
        .string()
        .optional()
        .describe('Catalog categories and items: the slug of the category in that language'),
      path,
      alternates: z.record(z.string(), path).describe('Address per published language'),
    }),
    z.object({
      status: z.literal(301),
      location: z
        .string()
        .describe('A frontend path, or an absolute URL of another site (from the redirect table)'),
    }),
    z
      .object({ status: z.literal(410) })
      .describe('Deleted content (the redirect table): answer 410 Gone'),
    z.object({ status: z.literal(404) }),
  ])
  .meta({ id: 'Resolution' });

export const blockSchemasSchema = z
  .object({
    richText: z.record(z.string(), z.unknown()),
    blocks: z.record(z.string(), z.record(z.string(), z.unknown())),
  })
  .meta({ id: 'BlockSchemas' });

const previewMeta = {
  expiresAt: isoDate,
  status: z.enum(['draft', 'in_review', 'published', 'unpublished']),
  workingCopy: z
    .boolean()
    .describe(
      'Whether the preview shows unpublished changes (a working copy) rather than the version as it is',
    ),
};

export const previewSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('page'), ...previewMeta, page: pageSchema }),
    z.object({ type: z.literal('post'), ...previewMeta, post: postSchema }),
    z.object({ type: z.literal('catalogItem'), ...previewMeta, item: catalogItemSchema }),
  ])
  .meta({ id: 'Preview' });

// ---------------------------------------------------------------------------------------------
// SEO data and events (chapter 17, "SEO 数据与事件"; docs/adr/0023)

const sitemapType = z.enum(SITEMAP_TYPES);

export const sitemapIndexSchema = z
  .object({
    pageSize: z.int().describe(`Entries per segment (${SITEMAP_PAGE_SIZE})`),
    segments: z
      .array(
        z.object({
          type: sitemapType,
          page: z.int().describe('Page of `GET /seo/sitemap/{type}`, from 1'),
          count: z.int(),
          lastModified: nullableDate,
        }),
      )
      .describe('Non-empty segments by type, in index order'),
  })
  .meta({ id: 'SitemapIndex' });

export const sitemapSegmentSchema = z
  .object({
    type: sitemapType,
    page: z.int(),
    pageSize: z.int(),
    total: z.int().describe('Entries of the type in all its segments'),
    entries: z.array(
      z.object({
        loc: z.url().describe('Absolute frontend URL of one language version'),
        lastModified: nullableDate,
        alternates: z
          .array(z.object({ hreflang: z.string(), href: z.url() }))
          .describe('Listed language versions of the same content, with `x-default`'),
      }),
    ),
  })
  .meta({ id: 'SitemapSegment' });

export const robotsSchema = z
  .object({
    index: z.boolean().describe('Whether search engines may index the site'),
    blockedAiCrawlers: z.array(z.string()).describe('User agents turned away'),
    extra: z.string().describe('Further rules the admin entered'),
    sitemap: z
      .url()
      .nullable()
      .describe('`{frontend base URL}/sitemap.xml`; null when not indexing'),
    text: z.string().describe('The whole robots.txt'),
  })
  .meta({ id: 'Robots' });

const llmsLink = z.object({ title: z.string(), url: z.url(), description: z.string() });

export const llmsSchema = z
  .object({
    title: z.string().describe('The site name'),
    summary: z.string().describe('Default description of the primary language'),
    sections: z.array(
      z.object({
        locale: z.string(),
        name: z.string().describe('Name of the language in itself'),
        home: llmsLink.nullable(),
        pages: z.array(llmsLink),
        lists: z.array(llmsLink).describe('The pages of all posts and of all post categories'),
        posts: z.array(llmsLink).describe('The latest 50 posts'),
        categories: z.array(llmsLink),
        catalog: z
          .array(llmsLink)
          .describe(
            'Catalog types, each followed by its categories; empty while the module is off',
          ),
        catalogItems: z.array(llmsLink).describe('The latest 50 catalog items'),
      }),
    ),
    text: z.string().describe('The whole llms.txt (llmstxt.org)'),
  })
  .meta({ id: 'Llms' });

export const redirectListSchema = z
  .object({
    items: z.array(
      z.object({
        from: path.describe('Source path: percent-encoded, lowercase, no trailing slash'),
        to: z.string().nullable().describe('Path or absolute URL of a 301; null for 410'),
        status: z.union([z.literal(301), z.literal(410)]),
      }),
    ),
    page: z.int(),
    pageSize: z
      .int()
      .describe(`Default ${REDIRECTS_PAGE_SIZE.default}, at most ${REDIRECTS_PAGE_SIZE.max}`),
    total: z.int(),
  })
  .meta({ id: 'RedirectList' });

export const feedSchema = z
  .object({
    locale: z.string(),
    title: z.string().describe('The site name'),
    description: z.string().describe('Default description of the language'),
    link: z.url().describe('The home page of the language'),
    updated: nullableDate,
    items: z.array(
      z.object({
        id: z.uuid(),
        title: z.string(),
        url: z.url(),
        summary: z.string(),
        publishedAt: nullableDate,
        modifiedAt: nullableDate,
        authors: z.array(z.string()),
        categories: z.array(z.string()),
        image: ogImageSchema.nullable(),
      }),
    ),
  })
  .meta({ id: 'Feed' });

export const eventSchema = z
  .object({
    type: z
      .string()
      .describe('`not_found`, `crawler_visit` or `redirect_hit`; other types are ignored'),
    path: z
      .string()
      .max(2000)
      .describe(
        'The requested frontend path (and query): answered 404 (`not_found`), requested by a crawler (`crawler_visit`) or answered with a 301 from the redirect table (`redirect_hit`)',
      ),
    referrer: z.string().max(2000).nullish().describe("`not_found`: the visitor's `Referer`"),
    userAgent: z
      .string()
      .max(1000)
      .nullish()
      .describe('`not_found`, `crawler_visit`: the `User-Agent` of the request'),
    // The three fields 1.1 added are read leniently (docs/adr/0062): a value of the wrong kind
    // counts as none, and each event is judged alone when it is recorded. A request is never
    // refused for them, so one odd `crawler_visit` cannot take the 404 reports of its batch
    // along, and a frontend written for 1.0 that sends fields of these names is still taken.
    status: z
      .number()
      .nullish()
      .catch(null)
      .describe(
        '`crawler_visit`: the status code the frontend answered with, an integer from 100 to 599; an event with another value is skipped',
      ),
    ip: z
      .string()
      .nullish()
      .catch(null)
      .describe(
        '`crawler_visit`: the address the request came from, taken by the rule of `GET /network`; the CMS verifies the crawler with it. One address: anything else counts as none',
      ),
    at: z
      .string()
      .nullish()
      .catch(null)
      .describe(
        '`crawler_visit`, `redirect_hit`: when it happened (ISO 8601); used when within the last 24 hours, else the time of the report',
      ),
  })
  .meta({ id: 'Event' });

export const crawlerRuleSchema = z
  .object({
    token: z.string().describe('The name of the crawler, e.g. `GPTBot`'),
    match: z
      .string()
      .describe("A request is the crawler's when its User-Agent contains this, ignoring case"),
  })
  .meta({ id: 'CrawlerRule' });

export const crawlerListSchema = z
  .object({
    reporting: z
      .boolean()
      .describe(
        'Whether the CMS records `crawler_visit` and `redirect_hit` events now (its insights module is on); when false, do not send them',
      ),
    crawlers: z.array(crawlerRuleSchema).describe('The crawlers whose visits are counted'),
  })
  .meta({ id: 'CrawlerList' });

export const eventsRequestSchema = z
  .object({ events: z.array(eventSchema).min(1).max(MAX_EVENTS_PER_REQUEST) })
  .meta({ id: 'EventsRequest' });

export const eventsResultSchema = z
  .object({
    accepted: z.int().describe('Events in the request'),
    recorded: z.int().describe('Events stored (known types with a usable path)'),
  })
  .meta({ id: 'EventsResult' });

// ---------------------------------------------------------------------------------------------
// Webhooks (chapter 18, "Webhook 事件"; docs/adr/0022): the JSON body the CMS posts to the
// frontend. The OpenAPI document lists it under `webhooks`.

export const webhookEventSchema = z
  .enum(WEBHOOK_EVENTS)
  .describe('`<object>.<event>`; ignore events you do not know')
  .meta({ id: 'WebhookEvent' });

export const webhookPayloadSchema = z
  .object({
    event: webhookEventSchema,
    occurredAt: isoDate.describe('When the change happened (a resend keeps it), ISO 8601, UTC'),
    contentType: z
      .enum(WEBHOOK_CONTENT_TYPES)
      .nullable()
      .describe('Routable content as `/routes/resolve` names it, or `media`; null for site events'),
    contentId: z.uuid().nullable(),
    locale: z.string().nullable().describe('The content language concerned; null for all of them'),
    paths: z
      .array(path)
      .describe('Frontend paths whose pages changed, before and after the change; refresh these'),
    allPaths: z
      .boolean()
      .describe('Every page is affected (then `paths` is empty): refresh everything'),
    pathChange: z
      .object({ from: path, to: path })
      .nullable()
      .describe('`content.slug_changed`: the old and the new address; null for other events'),
  })
  .meta({ id: 'WebhookPayload' });

export type ErrorBody = z.infer<typeof errorSchema>;
export type Media = z.infer<typeof mediaSchema>;
export type MediaVariant = z.infer<typeof mediaVariantSchema>;
export type OgImage = z.infer<typeof ogImageSchema>;
export type Seo = z.infer<typeof seoSchema>;
export type TermRef = z.infer<typeof termRefSchema>;
export type AuthorRef = z.infer<typeof authorRefSchema>;
export type PostSummary = z.infer<typeof postSummarySchema>;
export type DeliveredBlock = z.infer<typeof blockSchema>;
export type Page = z.infer<typeof pageSchema>;
export type Post = z.infer<typeof postSchema>;
export type Term = z.infer<typeof termSchema>;
export type ListPage = z.infer<typeof listPageSchema>;
export type Author = z.infer<typeof authorSchema>;
export type Publisher = z.infer<typeof publisherSchema>;
export type Site = z.infer<typeof siteSchema>;
export type BusinessTypeOption = z.infer<typeof businessTypeSchema>;
export type InquiryForm = z.infer<typeof inquiryFormSchema>;
export type InquiryFormField = z.infer<typeof inquiryFormFieldSchema>;
export type LegalEntity = z.infer<typeof legalEntitySchema>;
export type RelationTypeOption = z.infer<typeof relationTypeSchema>;
export type RegionalOffice = z.infer<typeof regionalOfficeSchema>;
export type Region = z.infer<typeof regionSchema>;
export type RegionList = z.infer<typeof regionListSchema>;
export type Network = z.infer<typeof networkSchema>;
export type CatalogTypeRef = z.infer<typeof catalogTypeRefSchema>;
export type CatalogCategoryRef = z.infer<typeof catalogCategoryRefSchema>;
export type CatalogBrand = z.infer<typeof catalogBrandSchema>;
export type CatalogCategoryCard = z.infer<typeof catalogCategoryCardSchema>;
export type CatalogSelector = z.infer<typeof catalogSelectorSchema>;
export type CatalogSpecValue = z.infer<typeof catalogSpecValueSchema>;
export type CatalogItemSummary = z.infer<typeof catalogItemSummarySchema>;
export type CatalogItem = z.infer<typeof catalogItemSchema>;
export type CatalogCategory = z.infer<typeof catalogCategorySchema>;
export type CatalogCategoryList = z.infer<typeof catalogCategoryListSchema>;
export type CatalogFilters = z.infer<typeof catalogFiltersSchema>;
export type CatalogItemList = z.infer<typeof catalogItemListSchema>;
export type Resolution = z.infer<typeof resolutionSchema>;
export type Preview = z.infer<typeof previewSchema>;
export type BlockSchemas = z.infer<typeof blockSchemasSchema>;
export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;
export type PostList = z.infer<typeof postListSchema>;
export type TermList = z.infer<typeof termListSchema>;
export type AuthorList = z.infer<typeof authorListSchema>;
export type SearchResult = z.infer<typeof searchResultSchema>;
export type SearchResults = z.infer<typeof searchResultsSchema>;
export type SitemapIndex = z.infer<typeof sitemapIndexSchema>;
export type SitemapSegment = z.infer<typeof sitemapSegmentSchema>;
export type Robots = z.infer<typeof robotsSchema>;
export type CrawlerRule = z.infer<typeof crawlerRuleSchema>;
export type CrawlerList = z.infer<typeof crawlerListSchema>;
export type Llms = z.infer<typeof llmsSchema>;
export type RedirectList = z.infer<typeof redirectListSchema>;
export type Feed = z.infer<typeof feedSchema>;
export type DeliveryEvent = z.input<typeof eventSchema>;
export type EventsRequest = z.input<typeof eventsRequestSchema>;
export type EventsResult = z.infer<typeof eventsResultSchema>;
export interface List<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}
export * from './inquiry-contract.ts';
export * from './seo-constants.ts';
export * from './search.ts';
export {
  WEBHOOK_CONTENT_TYPES,
  WEBHOOK_EVENTS,
  type WebhookContentType,
  type WebhookEvent,
} from './webhook-events.ts';
