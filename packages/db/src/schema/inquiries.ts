// Tables of the inquiries module, see docs/spec/README.md chapters 11 and 24 and docs/adr/0044.
// Business types and form fields are not tables: they are the `inquiries` section of the
// instance configuration, and inquiries name them by key. The catalog item and the office of an
// inquiry are kept as an ID and a copy of their names without a foreign key: an inquiry is a
// record of what a visitor asked, whatever becomes of the item, the office or their modules.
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
import type { WebhookAttempt } from './api.ts';
import { users } from './core.ts';
import { legalEntities } from './site.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

export const INQUIRY_STATUSES = ['new', 'in_progress', 'done', 'spam'] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

/**
 * What Turnstile said: `off` (not set up), `passed`, or `unverified` — its service could not be
 * reached or refused the CMS's own settings, and the inquiry was taken all the same.
 */
export const TURNSTILE_STATES = ['off', 'passed', 'unverified'] as const;
export type TurnstileState = (typeof TURNSTILE_STATES)[number];

/** The catalog item as it was when the inquiry came in. */
export interface InquiryCatalogItem {
  name: string;
  model: string;
  /** Key of its catalog type. */
  type: string;
}

/** The office as it was when the inquiry came in. */
export interface InquiryOffice {
  name: string;
}

/** The legal entity a routing rule gave the inquiry to, as it was called then. */
export interface InquiryEntity {
  name: string;
}

export const inquiries = pgTable(
  'inquiries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status').$type<InquiryStatus>().notNull().default('new'),
    /** When the honeypot stopped it: deleted after 30 days unless somebody releases it. */
    honeypotAt: timestamptz('honeypot_at'),
    /**
     * When somebody first took an inquiry of the honeypot out of the spam: that is when it was
     * routed and its mails were written, and it is never deleted by itself again, also when it
     * is marked as spam later (docs/adr/0046).
     */
    releasedAt: timestamptz('released_at'),
    /**
     * Digest of the submission's number and content: the same one sent again is stored once.
     * Null when the frontend gave no number.
     */
    submissionKey: text('submission_key').unique(),
    /** Content language of the form. */
    locale: text('locale').notNull(),
    name: text('name').notNull(),
    message: text('message').notNull(),
    email: text('email').notNull().default(''),
    phone: text('phone').notNull().default(''),
    company: text('company').notNull().default(''),
    /** ISO 3166-1 alpha-2; empty when not given. */
    country: text('country').notNull().default(''),
    city: text('city').notNull().default(''),
    /** Key of a business type of the configuration; empty when not given. */
    businessType: text('business_type').notNull().default(''),
    /** Values of the custom fields by field key, as the form schema describes them. */
    fields: jsonb('fields').$type<Record<string, unknown>>().notNull().default({}),
    catalogItemId: uuid('catalog_item_id'),
    /** Null when there was no such item. */
    catalogItem: jsonb('catalog_item').$type<InquiryCatalogItem>(),
    officeId: uuid('office_id'),
    office: jsonb('office').$type<InquiryOffice>(),
    /** Null when no rule names an entity (docs/adr/0045). */
    legalEntityId: uuid('legal_entity_id'),
    legalEntity: jsonb('legal_entity').$type<InquiryEntity>(),
    /** The page with the form. */
    sourceUrl: text('source_url').notNull().default(''),
    /** First touch (chapter 11, "归因"). */
    utmSource: text('utm_source').notNull().default(''),
    utmMedium: text('utm_medium').notNull().default(''),
    utmCampaign: text('utm_campaign').notNull().default(''),
    utmTerm: text('utm_term').notNull().default(''),
    utmContent: text('utm_content').notNull().default(''),
    /** Latest ad click IDs by parameter name, e.g. `gclid`. */
    clickIds: jsonb('click_ids').$type<Record<string, string>>().notNull().default({}),
    landingUrl: text('landing_url').notNull().default(''),
    referrerDomain: text('referrer_domain').notNull().default(''),
    /** The visitor's address and browser, as the frontend passed them on. */
    clientIp: text('client_ip').notNull(),
    userAgent: text('user_agent').notNull().default(''),
    turnstile: text('turnstile').$type<TurnstileState>().notNull().default('off'),
    /** Who follows it up. */
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('inquiries_created_idx').on(t.createdAt.desc(), t.id.desc()),
    index('inquiries_status_idx').on(t.status, t.createdAt.desc()),
    index('inquiries_assignee_idx').on(t.assigneeId),
    index('inquiries_fields_idx').using('gin', t.fields),
    check('inquiries_status_check', sql`${t.status} in ('new', 'in_progress', 'done', 'spam')`),
    check('inquiries_turnstile_check', sql`${t.turnstile} in ('off', 'passed', 'unverified')`),
  ],
);

