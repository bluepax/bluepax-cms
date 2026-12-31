// Tables of the pages module, see docs/spec/README.md chapters 6, 7, 16 and 24 and docs/adr/0009.
// A page is flat (no parent); each content language has its own translation row with slug,
// title, SEO fields, status and publishing times, and its own ordered list of blocks.
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './core.ts';
import { SEO_SEARCH_FIELDS, searchVectorOf, tsvector } from './search.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

const timestamps = {
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
};

/** Where the text of a language version comes from (chapter 14): written by hand, or by AI. */
export const TEXT_SOURCES = ['manual', 'ai'] as const;
export type TextSource = (typeof TEXT_SOURCES)[number];

/**
 * The review of AI text (chapter 14, "审核"; docs/adr/0076, 0078), for the language versions
 * AI can write: a version whose `source` is `ai` and that nobody confirmed as reviewed is an
 * AI draft and cannot be published. `ai_reviewed_at` is NULL again whenever AI writes the
 * language anew.
 */
export const aiReviewColumns = () => ({
  source: text('source').$type<TextSource>().notNull().default('manual'),
  aiReviewedAt: timestamptz('ai_reviewed_at'),
  aiReviewedBy: uuid('ai_reviewed_by').references(() => users.id, { onDelete: 'set null' }),
});

/**
 * Where an AI translation came from (chapter 14, "可能已过时"; docs/adr/0078): the language it
 * was translated from and the fingerprint of the source text at that moment. When the source
 * language is published with other content, `source_changed_at` is set: the translation may be
 * out of date. All NULL for a language nobody translated by AI.
 */
export const translationOriginColumns = () => ({
  translatedFrom: text('translated_from'),
  translatedHash: text('translated_hash'),
  sourceChangedAt: timestamptz('source_changed_at'),
  /**
   * The translation record (`ai_translations.id`) that wrote the language's text: the check of
   * its figures uses that record and no other, so nothing is hinted once it is deleted
   * (docs/adr/0081, B15). No foreign key: the record may go while the language stays.
   */
  aiTranslationId: uuid('ai_translation_id'),
  /**
   * What the columns above and the review columns held before AI wrote into the language's
   * working copy; NULL otherwise. Discarding that working copy puts them back, publishing it
   * forgets them (docs/adr/0081, B5).
   */
  aiBefore: jsonb('ai_before').$type<AiTextBefore>(),
});

/** The AI columns of a language version as they were before AI wrote into its working copy. */
export interface AiTextBefore {
  source: TextSource;
  aiReviewedAt: string | null;
  aiReviewedBy: string | null;
  translatedFrom: string | null;
  translatedHash: string | null;
  sourceChangedAt: string | null;
  aiTranslationId: string | null;
}

/** Status of one language of a routable content item (chapter 6, "状态"). */
export const CONTENT_STATUSES = ['draft', 'in_review', 'published', 'unpublished'] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

/**
 * SEO fields of one language (chapter 6, "SEO 面板"). Empty texts fall back when delivered:
 * OG text → meta → global default; OG image → first image → global default share image.
 */
export interface SeoFields {
  metaTitle: string;
  metaDescription: string;
  /** Empty: the address generated from the route templates. */
  canonical: string;
  robots: { index: boolean; follow: boolean };
  ogTitle: string;
  ogDescription: string;
  /** Media ID of the OG image; a 1200×630 JPG is derived from it. */
  ogImage: string | null;
  /** Target keywords. */
  keywords: string[];
  /** One-sentence answer to the page's main question ("一句话结论"). */
  summary: string;
}

/** Fields shared by all languages of a page. */
export const pages = pgTable(
  'pages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The home page lives at `/{locale}` (chapter 16); at most one page is the home page. */
    isHome: boolean('is_home').notNull().default(false),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('pages_home_unique')
      .on(t.isHome)
      .where(sql`${t.isHome}`),
  ],
);

export const pagesTranslations = pgTable(
  'pages_translations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entityId: uuid('entity_id')
      .notNull()
      .references(() => pages.id, { onDelete: 'cascade' }),
    /** BCP 47 code of a content language. */
    locale: text('locale').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    status: text('status').$type<ContentStatus>().notNull().default('draft'),
    /** Last time this language was published. */
    publishedAt: timestamptz('published_at'),
    /** Last time this language was taken offline. */
    unpublishedAt: timestamptz('unpublished_at'),
    seo: jsonb('seo').$type<SeoFields>().notNull(),
    ...aiReviewColumns(),
    ...translationOriginColumns(),
    /**
     * Plain text of the blocks, written with them (docs/adr/0024); NULL for rows written before
     * search existed, until the startup fills it in.
     */
    bodyText: text('body_text'),
    /** Generated by the database: title (A), SEO texts (B), body text (C). */
    searchVector: tsvector('search_vector').generatedAlwaysAs(
      searchVectorOf({ a: ['title'], b: SEO_SEARCH_FIELDS, c: ['body_text'] }),
    ),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('pages_translations_entity_locale_unique').on(t.entityId, t.locale),
    uniqueIndex('pages_translations_locale_slug_unique').on(t.locale, t.slug),
    index('pages_translations_list_idx').on(t.locale, t.status, t.publishedAt.desc()),
    index('pages_translations_search_idx').using('gin', t.searchVector),
    check(
      'pages_translations_status_check',
      sql`${t.status} in ('draft', 'in_review', 'published', 'unpublished')`,
    ),
    check('pages_translations_source_check', sql`${t.source} in ('manual', 'ai')`),
  ],
);

/**
 * Blocks of one language of a page, in order. `data` follows the block's schema in
 * @bluepax/cms-blocks; the ID stays the same while the block exists.
 */
export const pageBlocks = pgTable(
  'page_blocks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    translationId: uuid('translation_id')
      .notNull()
      .references(() => pagesTranslations.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull(),
    /** Block key, e.g. `hero`. */
    type: text('type').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [uniqueIndex('page_blocks_order_unique').on(t.translationId, t.sortOrder)],
);
