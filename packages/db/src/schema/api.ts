// Tables of the api module, see docs/spec/README.md chapters 4, 15, 18 and 24 and docs/adr/0012.
// One instance serves one frontend: its base URL is configuration (`frontend.baseUrl`), its
// secrets live here. Tokens are stored as hashes only and shown once (chapter 22).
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

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

/** Scopes of a Delivery Token (chapter 15). */
export const DELIVERY_SCOPES = ['delivery:read', 'events:write'] as const;
export type DeliveryScope = (typeof DELIVERY_SCOPES)[number];

/**
 * Scopes of a Management Token (chapter 19, docs/adr/0025): the system status, the origin check
 * (docs/adr/0031), and reading content and inquiries (docs/adr/0049).
 */
export const MANAGEMENT_SCOPES = ['system:read', 'storage:check', 'content:read'] as const;
export type ManagementScope = (typeof MANAGEMENT_SCOPES)[number];

/** Kinds of API token: the frontend's Delivery Tokens and the internal systems' Management Tokens. */
export const TOKEN_KINDS = ['delivery', 'management'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/**
 * The frontend's secrets; at most one row. The preview secret signs preview links and the
 * webhook secret signs webhook deliveries (both encrypted with ENCRYPTION_KEY, since the CMS
 * signs with them; docs/adr/0012, 0022). The form key authenticates the Inquiry API and is
 * kept as a hash only (docs/adr/0044).
 */
export const frontends = pgTable(
  'frontends',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Always `default`: one frontend per instance (chapter 1). */
    key: text('key').notNull().default('default'),
    previewSecret: text('preview_secret'),
    previewSecretChangedAt: timestamptz('preview_secret_changed_at'),
    /** Where webhook deliveries go; null when webhooks are off (docs/adr/0022). */
    webhookUrl: text('webhook_url'),
    webhookSecret: text('webhook_secret'),
    webhookSecretChangedAt: timestamptz('webhook_secret_changed_at'),
    /** Loopback and private network targets are refused unless the admin allows them. */
    webhookAllowPrivate: boolean('webhook_allow_private').notNull().default(false),
    /** SHA-256 of the form key, hex; null before the first one is created. */
    formKeyHash: text('form_key_hash'),
    formKeyChangedAt: timestamptz('form_key_changed_at'),
    /** Updated at most once a minute. */
    formKeyLastUsedAt: timestamptz('form_key_last_used_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('frontends_key_unique').on(t.key)],
);

/**
 * API tokens: Delivery Tokens for the frontend (docs/adr/0012) and Management Tokens for internal
 * systems (docs/adr/0025). Both are issued by admins, scoped, and kept as hashes only.
 */
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** `delivery` or `management`. */
    kind: text('kind').$type<TokenKind>().notNull(),
    /** Label chosen by the admin, e.g. `production`. */
    name: text('name').notNull(),
    /** The first characters of the token, shown in lists to tell tokens apart. */
    prefix: text('prefix').notNull(),
    /** SHA-256 of the token, hex; the token itself is never stored. */
    tokenHash: text('token_hash').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    expiresAt: timestamptz('expires_at'),
    /** Updated at most once a minute. */
    lastUsedAt: timestamptz('last_used_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    revokedAt: timestamptz('revoked_at'),
    revokedBy: uuid('revoked_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('api_tokens_hash_unique').on(t.tokenHash),
    index('api_tokens_kind_idx').on(t.kind, t.createdAt.desc()),
    check('api_tokens_kind_check', sql`${t.kind} in ('delivery', 'management')`),
  ],
);

/** States of a webhook delivery (docs/adr/0022). */
export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'delivered', 'failed'] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

/** One attempt of a delivery, as stored in `webhook_deliveries.attempts`. */
export interface WebhookAttempt {
  /** 1 for the first attempt. */
  n: number;
  /** ISO 8601. */
  at: string;
  ms: number;
  /** HTTP status of the response; null when there was none. */
  status: number | null;
  /** Why the attempt failed (`timeout`, `network`, `http_status`, …); null on success. */
  error: string | null;
  /** The start of the response body, at most 1024 bytes as text. */
  body: string | null;
}

/**
 * Webhook deliveries (chapter 24; docs/adr/0022): the outbox and the delivery log in one table.
 * A row is written in the transaction of the change it reports, the worker hands it to the
 * `webhook` queue (the job ID is the row ID, which is also the delivery ID the frontend sees) and
 * records every attempt here. Kept 30 days.
 */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    event: text('event').notNull(),
    /** The JSON body sent, `WebhookPayload` of the cms-client contract. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status').$type<WebhookDeliveryStatus>().notNull().default('pending'),
    attempts: jsonb('attempts').$type<WebhookAttempt[]>().notNull().default([]),
    attemptCount: integer('attempt_count').notNull().default(0),
    /** Latest response status, if any. */
    responseStatus: integer('response_status'),
    /** Latest error code, if the latest attempt failed. */
    error: text('error'),
    /** When the worker handed it to the queue. */
    queuedAt: timestamptz('queued_at'),
    lastAttemptAt: timestamptz('last_attempt_at'),
    deliveredAt: timestamptz('delivered_at'),
    failedAt: timestamptz('failed_at'),
    /** A manual resend: the delivery it repeats. */
    resendOf: uuid('resend_of'),
    /** The admin who resent it or sent the test event; null for events of changes. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('webhook_deliveries_created_idx').on(t.createdAt.desc()),
    index('webhook_deliveries_status_idx').on(t.status, t.createdAt.desc()),
    // The worker's hand-over looks for these.
    index('webhook_deliveries_unqueued_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending' and ${t.queuedAt} is null`),
    check(
      'webhook_deliveries_status_check',
      sql`${t.status} in ('pending', 'delivered', 'failed')`,
    ),
  ],
);