/** Notes on an inquiry; they go with it. */
export const inquiryNotes = pgTable(
  'inquiry_notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    inquiryId: uuid('inquiry_id')
      .notNull()
      .references(() => inquiries.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [index('inquiry_notes_inquiry_idx').on(t.inquiryId, t.createdAt)],
);

/** What a routing rule looks at; the default rule looks at nothing. */
export const ROUTING_CONDITIONS = ['business_type', 'catalog_type', 'field'] as const;
export type RoutingCondition = (typeof ROUTING_CONDITIONS)[number];

/**
 * Routing rules (chapter 11, "归属"; docs/adr/0045): which legal entity an inquiry belongs to and
 * who gets the mail. The first rule in the order that matches decides, else the default one.
 */
export const inquiryRoutingRules = pgTable(
  'inquiry_routing_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    isDefault: boolean('is_default').notNull().default(false),
    /** Null for the default rule only. */
    condition: text('condition').$type<RoutingCondition>(),
    /** Key of a single-choice custom field; only for the condition `field`. */
    fieldKey: text('field_key').notNull().default(''),
    /**
     * Any of them matches: keys of business types or of the field's options, or IDs of catalog
     * types, whose keys can change.
     */
    values: jsonb('values').$type<string[]>().notNull().default([]),
    /** An entity a rule names cannot be deleted (docs/adr/0007). */
    legalEntityId: uuid('legal_entity_id').references(() => legalEntities.id, {
      onDelete: 'restrict',
    }),
    /** Who gets the mail: addresses only, which have nothing to do with accounts (docs/adr/0047). */
    emails: jsonb('emails').$type<string[]>().notNull().default([]),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('inquiry_routing_default_unique')
      .on(t.isDefault)
      .where(sql`${t.isDefault}`),
    check('inquiry_routing_condition_check', sql`(${t.condition} is null) = ${t.isDefault}`),
    check(
      'inquiry_routing_condition_values',
      sql`${t.condition} in ('business_type', 'catalog_type', 'field')`,
    ),
  ],
);

/** The kinds of address an inquiry can be pushed to (chapter 11, "推送"; docs/adr/0048). */
export const INQUIRY_WEBHOOK_TEMPLATES = [
  'generic',
  'feishu',
  'dingtalk',
  'wecom',
  'slack',
] as const;
export type InquiryWebhookTemplate = (typeof INQUIRY_WEBHOOK_TEMPLATES)[number];

/**
 * Where new inquiries are pushed (docs/adr/0048): admins add at most 10. The URL holds the
 * credential of every bot template, so it is stored encrypted like the signing secret; `urlHint`
 * is what the admin sees of it. Not part of the instance configuration.
 */
export const inquiryWebhooks = pgTable(
  'inquiry_webhooks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    template: text('template').$type<InquiryWebhookTemplate>().notNull(),
    /** Encrypted with ENCRYPTION_KEY. */
    url: text('url').notNull(),
    /** The host and the last characters of the URL, for recognising it; nothing to use. */
    urlHint: text('url_hint').notNull(),
    /** Encrypted with ENCRYPTION_KEY: the generic template's signing key, or a bot's. */
    secret: text('secret'),
    secretChangedAt: timestamptz('secret_changed_at'),
    enabled: boolean('enabled').notNull().default(true),
    /** Generic template only: loopback and private networks may be addressed. */
    allowPrivate: boolean('allow_private').notNull().default(false),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'inquiry_webhooks_template_check',
      sql`${t.template} in ('generic', 'feishu', 'dingtalk', 'wecom', 'slack')`,
    ),
  ],
);

/** A push of an inquiry, or a test message from the admin. */
export const INQUIRY_DELIVERY_KINDS = ['inquiry', 'test'] as const;
export type InquiryDeliveryKind = (typeof INQUIRY_DELIVERY_KINDS)[number];

/**
 * Pushes of inquiries (docs/adr/0048): outbox and record in one, like `webhook_deliveries`. A row
 * names the inquiry and the address, never what was sent: the message is written at every attempt
 * from the inquiry as it is then, so no visitor data stays here once the inquiry is deleted. The
 * worker hands rows to the `inquiry-webhook` queue (the job ID is the row ID). Kept 30 days.
 */
export const inquiryWebhookDeliveries = pgTable(
  'inquiry_webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').$type<InquiryDeliveryKind>().notNull().default('inquiry'),
    webhookId: uuid('webhook_id').references(() => inquiryWebhooks.id, { onDelete: 'set null' }),
    /** The address as it was named, still readable once it is deleted. */
    webhookName: text('webhook_name').notNull(),
    template: text('template').$type<InquiryWebhookTemplate>().notNull(),
    inquiryId: uuid('inquiry_id').references(() => inquiries.id, { onDelete: 'set null' }),
    status: text('status').$type<'pending' | 'delivered' | 'failed'>().notNull().default('pending'),
    attempts: jsonb('attempts').$type<WebhookAttempt[]>().notNull().default([]),
    attemptCount: integer('attempt_count').notNull().default(0),
    responseStatus: integer('response_status'),
    error: text('error'),
    /** What the platform said, cleaned of the URL's and the secret's characters. */
    errorDetail: text('error_detail'),
    queuedAt: timestamptz('queued_at'),
    lastAttemptAt: timestamptz('last_attempt_at'),
    deliveredAt: timestamptz('delivered_at'),
    failedAt: timestamptz('failed_at'),
    /** A manual resend: the delivery it repeats. */
    resendOf: uuid('resend_of'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('inquiry_webhook_deliveries_created_idx').on(t.createdAt.desc()),
    index('inquiry_webhook_deliveries_status_idx').on(t.status, t.createdAt.desc()),
    index('inquiry_webhook_deliveries_inquiry_idx').on(t.inquiryId),
    index('inquiry_webhook_deliveries_unqueued_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending' and ${t.queuedAt} is null`),
    // An inquiry is pushed to an address once; resends are rows of their own.
    uniqueIndex('inquiry_webhook_deliveries_once')
      .on(t.inquiryId, t.webhookId)
      .where(sql`${t.kind} = 'inquiry' and ${t.resendOf} is null`),
    check(
      'inquiry_webhook_deliveries_status_check',
      sql`${t.status} in ('pending', 'delivered', 'failed')`,
    ),
    check('inquiry_webhook_deliveries_kind_check', sql`${t.kind} in ('inquiry', 'test')`),
  ],
);
