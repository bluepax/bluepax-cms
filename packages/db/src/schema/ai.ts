// Tables of the ai module, see docs/spec/README.md chapters 14 ("AI 供应商") and 24 and
// docs/adr/0074: the providers AI writing and translation call, every call they made (without
// what was sent or answered) and the estimated cost of each UTC month.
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
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './core.ts';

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
