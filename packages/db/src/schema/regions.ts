// Tables of the regions module, see docs/spec/README.md chapter 9 ("区域与分部") and
// docs/adr/0036. Regions and offices are site data without addresses of their own: saved by
// admins, live at once, no status and no working copies. Texts per content language are JSONB
// maps keyed by BCP 47 code like the site module's (docs/adr/0007); languages without a text are
// left out, and a region or office without a name in a language is not given out in it.
import { check, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { Localized } from './site.ts';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

const timestamps = {
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
};

/** How the frontend links an office (chapter 9, "链接方式"). */
export const OFFICE_LINK_TYPES = ['none', 'external', 'contact'] as const;
export type OfficeLinkType = (typeof OFFICE_LINK_TYPES)[number];

/** Region groups, e.g. a continent or a sales territory. */
export const regions = pgTable('regions', {
  id: uuid('id').primaryKey().defaultRandom(),
  sortOrder: integer('sort_order').notNull().default(0),
  name: jsonb('name').$type<Localized>().notNull().default({}),
  ...timestamps,
});

/** Offices of a region: branches, subsidiaries, distributors, partners. */
export const regionalOffices = pgTable(
  'regional_offices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    regionId: uuid('region_id')
      .notNull()
      .references(() => regions.id, { onDelete: 'restrict' }),
    sortOrder: integer('sort_order').notNull().default(0),
    name: jsonb('name').$type<Localized>().notNull().default({}),
    /** The company behind the office, as free text. */
    company: jsonb('company').$type<Localized>().notNull().default({}),
    /** ISO 3166-1 alpha-2, e.g. `DE`; empty when unknown. */
    country: text('country').notNull().default(''),
    city: jsonb('city').$type<Localized>().notNull().default({}),
    /** Key of a relation type of the instance configuration (`regions.relationTypes`); empty for none. */
    relationType: text('relation_type').notNull().default(''),
    /** Business tags, free text per language. */
    tags: jsonb('tags').$type<Localized<string[]>>().notNull().default({}),
    /** What the office covers, e.g. the countries it serves. */
    coverage: jsonb('coverage').$type<Localized>().notNull().default({}),
    address: jsonb('address').$type<Localized>().notNull().default({}),
    phone: text('phone').notNull().default(''),
    email: text('email').notNull().default(''),
    /** Media ID of the logo. */
    logo: uuid('logo'),
    linkType: text('link_type').$type<OfficeLinkType>().notNull().default('none'),
    /** The address of an `external` link; empty otherwise. */
    linkUrl: text('link_url').notNull().default(''),
    ...timestamps,
  },
  (t) => [
    index('regional_offices_region_idx').on(t.regionId, t.sortOrder),
    check(
      'regional_offices_link_type_check',
      sql`${t.linkType} in ('none', 'external', 'contact')`,
    ),
  ],
);
