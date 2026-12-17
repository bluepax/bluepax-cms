// Tables of the inquiries module, see docs/spec/README.md chapters 4 and 8 and docs/adr/0044.
// Business types and form fields are not tables: they are the `inquiries` section of the
// instance configuration, and inquiries name them by key. The catalog item and the office of an
// inquiry are kept as an ID and a copy of their names without a foreign key: an inquiry is a
// record of what a visitor asked, whatever becomes of the item, the office or their modules.
import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './core.ts';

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

export const inquiries = pgTable(
  'inquiries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status').$type<InquiryStatus>().notNull().default('new'),
    /** When the honeypot stopped it: deleted after 30 days while its status is still `spam`. */
    honeypotAt: timestamptz('honeypot_at'),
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
    /** The page with the form. */
    sourceUrl: text('source_url').notNull().default(''),
    /** First touch (chapter 8, "归因"). */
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
