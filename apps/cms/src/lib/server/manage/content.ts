// Reading content and inquiries through the Management API (docs/spec/README.md chapter 19,
// "Management API"; docs/adr/0049), scope `content:read`. Read only: pages, posts and catalog
// items in every state with their working copies and scheduled publications, the admin search
// (titles and slugs, like the admin lists), and inquiries with their notes and the visitor's
// address and browser. The admin's own queries are used, so the API sees what the admin sees.
//
// Query parameters are checked strictly: an unknown parameter, a value that is not allowed or a
// parameter given twice answers 400 `invalid_query` with `details.parameter`, so a typo never
// widens a list unnoticed.
import {
  CONTENT_STATUS_FILTERS,
  INQUIRY_STATUSES,
  SEARCH_TYPES,
  type ManagedCatalogItem,
  type ManagedCatalogItemList,
  type ManagedInquiry,
  type ManagedInquiryList,
  type ManagedPage,
  type ManagedPageList,
  type ManagedPost,
  type ManagedPostList,
  type ManagedSearch,
  type ManagedSearchType,
  type Schedule,
  type ScheduleMark,
} from '@bluepax/cms-client/manage';
import { canonicalLocale } from '@bluepax/presets';
import { schema, type ContentStatus, type Database, type DraftStatus } from '@bluepax/db';
import { eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { ScheduleInfo, ScheduleMark as StoredMark } from '../content/schedules.ts';
import { instanceSettings } from '../instance.ts';
import { listItems, itemVersions } from '../modules/catalog/items.ts';
import { getInquiry, listInquiries, type InquiryFilter } from '../modules/inquiries/inquiries.ts';
import { listPages, pageVersions } from '../modules/pages/pages.ts';
import { listPosts, postVersions } from '../modules/posts/posts.ts';
import { ManageError } from './errors.ts';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
/** Pages beyond this are refused: an offset that large is a mistake, not a list. */
export const MAX_PAGE = 10_000;
/** Characters of a search or filter text. */
export const MAX_QUERY_LENGTH = 200;

const invalid = (parameter: string, message: string) =>
  new ManageError(400, 'invalid_query', message, { parameter });

/**
 * The query parameters of a request, checked: each at most once, none but `allowed`, none with
 * U+0000 (PostgreSQL text cannot hold it).
 */
export class Query {
  readonly #values = new Map<string, string>();

  constructor(params: URLSearchParams, allowed: readonly string[]) {
    for (const [name, value] of params) {
      const shown = name.replaceAll('\0', '');
      if (!allowed.includes(name)) throw invalid(shown, `Unknown parameter ${shown}`);
      if (this.#values.has(name)) throw invalid(name, `${name} is given more than once`);
      if (value.includes('\0')) throw invalid(name, `${name} must not contain U+0000`);
      this.#values.set(name, value);
    }
  }

  /** The value, trimmed; undefined when absent or empty. */
  text(name: string, max = MAX_QUERY_LENGTH): string | undefined {
    const value = this.#values.get(name)?.trim();
    if (!value) return undefined;
    if ([...value].length > max) throw invalid(name, `${name} is longer than ${max} characters`);
    return value;
  }

  oneOf<const T extends readonly string[]>(name: string, values: T): T[number] | undefined {
    const value = this.text(name);
    if (value === undefined) return undefined;
    if (!values.includes(value)) {
      throw invalid(name, `${name} must be one of: ${values.join(', ')}`);
    }
    return value as T[number];
  }

  integer(name: string, fallback: number, max: number): number {
    const value = this.#values.get(name);
    if (value === undefined || value === '') return fallback;
    const number = /^\d{1,6}$/.test(value) ? Number(value) : NaN;
    if (!Number.isInteger(number) || number < 1 || number > max) {
      throw invalid(name, `${name} must be an integer from 1 to ${max}`);
    }
    return number;
  }

  pagination(): { page: number; pageSize: number } {
    return {
      page: this.integer('page', 1, MAX_PAGE),
      pageSize: this.integer('pageSize', DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    };
  }
}

/** A content language of the instance in any case (`zh-cn`); the primary one when left out. */
async function contentLocale(db: Database, value: string | undefined): Promise<string>;
async function contentLocale(
  db: Database,
  value: string | undefined,
  optional: true,
): Promise<string | undefined>;
async function contentLocale(db: Database, value: string | undefined, optional = false) {
  const { languages } = await instanceSettings(db);
  if (value === undefined) return optional ? undefined : languages.primary;
  const codes = languages.content.map((language) => language.code);
  const canonical = canonicalLocale(value);
  const found = codes.find((code) => code === canonical);
  if (!found) {
    throw new ManageError(400, 'invalid_locale', 'locale must be a content language', {
      parameter: 'locale',
      languages: codes,
    });
  }
  return found;
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

function mark(value: StoredMark | null): ScheduleMark | null {
  return (
    value && { publishAt: iso(value.publishAt)!, status: value.status, overdue: value.overdue }
  );
}

/** A scheduled publication without who scheduled it: accounts stay in the admin. */
function scheduleOf(value: ScheduleInfo | null): Schedule | null {
  return (
    value && {
      publishAt: iso(value.publishAt)!,
      status: value.status,
      overdue: value.overdue,
      error: value.error,
      failedAt: iso(value.failedAt),
    }
  );
}

interface StoredLanguage {
  locale: string;
  status: ContentStatus;
  copy: DraftStatus | null;
  schedule: StoredMark | null;
}

const languagesOf = (languages: StoredLanguage[]) =>
  languages.map((l) => ({
    locale: l.locale,
    status: l.status,
    workingCopy: l.copy,
    schedule: mark(l.schedule),
  }));

const LIST_PARAMS = ['locale', 'status', 'q', 'page', 'pageSize'] as const;

async function listFilter(db: Database, query: Query) {
  const locale = await contentLocale(db, query.text('locale', 35));
  const status = query.oneOf('status', CONTENT_STATUS_FILTERS);
  const q = query.text('q');
  return { locale, ...(status && { status }), ...(q && { query: q }), ...query.pagination() };
}

// ---------------------------------------------------------------------------------------------
// Pages

export async function pagesBody(db: Database, params: URLSearchParams): Promise<ManagedPageList> {
  const filter = await listFilter(db, new Query(params, LIST_PARAMS));
  const list = await listPages(db, filter);
  return {
    items: list.items.map((item) => ({
      id: item.id,
      isHome: item.isHome,
      locale: item.locale,
      title: item.title,
      slug: item.slug,
      status: item.status,
      workingCopy: item.copy,
      schedule: mark(item.schedule),
      publishedAt: iso(item.publishedAt),
      updatedAt: iso(item.updatedAt)!,
      languages: languagesOf(item.languages),
    })),
    page: filter.page,
    pageSize: filter.pageSize,
    total: list.total,
  };
}

export async function pageBody(db: Database, id: string): Promise<ManagedPage> {
  const page = await pageVersions(db, id);
  if (!page) throw new ManageError(404, 'not_found', 'No such page');
  return {
    id: page.id,
    isHome: page.isHome,
    createdAt: iso(page.createdAt)!,
    updatedAt: iso(page.updatedAt)!,
    translations: page.translations.map((t) => ({
      locale: t.locale,
      status: t.status,
      // As on posts: an `ai` version without the time is an unreviewed AI draft (docs/adr/0081).
      source: t.source,
      aiReviewedAt: iso(t.aiReviewedAt),
      publishedAt: iso(t.publishedAt),
      unpublishedAt: iso(t.unpublishedAt),
      updatedAt: iso(t.updatedAt)!,
      content: t.content,
      workingCopy: t.workingCopy && {
        status: t.workingCopy.status,
        createdAt: iso(t.workingCopy.createdAt)!,
        updatedAt: iso(t.workingCopy.updatedAt)!,
        content: t.workingCopy.content,
      },
      schedule: scheduleOf(t.schedule),
    })),
  } as ManagedPage;
}

// ---------------------------------------------------------------------------------------------
// Posts

export async function postsBody(db: Database, params: URLSearchParams): Promise<ManagedPostList> {
  const filter = await listFilter(db, new Query(params, LIST_PARAMS));
  const list = await listPosts(db, filter);
  return {
    items: list.items.map((item) => ({
      id: item.id,
      locale: item.locale,
      title: item.title,
      slug: item.slug,
      status: item.status,
      workingCopy: item.copy,
      schedule: mark(item.schedule),
      publishedAt: iso(item.publishedAt),
      updatedAt: iso(item.updatedAt)!,
      languages: languagesOf(item.languages),
      categoryIds: item.categoryIds,
    })),
    page: filter.page,
    pageSize: filter.pageSize,
    total: list.total,
  };
}

export async function postBody(db: Database, id: string): Promise<ManagedPost> {
  const post = await postVersions(db, id);
  if (!post) throw new ManageError(404, 'not_found', 'No such post');
  const copy = <T>(c: { status: DraftStatus; createdAt: Date; updatedAt: Date; content: T }) => ({
    status: c.status,
    createdAt: iso(c.createdAt)!,
    updatedAt: iso(c.updatedAt)!,
    content: c.content,
  });
  return {
    id: post.id,
    createdAt: iso(post.createdAt)!,
    updatedAt: iso(post.updatedAt)!,
    shared: post.shared,
    sharedWorkingCopy: post.sharedWorkingCopy && copy(post.sharedWorkingCopy),
    translations: post.translations.map((t) => ({
      locale: t.locale,
      status: t.status,
      source: t.source,
      aiReviewedAt: iso(t.aiReviewedAt),
      publishedAt: iso(t.publishedAt),
      modifiedAt: iso(t.modifiedAt),
      unpublishedAt: iso(t.unpublishedAt),
      updatedAt: iso(t.updatedAt)!,
      content: t.content,
      workingCopy: t.workingCopy && {
        ...copy(t.workingCopy),
        publishedAt: iso(t.workingCopy.publishedAt),
      },
      schedule: scheduleOf(t.schedule),
    })),
  } as ManagedPost;
}

// ---------------------------------------------------------------------------------------------
// Catalog items

export async function itemsBody(
  db: Database,
  params: URLSearchParams,
): Promise<ManagedCatalogItemList> {
  const query = new Query(params, [...LIST_PARAMS, 'type']);
  const filter = await listFilter(db, query);
  const typeKey = query.text('type', 100);
  let catalogTypeId: string | undefined;
  if (typeKey !== undefined) {
    const [type] = await db
      .select({ id: schema.catalogTypes.id })
      .from(schema.catalogTypes)
      .where(eq(schema.catalogTypes.key, typeKey));
    // An unknown type lists nothing, like a filter that matches nothing.
    if (!type) return { items: [], page: filter.page, pageSize: filter.pageSize, total: 0 };
    catalogTypeId = type.id;
  }
  const list = await listItems(db, { ...filter, ...(catalogTypeId && { catalogTypeId }) });
  return {
    items: list.items.map((item) => ({
      id: item.id,
      locale: item.locale,
      name: item.name,
      slug: item.slug,
      status: item.status,
      workingCopy: item.copy,
      schedule: mark(item.schedule),
      publishedAt: iso(item.publishedAt),
      updatedAt: iso(item.updatedAt)!,
      languages: languagesOf(item.languages),
      model: item.model,
      categoryId: item.categoryId,
      catalogTypeId: item.catalogTypeId,
      sortOrder: item.sortOrder,
    })),
    page: filter.page,
    pageSize: filter.pageSize,
    total: list.total,
  };
}

export async function itemBody(db: Database, id: string): Promise<ManagedCatalogItem> {
  const item = await itemVersions(db, id);
  if (!item) throw new ManageError(404, 'not_found', 'No such catalog item');
  const copy = <T>(c: { status: DraftStatus; createdAt: Date; updatedAt: Date; content: T }) => ({
    status: c.status,
    createdAt: iso(c.createdAt)!,
    updatedAt: iso(c.updatedAt)!,
    content: c.content,
  });
  return {
    id: item.id,
    catalogTypeId: item.catalogTypeId,
    createdAt: iso(item.createdAt)!,
    updatedAt: iso(item.updatedAt)!,
    shared: item.shared,
    sharedWorkingCopy: item.sharedWorkingCopy && copy(item.sharedWorkingCopy),
    translations: item.translations.map((t) => ({
      locale: t.locale,
      status: t.status,
      source: t.source,
      aiReviewedAt: iso(t.aiReviewedAt),
      publishedAt: iso(t.publishedAt),
      modifiedAt: iso(t.modifiedAt),
      unpublishedAt: iso(t.unpublishedAt),
      updatedAt: iso(t.updatedAt)!,
      content: t.content,
      workingCopy: t.workingCopy && copy(t.workingCopy),
      schedule: scheduleOf(t.schedule),
    })),
  } as ManagedCatalogItem;
}

// ---------------------------------------------------------------------------------------------
// Search

interface SearchRow extends Record<string, unknown> {
  type: ManagedSearchType;
  id: string;
  locale: string;
  title: string;
  slug: string;
  status: ContentStatus;
  copy: DraftStatus | null;
  updated_ms: number;
  total: number;
}

/** Table and title column of each kind, by their SQL names (subqueries need them in full). */
const SEARCH_TABLES = {
  page: { table: 'pages_translations', title: 'title' },
  post: { table: 'posts_translations', title: 'title' },
  catalog_item: { table: 'catalog_items_translations', title: 'name' },
} as const;

/** The query as a `like` pattern, folded and escaped like the admin's search (search/admin.ts). */
const folded = (q: string) =>
  sql`'%' || replace(replace(replace(bluepax_search_fold(${q}), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`;

/**
 * One kind of content: its language versions whose title or slug contains the query (catalog
 * items: or their model number, like the admin's catalog list). Only what sorting and the page
 * need; the working copies are looked up for the page alone (searchBody).
 */
function searchPart(type: ManagedSearchType, pattern: SQL, locale: string | undefined): SQL {
  const { table, title } = SEARCH_TABLES[type];
  const col = (name: string) => sql.raw(`t.${name}`);
  const item = type === 'catalog_item';
  return sql`select ${type}::text as type, t.entity_id as id, t.locale as locale,
    ${col(title)} as title, t.slug as slug, t.status as status,
    (extract(epoch from t.updated_at) * 1000)::float8 as updated_ms
    from ${sql.raw(table)} t
    ${item ? sql`join catalog_items c on c.id = t.entity_id` : sql``}
    where (bluepax_search_fold(${col(title)}) like ${pattern}
      or bluepax_search_fold(t.slug) like ${pattern}
      ${item ? sql`or bluepax_search_fold(c.model) like ${pattern}` : sql``})
    ${locale ? sql`and t.locale = ${locale}` : sql``}`;
}

export async function searchBody(
  db: Database,
  params: URLSearchParams,
  active: ReadonlySet<string>,
): Promise<ManagedSearch> {
  const query = new Query(params, ['q', 'locale', 'type', 'page', 'pageSize']);
  const q = query.text('q');
  if (q === undefined) throw invalid('q', 'q is required');
  const locale = await contentLocale(db, query.text('locale', 35), true);
  const typeList = query.text('type');
  const types = typeList
    ? [...new Set(typeList.split(',').map((type) => type.trim()))]
    : [...SEARCH_TYPES];
  for (const type of types) {
    if (!(SEARCH_TYPES as readonly string[]).includes(type)) {
      throw invalid('type', `type must be a comma-separated list of: ${SEARCH_TYPES.join(', ')}`);
    }
  }
  const { page, pageSize } = query.pagination();
  // Catalog items find nothing while the catalog is off.
  const searched = (types as ManagedSearchType[]).filter(
    (type) => type !== 'catalog_item' || active.has('catalog'),
  );
  const empty = { items: [], page, pageSize, total: 0 };
  if (searched.length === 0) return empty;
  const pattern = folded(q);
  // Each arm in parentheses, as one statement.
  const union = sql.join(
    searched.map((type) => sql`(${searchPart(type, pattern, locale)})`),
    sql` union all `,
  );
  const offset = (page - 1) * pageSize;
  // One pass: the total comes with the page (a window over every hit), and the working copies
  // are looked up for the rows of the page only. No working copy: null.
  const found = await db.execute<SearchRow>(sql`select p.*,
      (select case when count(*) = 0 then null
          when bool_and(d.status = 'in_review') then 'in_review' else 'draft' end
        from drafts d where d.entity_type = p.type and d.entity_id = p.id
          and d.locale in (p.locale, '')) as copy
    from (select r.*, count(*) over ()::int as total from (${union}) r
      order by updated_ms desc, type, id, locale limit ${pageSize} offset ${offset}) p
    order by updated_ms desc, type, id, locale`);
  let total = found.rows[0]?.total;
  if (total === undefined) {
    // A page beyond the last: count apart, so `total` stays true.
    if (page === 1) return empty;
    const counted = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from (${union}) r`,
    );
    total = counted.rows[0]?.n ?? 0;
  }
  return {
    items: found.rows.map((row) => ({
      type: row.type,
      id: row.id,
      locale: row.locale,
      title: row.title,
      slug: row.slug,
      status: row.status,
      workingCopy: row.copy,
      updatedAt: new Date(Number(row.updated_ms)).toISOString(),
    })),
    page,
    pageSize,
    total: Number(total),
  };
}

// ---------------------------------------------------------------------------------------------
// Inquiries

/** Days PostgreSQL can work with and inquiries can be from. */
const day = z.iso.date().refine((value) => value >= '1970-01-01');

function inquiryFilterOf(query: Query): InquiryFilter {
  const status = query.oneOf('status', [...INQUIRY_STATUSES, 'all'] as const);
  const assignee = query.text('assignee', 36);
  if (assignee !== undefined && assignee !== 'none' && !z.uuid().safeParse(assignee).success) {
    throw invalid('assignee', 'assignee must be an account ID or none');
  }
  const date = (name: string) => {
    const value = query.text(name, 10);
    if (value !== undefined && !day.safeParse(value).success) {
      throw invalid(name, `${name} must be a day, YYYY-MM-DD`);
    }
    return value ?? '';
  };
  return {
    status: status ?? '',
    businessType: query.text('businessType', 40) ?? '',
    assignee: assignee ?? '',
    from: date('from'),
    to: date('to'),
    query: query.text('q') ?? '',
  };
}

export async function inquiriesBody(
  db: Database,
  params: URLSearchParams,
): Promise<ManagedInquiryList> {
  const query = new Query(params, [
    'status',
    'businessType',
    'assignee',
    'from',
    'to',
    'q',
    'page',
    'pageSize',
  ]);
  const filter = inquiryFilterOf(query);
  const { page, pageSize } = query.pagination();
  // A token is nobody's account: `from` and `to` are UTC days (docs/adr/0084).
  const list = await listInquiries(db, filter, 'UTC', page, { pageSize, exact: true });
  return {
    items: list.items.map((item) => ({
      id: item.id,
      status: item.status,
      name: item.name,
      company: item.company,
      email: item.email,
      phone: item.phone,
      excerpt: item.excerpt,
      locale: item.locale,
      businessType: item.businessType,
      assignee: item.assigneeId ? { id: item.assigneeId, name: item.assignee ?? '' } : null,
      unverified: item.unverified,
      createdAt: iso(item.createdAt)!,
    })),
    page,
    pageSize,
    total: list.total,
  };
}

export async function inquiryBody(db: Database, id: string): Promise<ManagedInquiry> {
  const found = await getInquiry(db, id);
  if (!found) throw new ManageError(404, 'not_found', 'No such inquiry');
  const { inquiry: i, notes } = found;
  const [assignee] = i.assigneeId
    ? await db
        .select({ id: schema.users.id, name: schema.users.displayName })
        .from(schema.users)
        .where(eq(schema.users.id, i.assigneeId))
    : [];
  return {
    id: i.id,
    status: i.status,
    locale: i.locale,
    name: i.name,
    message: i.message,
    email: i.email,
    phone: i.phone,
    company: i.company,
    country: i.country,
    city: i.city,
    businessType: i.businessType,
    fields: i.fields,
    catalogItem: i.catalogItem && {
      id: i.catalogItemId,
      name: i.catalogItem.name,
      model: i.catalogItem.model,
      type: i.catalogItem.type,
    },
    office: i.office && { id: i.officeId, name: i.office.name },
    legalEntity: i.legalEntity && { name: i.legalEntity.name },
    sourceUrl: i.sourceUrl,
    attribution: {
      utmSource: i.utmSource,
      utmMedium: i.utmMedium,
      utmCampaign: i.utmCampaign,
      utmTerm: i.utmTerm,
      utmContent: i.utmContent,
      clickIds: i.clickIds,
      landingUrl: i.landingUrl,
      referrerDomain: i.referrerDomain,
    },
    visitor: { ip: i.clientIp, userAgent: i.userAgent },
    turnstile: i.turnstile,
    honeypotAt: iso(i.honeypotAt),
    releasedAt: iso(i.releasedAt),
    assignee: assignee ?? null,
    notes: notes.map((note) => ({
      id: note.id,
      body: note.body,
      author: note.author,
      createdAt: iso(note.createdAt)!,
    })),
    createdAt: iso(i.createdAt)!,
    updatedAt: iso(i.updatedAt)!,
  };
}
