// Tables of the ai module, see docs/spec/README.md chapters 14 ("AI 供应商") and 24 and
// docs/adr/0074: the providers AI writing and translation call, every call they made (without
// what was sent or answered) and the estimated cost of each UTC month; and the writing records
// of AI writing (chapter 14, "写作"; docs/adr/0076).
import { sql } from 'drizzle-orm';
import {
  bigint,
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
import { posts } from './posts.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

/** The two interfaces a provider can speak. */
export const AI_PROVIDER_KINDS = ['openai', 'anthropic'] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/** What a call is for; `test` is the connection test when it has to send a message. */
export const AI_PURPOSES = ['writing', 'translation', 'test'] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

export const AI_CALL_STATUSES = ['running', 'ok', 'failed'] as const;
export type AiCallStatus = (typeof AI_CALL_STATUSES)[number];

/**
 * A model registered with a provider. The prices are US dollars per million tokens; null:
 * the built-in price list decides, and a model it does not know is unpriced.
 */
export interface AiModel {
  id: string;
  input: number | null;
  output: number | null;
}

/** Where an imported provider came from: a monitoring engine of `insights`. */
export interface AiProviderSource {
  engine: string;
  importedAt: string;
}

export const aiProviders = pgTable(
  'ai_providers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    kind: text('kind').$type<AiProviderKind>().notNull(),
    /** Without a trailing slash; requests go to paths below it. */
    baseUrl: text('base_url').notNull(),
    /** AES-256-GCM ciphertext of the API key. */
    secret: text('secret').notNull(),
    /** The last four characters of the key. */
    keyTail: text('key_tail').notNull(),
    models: jsonb('models').$type<AiModel[]>().notNull().default([]),
    source: jsonb('source').$type<AiProviderSource | null>(),
    /** When the current key and address last passed the connection test. */
    testedAt: timestamptz('tested_at'),
    /** Why the latest test failed; null when it worked or none ran. */
    testError: text('test_error'),
    /** Registered models the provider's list did not name at the latest test. */
    testUnlisted: jsonb('test_unlisted').$type<string[]>().notNull().default([]),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [check('ai_providers_kind', sql`${t.kind} in ('openai', 'anthropic')`)],
);

/**
 * One call of a model. Neither the prompt nor the answer is kept. `reserved_micros` is what
 * the call set aside against the monthly limit while it ran.
 */
export const aiCalls = pgTable(
  'ai_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    /** `YYYY-MM` of `started_at` in UTC. */
    month: text('month').notNull(),
    purpose: text('purpose').$type<AiPurpose>().notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    providerId: uuid('provider_id').references(() => aiProviders.id, { onDelete: 'set null' }),
    /** The provider's name and interface when it was called: they outlive the provider. */
    providerName: text('provider_name').notNull(),
    providerKind: text('provider_kind').$type<AiProviderKind>().notNull(),
    model: text('model').notNull(),
    status: text('status').$type<AiCallStatus>().notNull().default('running'),
    error: text('error'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** The estimate in millionths of a US dollar; 0 for an unpriced model. */
    costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
    reservedMicros: bigint('reserved_micros', { mode: 'number' }).notNull().default(0),
    /** False: the model had no price, so the cost is unknown, not zero. */
    priced: boolean('priced').notNull(),
    durationMs: integer('duration_ms'),
  },
  (t) => [
    check('ai_calls_purpose', sql`${t.purpose} in ('writing', 'translation', 'test')`),
    check('ai_calls_status', sql`${t.status} in ('running', 'ok', 'failed')`),
    index('ai_calls_started_at_idx').on(t.startedAt.desc()),
    index('ai_calls_month_idx').on(t.month),
    index('ai_calls_provider_idx').on(t.providerId, t.startedAt.desc()),
  ],
);

/** The estimated cost of a UTC month, shaped like `geo_spend` (the same ledger keeps both). */
export const aiSpend = pgTable(
  'ai_spend',
  {
    /** `YYYY-MM`. */
    month: text('month').primaryKey(),
    spentMicros: bigint('spent_micros', { mode: 'number' }).notNull().default(0),
    reservedMicros: bigint('reserved_micros', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [check('ai_spend_not_negative', sql`${t.spentMicros} >= 0 and ${t.reservedMicros} >= 0`)],
);

export const AI_BRIEF_STATUSES = ['draft', 'queued', 'running', 'failed', 'done'] as const;
export type AiBriefStatus = (typeof AI_BRIEF_STATUSES)[number];

/** Where a topic came from: typed in, or handed over by a dashboard with what it was there. */
export interface AiBriefOrigin {
  kind: 'manual' | 'opportunity' | 'question';
  /** The keyword or question as the dashboard had it. */
  text?: string;
}

/** What went into the prompt of a draft, kept so that its numbers can be checked against it. */
export interface AiBriefGrounding {
  /** The brand facts as injected. */
  facts: string;
  /** The catalog items as injected: names, models, specs. */
  catalogItems: string;
  /** The internal links as injected: titles and addresses (docs/adr/0077). */
  links?: string;
}

/**
 * A writing record: a topic with its brief, and where its one draft stands. `job_id` names the
 * generation in progress — a job that finds another one here has been cancelled or replaced
 * and writes nothing.
 */
export const aiBriefs = pgTable(
  'ai_briefs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topic: text('topic').notNull(),
    /** The content language the draft is written in. */
    locale: text('locale').notNull(),
    keywords: text('keywords').notNull().default(''),
    intent: text('intent').notNull().default(''),
    audience: text('audience').notNull().default(''),
    outline: text('outline').notNull().default(''),
    /** Catalog items to draw on, in the order chosen. */
    catalogItems: jsonb('catalog_items').$type<string[]>().notNull().default([]),
    /** Posts to link to, in the order chosen. */
    linkPosts: jsonb('link_posts').$type<string[]>().notNull().default([]),
    /** Further internal links, one `title | path` per line. */
    linkLines: text('link_lines').notNull().default(''),
    origin: jsonb('origin').$type<AiBriefOrigin>().notNull().default({ kind: 'manual' }),
    status: text('status').$type<AiBriefStatus>().notNull().default('draft'),
    /** Why the latest generation failed; null otherwise. */
    error: text('error'),
    jobId: uuid('job_id'),
    /** Who asked for the generation in progress or the latest one. */
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    queuedAt: timestamptz('queued_at'),
    startedAt: timestamptz('started_at'),
    finishedAt: timestamptz('finished_at'),
    /** The post the draft became; null before, and after the post was deleted. */
    postId: uuid('post_id').references(() => posts.id, { onDelete: 'set null' }),
    /** Image suggestions of the draft, shown in the post editor; never inserted. */
    altSuggestions: jsonb('alt_suggestions').$type<string[]>().notNull().default([]),
    grounding: jsonb('grounding').$type<AiBriefGrounding | null>(),
    /**
     * The figures and standard numbers of the draft someone checked by hand, by their keys
     * (docs/adr/0077): the post editor no longer marks them.
     */
    verifiedClaims: jsonb('verified_claims').$type<string[]>().notNull().default([]),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('ai_briefs_status', sql`${t.status} in ('draft', 'queued', 'running', 'failed', 'done')`),
    index('ai_briefs_updated_at_idx').on(t.updatedAt.desc()),
    index('ai_briefs_post_idx').on(t.postId),
  ],
);

/** The kinds of content AI translates (chapter 14, "翻译"): those with a publication of their own. */
export const AI_TRANSLATION_TYPES = ['post', 'page', 'catalog_item'] as const;
export type AiTranslationType = (typeof AI_TRANSLATION_TYPES)[number];

export const AI_TRANSLATION_STATUSES = ['queued', 'running', 'failed', 'done'] as const;
export type AiTranslationStatus = (typeof AI_TRANSLATION_STATUSES)[number];

/** A suggested image description in the target language, for one media item. */
export interface AiAltSuggestion {
  mediaId: string;
  alt: string;
}

/**
 * A translation record (chapter 14, "翻译"; docs/adr/0078): one language version of a content
 * item translated into one other language, and where that stands. `job_id` names the run in
 * progress, as on `ai_briefs`. The translated text is not kept here — it goes into the content
 * — but the source text is (`grounding`), so the figures and standard numbers of the
 * translation can be checked against it. No foreign key to the content: three modules have it.
 */
export const aiTranslations = pgTable(
  'ai_translations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entityType: text('entity_type').$type<AiTranslationType>().notNull(),
    entityId: uuid('entity_id').notNull(),
    /** Title or name of the source language when the translation was asked for. */
    title: text('title').notNull().default(''),
    sourceLocale: text('source_locale').notNull(),
    targetLocale: text('target_locale').notNull(),
    status: text('status').$type<AiTranslationStatus>().notNull().default('queued'),
    /** Why the run failed; null otherwise. */
    error: text('error'),
    jobId: uuid('job_id'),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    queuedAt: timestamptz('queued_at'),
    startedAt: timestamptz('started_at'),
    /** Last sign of life of the run: set when it starts and after every call of the model. */
    progressAt: timestamptz('progress_at'),
    finishedAt: timestamptz('finished_at'),
    /** Calls of the model the run needs, and how many of them are answered. */
    callsTotal: integer('calls_total').notNull().default(0),
    callsDone: integer('calls_done').notNull().default(0),
    /** Whether the run created the language version (else it replaced the text of one). */
    created: boolean('created').notNull().default(false),
    /**
     * The version of the target language the person agreed to replace (what a save of it
     * would be checked against); null for a new language. A run writes only while the target
     * still is that version (docs/adr/0081, B4).
     */
    targetVersion: text('target_version'),
    /** The source text as it was translated, one field per line; null before the run is done. */
    grounding: text('grounding'),
    /** Figures and standard numbers of the translation someone checked by hand, by their keys. */
    verifiedClaims: jsonb('verified_claims').$type<string[]>().notNull().default([]),
    /** Image descriptions translated along, waiting to be adopted into the media library. */
    altSuggestions: jsonb('alt_suggestions').$type<AiAltSuggestion[]>().notNull().default([]),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('ai_translations_status', sql`${t.status} in ('queued', 'running', 'failed', 'done')`),
    check('ai_translations_type', sql`${t.entityType} in ('post', 'page', 'catalog_item')`),
    index('ai_translations_updated_at_idx').on(t.updatedAt.desc()),
    index('ai_translations_entity_idx').on(t.entityType, t.entityId, t.targetLocale),
    // One run at a time per content item and target language.
    uniqueIndex('ai_translations_running_unique')
      .on(t.entityType, t.entityId, t.targetLocale)
      .where(sql`${t.status} in ('queued', 'running')`),
  ],
);
