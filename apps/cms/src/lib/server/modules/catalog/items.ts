// Catalog items (docs/spec/README.md chapters 6 and 8; docs/adr/0037, 0020, 0021). Each content
// language is a translation row with its own slug, name, description, applications, SEO fields,
// status and dates; the category, model, brand, gallery, downloads, related items, sort order
// and spec values are shared by all languages. The rules are those of posts: live data only
// changes when a language is published; edits of a live language go into its working copy
// (`ItemContent`), edits of the shared fields while any language is live into theirs
// (`ItemShared`); publishing a language writes both and stores a version snapshot.
// An item's address is made of its type's key, its category's slug and its own (docs/adr/0039):
// publishing, unpublishing and deleting record 301s and 410s (`modules/seo/auto.ts`) and send
// `content.*` webhooks, in the same transaction.
import {
  richTextCatalogItems,
  richTextMedia,
  richTextWithCardsSchema,
  EMPTY_RICH_TEXT,
  type RichTextDoc,
} from '@bluepax/cms-blocks';
import { isSlug } from '@bluepax/core';
import {
  allQueries,
  schema,
  type ContentStatus,
  type Database,
  type DraftStatus,
  type Executor,
  type ItemDownload,
  type Localized,
  type SeoFields,
  type SpecType,
  type TextSource,
} from '@bluepax/db';
import { and, asc, count, desc, eq, exists, inArray, ne, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import {
  aiStateOf,
  clearStaleMark,
  confirmReview,
  forgetAiBefore,
  markAiText,
  noteSourcePublished,
  restoreAiText,
  reviewerName,
  staleOf,
  targetStillExpected,
  textFingerprint,
  type AiState,
  type AiTargetExpectation,
  type StaleMark,
} from '../../content/ai-text.ts';
import {
  cancelStaleJobs,
  claimSchedule,
  removeSchedule,
  schedulable,
  scheduleInfo,
  scheduleMarks,
  writeSchedule,
  type PublishQueue,
  type ScheduleClaim,
  type ScheduleInfo,
  type ScheduleMark,
} from '../../content/schedules.ts';
import { emptySeo, seoSchema } from '../../content/seo.ts';
import {
  TRANSITIONS,
  canAct,
  copyState,
  isUuid,
  pgError,
  type StatusAction,
} from '../../content/status.ts';
import {
  SHARED,
  addRevision,
  copyStates,
  findCopy,
  findRevision,
  latestRevision,
  listRevisions,
  removeCopies,
  removeHistory,
  setCopyStatus,
  unionUses,
  writeCopy,
  type CopyRow,
  type RevisionSummary,
} from '../../content/working-copies.ts';
import { log } from '../../log.ts';
import { containsFolded } from '../../search/admin.ts';
import { richTextPlain } from '../../search/text.ts';
import { trackContent } from '../../webhooks/outbox.ts';
import { clearMediaUsages, type MediaContext } from '../media/library.ts';
import { sameJson } from '../pages/blocks.ts';
import {
  addressesBefore,
  goneAddresses,
  keepAddress,
  recordGone,
  recordPublication,
} from '../seo/auto.ts';
import { contentLanguages } from '../site/settings.ts';
import { localized, mergeLocalized, sortOrder } from '../site/values.ts';
import {
  catalogSetup,
  changedFields,
  checkItemSlug,
  fieldChecks,
  itemSlugFree,
  itemUniqueRace,
  ogImageUse,
  parseSeo,
  prepareMedia,
  requireLanguage,
  requiredText,
  writeUsages,
  type Actor,
  type CatalogSetup,
  type MediaUse,
} from './common.ts';
import { CatalogError, referenced } from './errors.ts';
import { catalogItemUses, missingCatalogItems } from './references.ts';

export const NAME_MAX_LENGTH = 200;
export const MODEL_MAX_LENGTH = 100;
export const APPLICATION_MAX_LENGTH = 200;
export const MAX_APPLICATIONS = 20;
export const MAX_GALLERY = 30;
export const MAX_DOWNLOADS = 20;
export const DOWNLOAD_TITLE_MAX_LENGTH = 200;
export const MAX_RELATED = 12;
export const SPEC_TEXT_MAX_LENGTH = 500;
/** Longest language code accepted as the key of a text (BCP 47 tags are far shorter). */
const LOCALE_MAX_LENGTH = 35;
/** Significant digits of a number spec: what a double keeps exactly. */
export const SPEC_NUMBER_DIGITS = 15;

const TYPE = 'catalog_item' as const;

const target = (itemId: string, locale?: string) => ({
  module: 'catalog',
  targetType: TYPE,
  targetId: itemId,
  ...(locale !== undefined && { locale }),
});

const warn = (message: string, fields: Record<string, unknown>) => log('warn', message, fields);

// ---------------------------------------------------------------------------------------------
// Shapes

/** The value of one spec on an item: a number, a text per language, or chosen option IDs. */
export type SpecValue = { num: number } | { text: Localized } | { options: string[] };

/** Fields shared by all languages of an item. */
export interface ItemShared {
  categoryId: string;
  /** Item or model number; empty without one. */
  model: string;
  brandId: string | null;
  /** Media IDs in order; the first one is the main image. */
  gallery: string[];
  downloads: ItemDownload[];
  /** In the editor's order. */
  relatedIds: string[];
  sortOrder: number;
  /** Business type an inquiry about the item starts with; null: its catalog type's. */
  defaultBusinessType: string | null;
  /**
   * Spec values by spec ID. Values of specs that do not apply to the category (any more) stay
   * here and are neither shown nor given out (docs/adr/0037).
   */
  specs: Record<string, SpecValue>;
}

/** The editable content of one language. */
export interface ItemContent {
  name: string;
  slug: string;
  description: RichTextDoc;
  applications: string[];
  seo: SeoFields;
}

export interface LanguageStatus {
  locale: string;
  status: ContentStatus;
  /** Review state of the language's unpublished changes (its own and the shared ones). */
  copy: DraftStatus | null;
  schedule: ScheduleMark | null;
  /** How far an AI text is: a draft still to review, or reviewed; null when written by hand. */
  ai: AiState | null;
  /** An AI translation whose source language was published with other text since. */
  stale: boolean;
}

export interface TranslationSummary extends LanguageStatus {
  name: string;
  slug: string;
}

/**
 * An item as the editor edits it: the shared fields of their working copy when there is one,
 * else the live ones. `updatedAt` is the version of those shared fields.
 */
export interface ItemSummary extends ItemShared {
  id: string;
  /** Catalog type of the live category. */
  catalogTypeId: string;
  createdAt: Date;
  updatedAt: Date;
  sharedCopy: { status: DraftStatus; updatedAt: Date } | null;
  translations: TranslationSummary[];
}

/**
 * One language as the editor edits it: the content of its working copy when there is one, else
 * of the language version itself. `updatedAt` is the version of that content.
 */
export interface ItemTranslation extends ItemContent {
  id: string;
  itemId: string;
  locale: string;
  status: ContentStatus;
  /** Written by hand, or by AI (a translation; chapter 14, "审核"). */
  source: TextSource;
  /** Who confirmed having reviewed the AI text, and when; null before that and for manual text. */
  aiReview: { at: Date; by: string | null } | null;
  /** Set while this AI translation may be out of date (chapter 14, "可能已过时"). */
  stale: StaleMark | null;
  publishedAt: Date | null;
  modifiedAt: Date | null;
  unpublishedAt: Date | null;
  updatedAt: Date;
  updatedBy: string | null;
  workingCopy: { status: DraftStatus; createdAt: Date; updatedAt: Date } | null;
  liveUpdatedAt: Date;
  schedule: ScheduleInfo | null;
}

type ItemRow = typeof schema.catalogItems.$inferSelect;
type TranslationRow = typeof schema.catalogItemsTranslations.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Stored forms

const storedIds = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const storedTexts = (value: unknown): Localized => {
  const result: Localized = {};
  if (typeof value !== 'object' || value === null) return result;
  for (const [key, text] of Object.entries(value)) {
    if (typeof text === 'string' && text) result[key] = text;
  }
  return result;
};

function storedSpec(value: unknown): SpecValue | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.num === 'number' && Number.isFinite(v.num)) return { num: v.num };
  if (Array.isArray(v.options)) return { options: storedIds(v.options).sort() };
  if (typeof v.text === 'object' && v.text !== null) return { text: storedTexts(v.text) };
  return undefined;
}

/** Stored shared fields (working copy or snapshot) in their current form. */
export function readShared(value: unknown): ItemShared {
  const stored = (value ?? {}) as Partial<Record<keyof ItemShared, unknown>>;
  const specs: Record<string, SpecValue> = {};
  if (typeof stored.specs === 'object' && stored.specs !== null) {
    for (const [id, raw] of Object.entries(stored.specs)) {
      const spec = storedSpec(raw);
      if (spec && isUuid(id)) specs[id] = spec;
    }
  }
  const downloads = Array.isArray(stored.downloads)
    ? stored.downloads.flatMap((d: unknown): ItemDownload[] => {
        const entry = (d ?? {}) as { mediaId?: unknown; title?: unknown };
        return typeof entry.mediaId === 'string'
          ? [{ mediaId: entry.mediaId, title: storedTexts(entry.title) }]
          : [];
      })
    : [];
  return {
    categoryId: typeof stored.categoryId === 'string' ? stored.categoryId : '',
    model: typeof stored.model === 'string' ? stored.model : '',
    brandId: typeof stored.brandId === 'string' ? stored.brandId : null,
    gallery: storedIds(stored.gallery),
    downloads,
    relatedIds: storedIds(stored.relatedIds),
    sortOrder: typeof stored.sortOrder === 'number' ? stored.sortOrder : 0,
    defaultBusinessType:
      typeof stored.defaultBusinessType === 'string' ? stored.defaultBusinessType : null,
    specs,
  };
}

/** A stored ItemContent (working copy or snapshot) in its current schema form. */
export function readContent(value: unknown): ItemContent {
  const stored = (value ?? {}) as Partial<Record<keyof ItemContent, unknown>>;
  const seo = seoSchema.safeParse(stored.seo);
  const description = richTextWithCardsSchema.safeParse(stored.description);
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return {
    name: text(stored.name),
    slug: text(stored.slug),
    description: description.success ? description.data : EMPTY_RICH_TEXT,
    applications: storedIds(stored.applications),
    seo: seo.success ? seo.data : emptySeo(),
  };
}

/** The content of the language version itself (live when it is published). */
function rowContent(row: TranslationRow): ItemContent {
  const seo = seoSchema.safeParse(row.seo);
  const description = richTextWithCardsSchema.safeParse(row.description);
  return {
    name: row.name,
    slug: row.slug,
    description: description.success ? description.data : (row.description as RichTextDoc),
    applications: row.applications,
    seo: seo.success ? seo.data : row.seo,
  };
}

const contentOf = (c: ItemContent): ItemContent => ({
  name: c.name,
  slug: c.slug,
  description: c.description,
  applications: c.applications,
  seo: c.seo,
});

/** The live shared fields: the item row, its relations and its spec values. */
async function sharedOf(db: Executor, item: ItemRow): Promise<ItemShared> {
  const rel = schema.catalogItemRelations;
  const v = schema.catalogItemSpecs;
  const related = await db
    .select({ id: rel.relatedId })
    .from(rel)
    .where(eq(rel.itemId, item.id))
    .orderBy(asc(rel.sortOrder));
  const values = await db
    .select({
      specId: v.specId,
      locale: v.locale,
      num: v.numValue,
      text: v.textValue,
      optionId: v.optionId,
    })
    .from(v)
    .where(eq(v.itemId, item.id));
  const specs: Record<string, SpecValue> = {};
  for (const row of values) {
    const current = specs[row.specId];
    if (row.optionId) {
      const options = current && 'options' in current ? current.options : [];
      specs[row.specId] = { options: [...options, row.optionId].sort() };
    } else if (row.num !== null) {
      specs[row.specId] = { num: Number(row.num) };
    } else if (row.text !== null) {
      const text = current && 'text' in current ? current.text : {};
      specs[row.specId] = { text: { ...text, [row.locale]: row.text } };
    }
  }
  return {
    categoryId: item.categoryId,
    model: item.model,
    brandId: item.brandId,
    gallery: item.gallery,
    downloads: item.downloads,
    relatedIds: related.map((r) => r.id),
    sortOrder: item.sortOrder,
    defaultBusinessType: item.defaultBusinessType,
    specs,
  };
}

// ---------------------------------------------------------------------------------------------
// Specs that apply

export interface SpecOption {
  id: string;
  key: string;
  label: Localized;
}

export interface SpecField {
  id: string;
  key: string;
  name: Localized;
  unit: string;
  type: SpecType;
  multiple: boolean;
  options: SpecOption[];
  /** Catalog types the spec applies to as a whole, and single categories. */
  typeIds: string[];
  categoryIds: string[];
}

/**
 * Every spec with its options and scopes, in dictionary order: the item editor shows those
 * that apply to the chosen category (`specApplies`).
 */
export async function specFields(db: Executor): Promise<SpecField[]> {
  const d = schema.specDefinitions;
  const o = schema.specOptions;
  const s = schema.specScopes;
  const [specs, options, scopes] = await allQueries(db, [
    () => db.select().from(d).orderBy(asc(d.sortOrder), asc(d.createdAt)),
    () => db.select().from(o).orderBy(asc(o.sortOrder), asc(o.createdAt)),
    () => db.select().from(s),
  ]);
  return specs.map((spec) => ({
    id: spec.id,
    key: spec.key,
    name: spec.name,
    unit: spec.unit,
    type: spec.type,
    multiple: spec.multiple,
    options: options
      .filter((option) => option.specId === spec.id)
      .map((option) => ({ id: option.id, key: option.key, label: option.label })),
    typeIds: scopes.flatMap((x) =>
      x.specId === spec.id && x.catalogTypeId ? [x.catalogTypeId] : [],
    ),
    categoryIds: scopes.flatMap((x) =>
      x.specId === spec.id && x.categoryId ? [x.categoryId] : [],
    ),
  }));
}

/** Whether a spec applies to items of a category (chapter 8, "适用的目录与品类"). */
export function specApplies(
  spec: Pick<SpecField, 'typeIds' | 'categoryIds'>,
  category: { id: string; catalogTypeId: string },
): boolean {
  return spec.typeIds.includes(category.catalogTypeId) || spec.categoryIds.includes(category.id);
}

/** IDs of the specs that apply to a category. */
async function applicableSpecIds(
  tx: Executor,
  category: { id: string; catalogTypeId: string },
): Promise<Set<string>> {
  const s = schema.specScopes;
  const rows = await tx
    .select({ specId: s.specId })
    .from(s)
    .where(or(eq(s.catalogTypeId, category.catalogTypeId), eq(s.categoryId, category.id)));
  return new Set(rows.map((r) => r.specId));
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface ItemListItem {
  id: string;
  /** The language listed; null when the item has no version in it (`missing`). */
  locale: string | null;
  name: string;
  slug: string | null;
  status: ContentStatus | null;
  copy: DraftStatus | null;
  schedule: ScheduleMark | null;
  /** AI state of the listed language; null when written by hand or missing. */
  ai: AiState | null;
  /** Whether the listed language is an AI translation that may be out of date. */
  stale: boolean;
  publishedAt: Date | null;
  updatedAt: Date;
  languages: LanguageStatus[];
  /** Live shared fields. */
  model: string;
  categoryId: string;
  catalogTypeId: string;
  sortOrder: number;
}

export interface ItemFilter {
  locale: string;
  /** As for posts: a status, `missing`, `scheduled`, or undefined for all. */
  status?: ContentStatus | 'missing' | 'scheduled';
  catalogTypeId?: string;
  categoryId?: string;
  /** Part of the name, slug or model. */
  query?: string;
  page?: number;
  pageSize?: number;
}

function languageCopy(parts: Map<string, DraftStatus> | undefined, locale: string) {
  const states = [parts?.get(locale), parts?.get(SHARED)].filter((s) => s !== undefined);
  return copyState(states.map((status) => ({ status })));
}

async function languageStatuses(db: Executor, ids: string[]) {
  const map = new Map<string, (LanguageStatus & { name: string })[]>();
  if (ids.length === 0) return map;
  const t = schema.catalogItemsTranslations;
  const rows = await db
    .select({
      itemId: t.entityId,
      locale: t.locale,
      status: t.status,
      name: t.name,
      source: t.source,
      aiReviewedAt: t.aiReviewedAt,
      translatedFrom: t.translatedFrom,
      sourceChangedAt: t.sourceChangedAt,
    })
    .from(t)
    .where(inArray(t.entityId, ids))
    .orderBy(asc(t.locale));
  const copies = await copyStates(db, TYPE, ids);
  const schedules = await scheduleMarks(db, TYPE, ids);
  for (const { source, aiReviewedAt, translatedFrom, sourceChangedAt, ...row } of rows) {
    const copy = languageCopy(copies.get(row.itemId), row.locale);
    const schedule = schedules.get(row.itemId)?.get(row.locale) ?? null;
    const ai = aiStateOf({ source, aiReviewedAt });
    const stale = staleOf({ translatedFrom, sourceChangedAt }) !== null;
    map.set(row.itemId, [...(map.get(row.itemId) ?? []), { ...row, copy, schedule, ai, stale }]);
  }
  return map;
}

function hasSchedule(t: typeof schema.catalogItemsTranslations) {
  const p = schema.publishSchedules;
  return exists(
    sql`(select 1 from ${p} where ${p.entityType} = 'catalog_item' and ${p.entityId} = ${t.entityId} and ${p.locale} = ${t.locale})`,
  );
}

function copyInReview(t: typeof schema.catalogItemsTranslations) {
  const d = schema.drafts;
  return exists(
    sql`(select 1 from ${d} where ${d.entityType} = 'catalog_item' and ${d.entityId} = ${t.entityId} and ${d.locale} in (${t.locale}, '') and ${d.status} = 'in_review')`,
  );
}

const uuidFilter = (value: string | undefined, column: Parameters<typeof eq>[0]) =>
  value === undefined ? undefined : isUuid(value) ? eq(column, value) : sql`false`;

export async function listItems(
  db: Executor,
  filter: ItemFilter,
): Promise<{ items: ItemListItem[]; total: number; page: number; pageSize: number }> {
  const pageSize = Math.min(Math.max(filter.pageSize ?? 50, 1), 200);
  const page = Math.max(filter.page ?? 1, 1);
  const query = filter.query?.trim();
  const t = schema.catalogItemsTranslations;
  const i = schema.catalogItems;
  const shared = and(
    uuidFilter(filter.catalogTypeId, i.catalogTypeId),
    uuidFilter(filter.categoryId, i.categoryId),
  );
  const live = {
    model: i.model,
    categoryId: i.categoryId,
    catalogTypeId: i.catalogTypeId,
    sortOrder: i.sortOrder,
  };

  let rows: Omit<ItemListItem, 'languages' | 'copy' | 'schedule' | 'ai' | 'stale'>[];
  let total: number;
  if (filter.status === 'missing') {
    const where = and(
      notExists(
        db
          .select({ one: sql`1` })
          .from(t)
          .where(and(eq(t.entityId, i.id), eq(t.locale, filter.locale))),
      ),
      query
        ? or(
            containsFolded([i.model], query),
            exists(
              db
                .select({ one: sql`1` })
                .from(t)
                .where(and(eq(t.entityId, i.id), containsFolded([t.name, t.slug], query))),
            ),
          )
        : undefined,
      shared,
    );
    const [n] = await db.select({ n: count() }).from(i).where(where);
    total = n?.n ?? 0;
    const found = await db
      .select({ id: i.id, updatedAt: i.updatedAt, ...live })
      .from(i)
      .where(where)
      .orderBy(desc(i.updatedAt), desc(i.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    rows = found.map((row) => ({
      ...row,
      locale: null,
      name: '',
      slug: null,
      status: null,
      publishedAt: null,
    }));
  } else {
    const where = and(
      eq(t.locale, filter.locale),
      filter.status === 'in_review'
        ? or(eq(t.status, 'in_review'), copyInReview(t))
        : filter.status === 'scheduled'
          ? hasSchedule(t)
          : filter.status
            ? eq(t.status, filter.status)
            : undefined,
      query ? containsFolded([t.name, t.slug, i.model], query) : undefined,
      shared,
    );
    const [n] = await db
      .select({ n: count() })
      .from(t)
      .innerJoin(i, eq(i.id, t.entityId))
      .where(where);
    total = n?.n ?? 0;
    rows = await db
      .select({
        id: i.id,
        locale: t.locale,
        name: t.name,
        slug: t.slug,
        status: t.status,
        publishedAt: t.publishedAt,
        updatedAt: t.updatedAt,
        ...live,
      })
      .from(t)
      .innerJoin(i, eq(i.id, t.entityId))
      .where(where)
      .orderBy(desc(t.updatedAt), desc(t.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
  }
  const languages = await languageStatuses(
    db,
    rows.map((r) => r.id),
  );
  return {
    items: rows.map((row) => {
      const versions = languages.get(row.id) ?? [];
      const own = versions.find((v) => v.locale === row.locale);
      return {
        ...row,
        // An item without this language is shown with the name of another one.
        name: row.locale ? row.name : (versions[0]?.name ?? ''),
        copy: own?.copy ?? null,
        schedule: own?.schedule ?? null,
        ai: own?.ai ?? null,
        stale: own?.stale ?? false,
        languages: versions.map(({ locale, status, copy, schedule, ai, stale }) => ({
          locale,
          status,
          copy,
          schedule,
          ai,
          stale,
        })),
      };
    }),
    total,
    page,
    pageSize,
  };
}

/**
 * An item row, optionally locked. `edit` serialises the edits of one item (FOR NO KEY UPDATE) and
 * lets other items take a key-share lock on it as their related item meanwhile: with FOR UPDATE,
 * two items that list each other would wait for each other when saved at the same moment, and
 * one of the saves would end as a deadlock. Only deleting the item needs `delete` (FOR UPDATE).
 */
async function findItem(
  db: Executor,
  id: string,
  lock?: 'edit' | 'delete',
): Promise<ItemRow | undefined> {
  if (!isUuid(id)) return undefined;
  const query = db.select().from(schema.catalogItems).where(eq(schema.catalogItems.id, id));
  const [row] = lock ? await query.for(lock === 'edit' ? 'no key update' : 'update') : await query;
  return row;
}

export async function getItem(db: Executor, id: string): Promise<ItemSummary> {
  const row = await findItem(db, id);
  if (!row) throw new CatalogError('not_found');
  const t = schema.catalogItemsTranslations;
  const [translations, copies, sharedCopy, schedules] = await allQueries(db, [
    () =>
      db
        .select({
          locale: t.locale,
          status: t.status,
          name: t.name,
          slug: t.slug,
          source: t.source,
          aiReviewedAt: t.aiReviewedAt,
          translatedFrom: t.translatedFrom,
          sourceChangedAt: t.sourceChangedAt,
        })
        .from(t)
        .where(eq(t.entityId, id))
        .orderBy(asc(t.locale)),
    () => copyStates(db, TYPE, [id]),
    () => findCopy(db, TYPE, id, SHARED),
    () => scheduleMarks(db, TYPE, [id]),
  ]);
  return {
    id: row.id,
    catalogTypeId: row.catalogTypeId,
    createdAt: row.createdAt,
    updatedAt: sharedCopy?.updatedAt ?? row.updatedAt,
    ...(sharedCopy ? readShared(sharedCopy.content) : await sharedOf(db, row)),
    sharedCopy: sharedCopy ? { status: sharedCopy.status, updatedAt: sharedCopy.updatedAt } : null,
    translations: translations.map(
      ({ source, aiReviewedAt, translatedFrom, sourceChangedAt, ...v }) => ({
        ...v,
        copy: languageCopy(copies.get(id), v.locale),
        schedule: schedules.get(id)?.get(v.locale) ?? null,
        ai: aiStateOf({ source, aiReviewedAt }),
        stale: staleOf({ translatedFrom, sourceChangedAt }) !== null,
      }),
    ),
  };
}

async function findTranslation(db: Executor, itemId: string, locale: string, lock = false) {
  if (!isUuid(itemId)) return undefined;
  const t = schema.catalogItemsTranslations;
  const query = db
    .select()
    .from(t)
    .where(and(eq(t.entityId, itemId), eq(t.locale, locale)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function getItemTranslation(
  db: Executor,
  itemId: string,
  locale: string,
): Promise<ItemTranslation> {
  const row = await findTranslation(db, itemId, locale);
  if (!row) throw new CatalogError('not_found');
  const copy = await findCopy(db, TYPE, itemId, locale);
  const editorId = copy ? copy.updatedBy : row.updatedBy;
  const [editor] = editorId
    ? await db
        .select({ name: schema.users.displayName })
        .from(schema.users)
        .where(eq(schema.users.id, editorId))
    : [];
  return {
    id: row.id,
    itemId: row.entityId,
    locale: row.locale,
    ...(copy ? readContent(copy.content) : rowContent(row)),
    status: row.status,
    source: row.source,
    aiReview: row.aiReviewedAt
      ? { at: row.aiReviewedAt, by: await reviewerName(db, row.aiReviewedBy) }
      : null,
    stale: staleOf(row),
    publishedAt: row.publishedAt,
    modifiedAt: row.modifiedAt,
    unpublishedAt: row.unpublishedAt,
    updatedAt: copy?.updatedAt ?? row.updatedAt,
    updatedBy: editor?.name ?? null,
    workingCopy: copy
      ? { status: copy.status, createdAt: copy.createdAt, updatedAt: copy.updatedAt }
      : null,
    liveUpdatedAt: row.updatedAt,
    schedule: await scheduleInfo(db, TYPE, itemId, locale),
  };
}

export interface PickedItem {
  id: string;
  /** Name in the requested language, else in another one (`locale` says which). */
  name: string;
  locale: string;
  model: string;
  /** Status in the requested language; null when the item has no version in it. */
  status: ContentStatus | null;
}

/** One language of a catalog item for the Management API: the version and its working copy. */
export interface ItemLanguageVersions {
  locale: string;
  status: ContentStatus;
  source: TextSource;
  /** When the AI text was confirmed as reviewed; null before that and for manual text. */
  aiReviewedAt: Date | null;
  publishedAt: Date | null;
  modifiedAt: Date | null;
  unpublishedAt: Date | null;
  updatedAt: Date;
  content: ItemContent;
  workingCopy: {
    status: DraftStatus;
    createdAt: Date;
    updatedAt: Date;
    content: ItemContent;
  } | null;
  schedule: ScheduleInfo | null;
}

/**
 * A catalog item with its live shared fields and every language as stored, each next to its
 * working copy (docs/adr/0049); null when there is no such item. Reads only.
 */
export async function itemVersions(
  db: Executor,
  id: string,
): Promise<{
  id: string;
  catalogTypeId: string;
  createdAt: Date;
  updatedAt: Date;
  shared: ItemShared;
  sharedWorkingCopy: {
    status: DraftStatus;
    createdAt: Date;
    updatedAt: Date;
    content: ItemShared;
  } | null;
  translations: ItemLanguageVersions[];
} | null> {
  const item = await findItem(db, id);
  if (!item) return null;
  const t = schema.catalogItemsTranslations;
  const rows = await db.select().from(t).where(eq(t.entityId, id)).orderBy(asc(t.locale));
  const sharedCopy = await findCopy(db, TYPE, id, SHARED);
  const translations: ItemLanguageVersions[] = [];
  for (const row of rows) {
    const copy = await findCopy(db, TYPE, id, row.locale);
    translations.push({
      locale: row.locale,
      status: row.status,
      source: row.source,
      aiReviewedAt: row.aiReviewedAt,
      publishedAt: row.publishedAt,
      modifiedAt: row.modifiedAt,
      unpublishedAt: row.unpublishedAt,
      updatedAt: row.updatedAt,
      content: rowContent(row),
      workingCopy: copy
        ? {
            status: copy.status,
            createdAt: copy.createdAt,
            updatedAt: copy.updatedAt,
            content: contentOf(readContent(copy.content)),
          }
        : null,
      schedule: await scheduleInfo(db, TYPE, id, row.locale),
    });
  }
  return {
    id: item.id,
    catalogTypeId: item.catalogTypeId,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    shared: await sharedOf(db, item),
    sharedWorkingCopy: sharedCopy
      ? {
          status: sharedCopy.status,
          createdAt: sharedCopy.createdAt,
          updatedAt: sharedCopy.updatedAt,
          content: readShared(sharedCopy.content),
        }
      : null,
    translations,
  };
}

/**
 * Items for the related-items picker: by IDs (in that order; deleted ones are left out), or
 * the latest ones matching a search, with the name in the given language where there is one.
 */
export async function pickItems(
  db: Executor,
  options: { locale: string; ids?: string[]; query?: string; exceptId?: string; limit?: number },
): Promise<PickedItem[]> {
  const t = schema.catalogItemsTranslations;
  const i = schema.catalogItems;
  const ids = options.ids?.filter(isUuid);
  if (options.ids && ids!.length === 0) return [];
  let itemIds: string[];
  if (ids) {
    itemIds = ids;
  } else {
    const query = options.query?.trim();
    const rows = await db
      .selectDistinct({ id: i.id, createdAt: i.createdAt })
      .from(i)
      .innerJoin(t, eq(t.entityId, i.id))
      .where(
        and(
          query ? containsFolded([t.name, t.slug, i.model], query) : undefined,
          options.exceptId && isUuid(options.exceptId) ? ne(i.id, options.exceptId) : undefined,
        ),
      )
      .orderBy(desc(i.createdAt))
      .limit(Math.min(Math.max(options.limit ?? 50, 1), 100));
    itemIds = rows.map((r) => r.id);
  }
  if (itemIds.length === 0) return [];
  const versions = await db
    .select({ id: t.entityId, locale: t.locale, name: t.name, status: t.status, model: i.model })
    .from(t)
    .innerJoin(i, eq(i.id, t.entityId))
    .where(inArray(t.entityId, itemIds))
    .orderBy(asc(t.locale));
  const byItem = new Map<string, typeof versions>();
  for (const v of versions) byItem.set(v.id, [...(byItem.get(v.id) ?? []), v]);
  return itemIds.flatMap((id) => {
    const list = byItem.get(id) ?? [];
    const own = list.find((v) => v.locale === options.locale);
    const shown = own ?? list[0];
    if (!shown) return [];
    return [
      {
        id,
        name: shown.name,
        locale: shown.locale,
        model: shown.model,
        status: own?.status ?? null,
      },
    ];
  });
}

// ---------------------------------------------------------------------------------------------
// Parsing

const idList = (max: number) =>
  z
    .array(z.uuid())
    .max(max)
    .transform((values) => [...new Set(values)]);

const specValueSchema = z.union([
  z.strictObject({ num: z.number() }),
  // Keys are content languages (checked against the instance's in resolveShared).
  z.strictObject({ text: z.record(z.string().max(LOCALE_MAX_LENGTH), z.string()) }),
  z.strictObject({ options: z.array(z.uuid()) }),
]);

const sharedSchema = z.strictObject({
  categoryId: z.uuid(),
  model: z.string().trim().max(MODEL_MAX_LENGTH),
  brandId: z.uuid().nullable(),
  gallery: idList(MAX_GALLERY),
  downloads: z
    .array(z.strictObject({ mediaId: z.uuid(), title: localized(DOWNLOAD_TITLE_MAX_LENGTH) }))
    .max(MAX_DOWNLOADS)
    .transform((list) =>
      list.filter((d, n) => list.findIndex((x) => x.mediaId === d.mediaId) === n),
    ),
  relatedIds: idList(MAX_RELATED),
  sortOrder,
  defaultBusinessType: z.string().max(40).nullable().default(null),
  specs: z.record(z.uuid(), specValueSchema),
});

const applicationsSchema = z
  .array(z.string().trim().max(APPLICATION_MAX_LENGTH))
  .transform((values) => values.filter(Boolean))
  .pipe(z.array(z.string()).max(MAX_APPLICATIONS));

function parseDescription(value: unknown): RichTextDoc {
  const doc = richTextWithCardsSchema.safeParse(value ?? EMPTY_RICH_TEXT);
  if (!doc.success) throw new CatalogError('invalid', { fields: ['description'] });
  return doc.data;
}

function parseShared(value: unknown): ItemShared {
  const shared = sharedSchema.safeParse(value);
  if (!shared.success) {
    throw new CatalogError('invalid', {
      fields: [
        ...new Set(
          shared.error.issues.map((issue) =>
            issue.path[0] === 'specs' && typeof issue.path[1] === 'string'
              ? `specs.${issue.path[1]}`
              : String(issue.path[0] ?? 'shared'),
          ),
        ),
      ],
    });
  }
  return shared.data;
}

export interface ItemInput {
  name: string;
  slug: string;
  /** Rich text as submitted; see richTextWithCardsSchema. */
  description: unknown;
  applications: string[];
  /** SEO fields as submitted; see seoSchema. */
  seo: unknown;
  /** The shared fields, when the editor changed them; undefined leaves them unchanged. */
  shared?: unknown;
}

interface ParsedItem {
  content: ItemContent;
  shared: ItemShared | undefined;
}

function parseItemInput(input: ItemInput): ParsedItem {
  const checks = fieldChecks();
  const name = checks.attempt(() => requiredText(input.name, 'name', NAME_MAX_LENGTH));
  const description = checks.attempt(() => parseDescription(input.description));
  const applications = applicationsSchema.safeParse(input.applications);
  if (!applications.success) checks.fail('applications');
  const seo = checks.attempt(() => parseSeo(input.seo));
  const shared =
    input.shared === undefined ? undefined : checks.attempt(() => parseShared(input.shared));
  if (!isSlug(input.slug)) checks.fail('slug');
  checks.throwIfFailed();
  return {
    content: {
      name: name!,
      slug: input.slug,
      description: description!,
      applications: applications.data!,
      seo: seo!,
    },
    shared,
  };
}

function contentMediaUses(content: Pick<ItemContent, 'seo' | 'description'>): MediaUse[] {
  return [
    ...richTextMedia(content.description).map((mediaId) => ({
      ref: { mediaId, field: 'description', kind: 'image' as const },
      formField: 'description',
    })),
    ...ogImageUse(content.seo.ogImage),
  ];
}

/**
 * The first gallery image is the main image and the OG image of every language without its own
 * (as a post's cover, chapter 6), so it gets the purpose `og`.
 */
function sharedMediaUses(shared: Pick<ItemShared, 'gallery' | 'downloads'>): MediaUse[] {
  return [
    ...shared.gallery.map((mediaId, index) => ({
      ref: {
        mediaId,
        field: 'gallery',
        kind: 'image' as const,
        ...(index === 0 && { purpose: 'og' as const }),
      },
      formField: 'gallery',
    })),
    ...shared.downloads.map((d) => ({
      ref: { mediaId: d.mediaId, field: 'downloads' },
      formField: 'downloads',
    })),
  ];
}

// ---------------------------------------------------------------------------------------------
// The shared fields against the dictionaries

interface ResolveOptions {
  /** The item itself, which cannot be its own related item. */
  itemId?: string | undefined;
  /** The shared fields as edited before; null for a new item. */
  previous: ItemShared | null;
  /**
   * Strict (a save from the editor): what does not exist or does not fit fails its field.
   * Otherwise (publishing, rollback, copying) a brand, related item, spec or option that is gone
   * is left out; the category must always exist.
   */
  strict: boolean;
  setup: CatalogSetup;
}

interface Resolved {
  shared: ItemShared;
  catalogTypeId: string;
  /** Keys of the chosen options, stored with the live values. */
  optionKeys: Map<string, string>;
}

function fitsNumber(value: number): boolean {
  return Number.isFinite(value) && Number(value.toPrecision(SPEC_NUMBER_DIGITS)) === value;
}

/**
 * Checks shared fields against the category, the brand dictionary, the other items and the spec
 * dictionary, and locks what they point at until the transaction ends. Spec values: those of
 * specs that apply to the category are validated and replace the previous ones; values of specs
 * that do not apply are taken over from `previous` unchanged (docs/adr/0037), submitted ones
 * for such specs are ignored.
 */
async function resolveShared(
  tx: Executor,
  submitted: ItemShared,
  options: ResolveOptions,
): Promise<Resolved> {
  const { previous, strict, setup } = options;
  const failed: string[] = [];

  const c = schema.categories;
  const [category] = await tx
    .select({ id: c.id, catalogTypeId: c.catalogTypeId, enabled: schema.catalogTypes.enabled })
    .from(c)
    .innerJoin(schema.catalogTypes, eq(schema.catalogTypes.id, c.catalogTypeId))
    .where(eq(c.id, submitted.categoryId))
    .for('key share', { of: c });
  if (!category) throw new CatalogError('invalid', { fields: ['categoryId'] });
  // A switched-off type takes no new items; those it has stay where they are.
  if (strict && !category.enabled && previous?.categoryId !== category.id) {
    throw new CatalogError('invalid', { fields: ['categoryId'] });
  }

  // The form has no brand field while the dictionary is off: the stored brand is kept.
  let brandId = setup.brandsEnabled || !strict ? submitted.brandId : (previous?.brandId ?? null);
  if (brandId) {
    const [brand] = await tx
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId))
      .for('key share');
    if (!brand) {
      if (strict && setup.brandsEnabled) failed.push('brandId');
      brandId = null;
    }
  }

  let relatedIds = submitted.relatedIds.filter((id) => id !== options.itemId);
  if (relatedIds.length > 0) {
    const rows = await tx
      .select({ id: schema.catalogItems.id })
      .from(schema.catalogItems)
      .where(inArray(schema.catalogItems.id, relatedIds))
      .for('key share');
    const found = new Set(rows.map((r) => r.id));
    if (strict && found.size !== relatedIds.length) failed.push('relatedIds');
    relatedIds = relatedIds.filter((id) => found.has(id));
  }

  let { defaultBusinessType } = submitted;
  if (defaultBusinessType !== null) {
    const type = setup.businessTypes.find((entry) => entry.key === defaultBusinessType);
    // One that was switched off stays until another is chosen; a removed one is left out.
    if (strict && !type?.enabled && previous?.defaultBusinessType !== defaultBusinessType) {
      failed.push('defaultBusinessType');
    }
    if (!type) defaultBusinessType = null;
  }

  // Spec values.
  const applicable = await applicableSpecIds(tx, category);
  const candidates: Record<string, SpecValue> = {};
  for (const [id, value] of Object.entries(previous?.specs ?? {})) {
    if (!applicable.has(id)) candidates[id] = value;
  }
  for (const [id, value] of Object.entries(submitted.specs)) {
    if (applicable.has(id)) candidates[id] = value;
  }
  const specIds = Object.keys(candidates);
  const d = schema.specDefinitions;
  const o = schema.specOptions;
  const definitions =
    specIds.length > 0
      ? await tx
          .select({ id: d.id, type: d.type, multiple: d.multiple })
          .from(d)
          .where(inArray(d.id, specIds))
          .for('key share')
      : [];
  const chosen = Object.values(candidates).flatMap((v) => ('options' in v ? v.options : []));
  const optionRows =
    chosen.length > 0
      ? await tx
          .select({ id: o.id, specId: o.specId, key: o.key })
          .from(o)
          .where(inArray(o.id, chosen))
          .for('key share')
      : [];
  const optionOf = new Map(optionRows.map((row) => [row.id, row]));
  const languages = setup.languages.map((l) => l.code);
  const specs: Record<string, SpecValue> = {};
  const optionKeys = new Map<string, string>();
  for (const definition of definitions) {
    const value = candidates[definition.id]!;
    const checked = applicable.has(definition.id);
    const fail = () => {
      if (strict && checked) failed.push(`specs.${definition.id}`);
    };
    if (definition.type === 'number') {
      if (!('num' in value) || !fitsNumber(value.num)) fail();
      else specs[definition.id] = { num: value.num };
    } else if (definition.type === 'text') {
      if (!('text' in value)) {
        fail();
        continue;
      }
      const texts: Localized = {};
      for (const [code, raw] of Object.entries(value.text)) {
        const text = raw.trim();
        // An editor's save only brings texts of the content languages; stored ones (a working
        // copy, a snapshot, the item a copy is made from) may still hold removed languages.
        if (strict && checked && !languages.includes(code)) fail();
        else if (text.length > SPEC_TEXT_MAX_LENGTH) fail();
        else if (text) texts[code] = text;
      }
      // Texts of languages the form does not show (removed content languages) are kept.
      const before = previous?.specs[definition.id];
      const merged = checked
        ? mergeLocalized(before && 'text' in before ? before.text : {}, texts, languages)
        : texts;
      if (Object.keys(merged).length > 0) specs[definition.id] = { text: merged };
    } else {
      if (!('options' in value)) {
        fail();
        continue;
      }
      let ids = [...new Set(value.options)];
      const known = ids.filter((id) => optionOf.get(id)?.specId === definition.id);
      if (known.length !== ids.length) fail();
      ids = known.sort();
      if (!definition.multiple && ids.length > 1) {
        fail();
        ids = ids.slice(0, 1);
      }
      if (ids.length > 0) {
        specs[definition.id] = { options: ids };
        for (const id of ids) optionKeys.set(id, optionOf.get(id)!.key);
      }
    }
  }
  if (failed.length > 0) throw new CatalogError('invalid', { fields: [...new Set(failed)] });
  return {
    shared: {
      categoryId: category.id,
      model: submitted.model,
      brandId,
      gallery: submitted.gallery,
      downloads: submitted.downloads,
      relatedIds,
      sortOrder: submitted.sortOrder,
      defaultBusinessType,
      specs,
    },
    catalogTypeId: category.catalogTypeId,
    optionKeys,
  };
}

/**
 * Writes the shared fields of an item: its row, the relations, the spec values and the media
 * usages. Callers hold the item's row lock and pass fields that went through resolveShared in
 * the same transaction.
 */
async function writeShared(tx: Executor, itemId: string, resolved: Resolved): Promise<void> {
  const { shared } = resolved;
  await tx
    .update(schema.catalogItems)
    .set({
      categoryId: shared.categoryId,
      catalogTypeId: resolved.catalogTypeId,
      model: shared.model,
      brandId: shared.brandId,
      gallery: shared.gallery,
      downloads: shared.downloads,
      sortOrder: shared.sortOrder,
      defaultBusinessType: shared.defaultBusinessType,
      updatedAt: sql`now()`,
    })
    .where(eq(schema.catalogItems.id, itemId));
  const rel = schema.catalogItemRelations;
  await tx.delete(rel).where(eq(rel.itemId, itemId));
  if (shared.relatedIds.length > 0) {
    await tx
      .insert(rel)
      .values(shared.relatedIds.map((relatedId, n) => ({ itemId, relatedId, sortOrder: n })));
  }
  const v = schema.catalogItemSpecs;
  await tx.delete(v).where(eq(v.itemId, itemId));
  type ValueRow = typeof v.$inferInsert;
  const rows = Object.entries(shared.specs).flatMap(([specId, value]): ValueRow[] => {
    if ('num' in value) return [{ itemId, specId, numValue: String(value.num) }];
    if ('text' in value) {
      return Object.entries(value.text).map(([locale, textValue]) => ({
        itemId,
        specId,
        locale,
        textValue,
      }));
    }
    return value.options.map((optionId) => ({
      itemId,
      specId,
      optionId,
      textValue: resolved.optionKeys.get(optionId)!,
    }));
  });
  if (rows.length > 0) await tx.insert(v).values(rows);
  await writeUsages(tx, target(itemId, SHARED), sharedMediaUses(shared));
}

/** Writes the content of one language. Callers hold the row lock and validated the content. */
async function writeContent(
  tx: Executor,
  translationId: string,
  content: ItemContent,
  actor: Actor,
  statusChange?: StatusAction,
): Promise<void> {
  const t = schema.catalogItemsTranslations;
  await tx
    .update(t)
    .set({
      name: content.name,
      slug: content.slug,
      description: content.description,
      descriptionText: richTextPlain(content.description),
      applications: content.applications,
      seo: content.seo,
      updatedBy: actor.id,
      updatedAt: sql`now()`,
      ...(statusChange === 'publish' && {
        // The first publication sets the date; later ones keep it.
        publishedAt: sql`coalesce(${t.publishedAt}, now())`,
        modifiedAt: sql`now()`,
      }),
      ...(statusChange && { status: TRANSITIONS[statusChange].to }),
      ...(statusChange === 'unpublish' && { unpublishedAt: sql`now()` }),
    })
    .where(eq(t.id, translationId));
}

// ---------------------------------------------------------------------------------------------
// Creating

export interface NewItem {
  locale: string;
  name: string;
  slug: string;
  categoryId: string;
}

const emptyShared = (categoryId: string): ItemShared => ({
  categoryId,
  model: '',
  brandId: null,
  gallery: [],
  downloads: [],
  relatedIds: [],
  sortOrder: 0,
  defaultBusinessType: null,
  specs: {},
});

/** Creates an item in a category with its first language version, as a draft. */
export async function createItem(ctx: MediaContext, input: NewItem, actor: Actor): Promise<string> {
  const checks = fieldChecks();
  const name = checks.attempt(() => requiredText(input.name, 'name', NAME_MAX_LENGTH));
  if (!isUuid(input.categoryId)) checks.fail('categoryId');
  if (!isSlug(input.slug)) checks.fail('slug');
  checks.throwIfFailed();
  try {
    return await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      await checkItemSlug(tx, input.locale, input.slug);
      const setup = await catalogSetup(tx);
      const resolved = await resolveShared(tx, emptyShared(input.categoryId), {
        previous: null,
        strict: true,
        setup,
      });
      const [item] = await tx
        .insert(schema.catalogItems)
        .values({
          categoryId: resolved.shared.categoryId,
          catalogTypeId: resolved.catalogTypeId,
          createdBy: actor.id,
        })
        .returning({ id: schema.catalogItems.id });
      const id = item!.id;
      await tx.insert(schema.catalogItemsTranslations).values({
        entityId: id,
        locale: input.locale,
        slug: input.slug,
        name: name!,
        description: EMPTY_RICH_TEXT,
        seo: emptySeo(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      await audit(tx, {
        action: 'catalog.item_create',
        actorId: actor.id,
        targetType: TYPE,
        targetId: id,
        details: { locale: input.locale, slug: input.slug, categoryId: input.categoryId },
        ip: actor.ip,
      });
      return id;
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return itemUniqueRace(error);
  }
}

export interface NewTranslation {
  locale: string;
  name: string;
  slug: string;
  /** Copies the description and applications of that language to start from. */
  copyFrom?: string | undefined;
}

/** Adds a language version to an item, as a draft. */
export async function createItemTranslation(
  ctx: MediaContext,
  itemId: string,
  input: NewTranslation,
  actor: Actor,
): Promise<void> {
  const checks = fieldChecks();
  const name = checks.attempt(() => requiredText(input.name, 'name', NAME_MAX_LENGTH));
  if (!isSlug(input.slug)) checks.fail('slug');
  checks.throwIfFailed();
  await getItem(ctx.db, itemId);
  let copied: Pick<ItemContent, 'description' | 'applications'> = {
    description: EMPTY_RICH_TEXT,
    applications: [],
  };
  let unreviewed = false;
  if (input.copyFrom) {
    // The version its editor shows: the working copy when there is one.
    const source = await getItemTranslation(ctx.db, itemId, input.copyFrom).catch(
      (error: unknown) => {
        if (error instanceof CatalogError) {
          throw new CatalogError('invalid', { fields: ['copyFrom'] });
        }
        throw error;
      },
    );
    copied = {
      description: parseDescription(source.description),
      applications: source.applications,
    };
    // A copy of an AI draft nobody reviewed is one itself: copying is no way around the review.
    unreviewed = source.source === 'ai' && source.aiReview === null;
  }
  const uses = contentMediaUses({ description: copied.description, seo: emptySeo() });
  await prepareMedia(ctx, uses);
  try {
    await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      if (!(await findItem(tx, itemId, 'edit'))) throw new CatalogError('not_found');
      if (await findTranslation(tx, itemId, input.locale)) {
        throw new CatalogError('translation_exists', { fields: ['locale'] });
      }
      await checkItemSlug(tx, input.locale, input.slug, itemId);
      await tx.insert(schema.catalogItemsTranslations).values({
        entityId: itemId,
        locale: input.locale,
        slug: input.slug,
        name: name!,
        ...copied,
        descriptionText: richTextPlain(copied.description),
        seo: emptySeo(),
        ...(unreviewed && { source: 'ai' as const }),
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      await writeUsages(tx, target(itemId, input.locale), uses);
      await audit(tx, {
        action: 'catalog.item_translation_create',
        actorId: actor.id,
        targetType: TYPE,
        targetId: itemId,
        details: {
          locale: input.locale,
          slug: input.slug,
          ...(input.copyFrom && { copyFrom: input.copyFrom }),
        },
        ip: actor.ip,
      });
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    itemUniqueRace(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Saving and publishing

export interface SaveOptions {
  /** `updatedAt` of the language the editor opened (ISO 8601); a mismatch is `edit_conflict`. */
  version?: string | undefined;
  /** `updatedAt` of the shared fields the editor opened (ItemSummary), checked the same way. */
  sharedVersion?: string | undefined;
  /** A status change in the same transaction, e.g. save and publish. */
  status?: StatusAction | undefined;
  /** The other published languages the shared changes may reach (see publishItem). */
  confirmShared?: readonly string[] | 'all' | undefined;
  /** Schedules the language's publication in the same transaction (docs/adr/0021). */
  schedule?: { at: Date; queue: PublishQueue } | undefined;
}

export interface SaveResult {
  status: ContentStatus;
  /** Whether the language's content went into its working copy (it is or was live). */
  workingCopy: boolean;
  slugChanged: boolean;
  scheduledAt?: Date;
}

interface ItemState {
  /** The item row (live shared fields), locked. */
  item: ItemRow;
  sharedCopy: CopyRow | undefined;
}

interface LanguageState {
  row: TranslationRow;
  copy: CopyRow | undefined;
}

/** Locks an item's shared fields: the item row, then their working copy. */
async function lockItem(tx: Executor, itemId: string): Promise<ItemState> {
  const item = await findItem(tx, itemId, 'edit');
  if (!item) throw new CatalogError('not_found');
  return { item, sharedCopy: await findCopy(tx, TYPE, itemId, SHARED, true) };
}

/** Locks a language: its translation row, then its working copy. Lock the item first. */
async function lockLanguage(tx: Executor, itemId: string, locale: string): Promise<LanguageState> {
  const row = await findTranslation(tx, itemId, locale, true);
  if (!row) throw new CatalogError('not_found');
  return { row, copy: await findCopy(tx, TYPE, itemId, locale, true) };
}

const versionOf = (copy: CopyRow | undefined, own: Date) => (copy?.updatedAt ?? own).toISOString();

async function publishedLocales(tx: Executor, itemId: string): Promise<string[]> {
  const t = schema.catalogItemsTranslations;
  const rows = await tx
    .select({ locale: t.locale })
    .from(t)
    .where(and(eq(t.entityId, itemId), eq(t.status, 'published')))
    .orderBy(asc(t.locale));
  return rows.map((r) => r.locale);
}

type Entry = {
  action: 'catalog.item_update' | 'catalog.item_rollback';
  details?: Record<string, unknown>;
};

/**
 * Stores edited content of a language and, when given, the shared fields. A live language (or
 * one with a working copy) keeps its content and gets the edit in its working copy; the shared
 * fields do the same while any language is live (or they have a working copy). Content equal to
 * what is stored removes the working copy: nothing is left to publish.
 */
async function storeItem(
  tx: Executor,
  itemId: string,
  locale: string,
  states: { item: ItemState; language: LanguageState },
  parsed: ParsedItem,
  uses: readonly MediaUse[],
  actor: Actor,
  options: { sharedVersion?: string | undefined },
  entry: Entry,
): Promise<{ workingCopy: boolean; slugChanged: boolean }> {
  const { item, sharedCopy } = states.item;
  const { row, copy } = states.language;
  const { content } = parsed;

  // Shared fields: changed compared with what the editor opened?
  const liveShared = await sharedOf(tx, item);
  const editedShared = sharedCopy ? readShared(sharedCopy.content) : liveShared;
  const resolved = parsed.shared
    ? await resolveShared(tx, parsed.shared, {
        itemId,
        previous: editedShared,
        strict: entry.action === 'catalog.item_update',
        setup: await catalogSetup(tx),
      })
    : undefined;
  const sharedFields = resolved ? changedFields({ ...editedShared }, { ...resolved.shared }) : [];
  if (
    sharedFields.length > 0 &&
    options.sharedVersion &&
    versionOf(sharedCopy, item.updatedAt) !== options.sharedVersion
  ) {
    throw new CatalogError('edit_conflict');
  }

  // The language's own fields. Items that the description shows as cards must exist.
  const cards = await missingCatalogItems(tx, richTextCatalogItems(content.description));
  if (cards.size > 0) throw new CatalogError('invalid', { fields: ['description'] });
  const own = rowContent(row);
  const before = copy ? readContent(copy.content) : own;
  if (content.slug !== row.slug) await checkItemSlug(tx, locale, content.slug, itemId);
  const intoCopy = row.status === 'published' || copy !== undefined;
  const contentFields = changedFields({ ...before }, { ...content });
  if (intoCopy) {
    if (!sameJson(content, own)) await writeCopy(tx, TYPE, itemId, locale, content, actor);
    else if (copy) {
      await removeCopies(tx, TYPE, itemId, [locale]);
      // Back to what the language itself says: AI text of the working copy went with it.
      await restoreAiText(tx, TYPE, itemId, locale);
    }
    await writeUsages(tx, target(itemId, locale), unionUses(contentMediaUses(own), uses));
  } else {
    await writeContent(tx, row.id, content, actor);
    await writeUsages(tx, target(itemId, locale), uses);
  }

  if (resolved && sharedFields.length > 0) {
    const live = await publishedLocales(tx, itemId);
    if (live.length > 0 || sharedCopy) {
      if (!sameJson(resolved.shared, liveShared)) {
        await writeCopy(tx, TYPE, itemId, SHARED, resolved.shared, actor);
      } else if (sharedCopy) {
        await removeCopies(tx, TYPE, itemId, [SHARED]);
      }
      await writeUsages(
        tx,
        target(itemId, SHARED),
        unionUses(sharedMediaUses(liveShared), sharedMediaUses(resolved.shared)),
      );
    } else {
      await writeShared(tx, itemId, resolved);
    }
  }

  const fields = [...contentFields, ...sharedFields];
  if (fields.length > 0 || entry.action === 'catalog.item_rollback') {
    await audit(tx, {
      action: entry.action,
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, fields, workingCopy: intoCopy, ...entry.details },
      ip: actor.ip,
    });
  }
  return { workingCopy: intoCopy, slugChanged: content.slug !== before.slug };
}

async function auditUnschedule(
  tx: Executor,
  itemId: string,
  locale: string,
  removed: { publishAt: Date } | undefined,
  reason: 'cancelled' | 'published' | 'unpublished' | 'discarded',
  actor: Actor,
): Promise<void> {
  if (!removed) return;
  await audit(tx, {
    action: 'catalog.item_unschedule',
    actorId: actor.id,
    targetType: TYPE,
    targetId: itemId,
    details: { locale, at: removed.publishAt.toISOString(), reason },
    ip: actor.ip,
  });
}

/**
 * What publishing a locked language would do to the shared fields: the working copy checked
 * against the dictionaries as they are now (what is gone is left out), whether it differs from
 * the live fields, and the other published languages it would reach. Without all of those in
 * `confirmShared`, `shared_confirm` names them (chapter 6: "影响其他已发布语言时先提示").
 */
async function sharedReach(
  tx: Executor,
  itemId: string,
  locale: string,
  state: ItemState,
  confirmShared: readonly string[] | 'all' | undefined,
): Promise<{
  liveShared: ItemShared;
  resolved: Resolved | undefined;
  shared: ItemShared;
  changed: boolean;
  others: string[];
}> {
  const liveShared = await sharedOf(tx, state.item);
  let resolved: Resolved | undefined;
  if (state.sharedCopy) {
    const stored = readShared(state.sharedCopy.content);
    resolved = await resolveShared(tx, stored, {
      itemId,
      previous: stored,
      strict: false,
      setup: await catalogSetup(tx),
    });
  }
  const shared = resolved?.shared ?? liveShared;
  const changed = !sameJson(shared, liveShared);
  const others = (await publishedLocales(tx, itemId)).filter((l) => l !== locale);
  if (changed && others.length > 0 && confirmShared !== 'all') {
    if (!others.every((l) => confirmShared?.includes(l))) {
      throw new CatalogError('shared_confirm', { locales: others });
    }
  }
  return { liveShared, resolved, shared, changed, others };
}

/**
 * An item's address is `/{locale}/{type}/{category}/{slug}` (chapter 16), so a language can only
 * be live while the item's category exists in it (chapter 8; docs/adr/0038). Checks the category
 * the publication of `locale` would leave the item in: for that language, and for the other
 * published ones when the publication moves the item into another category. The category row is
 * locked, so a language version of it cannot be deleted meanwhile (deleteCategoryTranslation).
 */
async function requireCategoryLanguages(
  tx: Executor,
  locale: string,
  reach: { liveShared: ItemShared; shared: ItemShared; others: string[] },
): Promise<void> {
  const c = schema.categories;
  const t = schema.categoriesTranslations;
  const { categoryId } = reach.shared;
  await tx.select({ id: c.id }).from(c).where(eq(c.id, categoryId)).for('key share');
  const rows = await tx.select({ locale: t.locale }).from(t).where(eq(t.entityId, categoryId));
  const has = new Set(rows.map((row) => row.locale));
  const moved = categoryId !== reach.liveShared.categoryId;
  const needed = moved ? [locale, ...reach.others] : [locale];
  const missing = needed.filter((code) => !has.has(code)).sort();
  if (missing.length > 0) {
    throw new CatalogError('category_language', { fields: ['categoryId'], locales: missing });
  }
}

/**
 * The review of AI text (chapter 14, "审核"; docs/adr/0078): a language whose text an AI wrote
 * — a translation — goes live only after someone who may publish confirmed having reviewed
 * it. Checked where a language is published and where its publication is scheduled:
 * `publishLocked` is the one publish path, so the publish buttons, save-and-publish and a
 * scheduled publication at its time all pass here, whether the ai module is on or off.
 */
function requireReviewed(row: TranslationRow): void {
  if (aiStateOf(row) === 'draft') throw new CatalogError('ai_unreviewed');
}

/**
 * Publishes a locked language: its working copy (or the version itself when it is not live)
 * together with the shared fields' working copy. What must still hold is checked again (slug,
 * category, brand, related items, specs and options, media); then the content goes live, the
 * working copies are removed and a snapshot is stored. The category must exist in the language
 * (`category_language`). This is the one publish path of catalog
 * items (docs/adr/0037): by hand, and at the time of a scheduled publication, whose `claim`
 * must still be current (docs/adr/0021).
 *
 * The item's addresses are compared before and after (docs/adr/0039): a new slug moves this
 * language's, another category those of every published language, and each move gets a 301. A
 * language that was offline starts at the last address it had live.
 */
async function publishLocked(
  tx: Executor,
  itemId: string,
  locale: string,
  states: { item: ItemState; language: LanguageState },
  actor: Actor,
  confirmShared: readonly string[] | 'all' | undefined,
  claim?: ScheduleClaim,
): Promise<{ revisionId: string; slugChanged: boolean }> {
  const { sharedCopy } = states.item;
  const { row, copy } = states.language;
  const part = { type: TYPE, id: itemId, locale };
  // A stale job stops here, before anything else is checked or recorded.
  const scheduled = claim ? await claimSchedule(tx, part, claim) : undefined;
  requireReviewed(row);
  if (!copy && !sharedCopy && row.status === 'published') throw new CatalogError('no_changes');

  const {
    liveShared,
    resolved,
    shared,
    changed: sharedChanged,
    others,
  } = await sharedReach(tx, itemId, locale, states.item, confirmShared);
  await requireCategoryLanguages(tx, locale, { liveShared, shared, others });

  const own = rowContent(row);
  const content = copy ? readContent(copy.content) : own;
  if (content.slug !== row.slug) {
    await checkItemSlug(tx, locale, content.slug, itemId, { copies: false });
  }
  const previous = await latestRevision(tx, TYPE, itemId, locale);
  const liveSlug = row.status === 'published' ? row.slug : (previous?.slug ?? null);
  const ref = { type: 'catalogItem' as const, id: itemId };
  const webhook = await trackContent(tx, ref);
  const addresses = await addressesBefore(tx, ref, locale);

  if (sharedCopy) {
    if (sharedChanged && resolved) await writeShared(tx, itemId, resolved);
    else await writeUsages(tx, target(itemId, SHARED), sharedMediaUses(liveShared));
    await removeCopies(tx, TYPE, itemId, [SHARED]);
  }
  await writeContent(tx, row.id, content, actor, 'publish');
  await writeUsages(tx, target(itemId, locale), contentMediaUses(content));
  if (copy) await removeCopies(tx, TYPE, itemId, [locale]);
  await forgetAiBefore(tx, TYPE, itemId, locale);
  // AI translations made from this language out of other text may be out of date now.
  await noteSourcePublished(tx, TYPE, itemId, locale, content);
  if (sharedChanged && others.length > 0) {
    // Their live content changed with the shared fields (dateModified).
    const t = schema.catalogItemsTranslations;
    await tx
      .update(t)
      .set({ modifiedAt: sql`now()` })
      .where(and(eq(t.entityId, itemId), inArray(t.locale, others)));
  }
  const revisionId = await addRevision(tx, TYPE, itemId, locale, { content, shared }, actor.id);
  await audit(tx, {
    action: 'catalog.item_publish',
    actorId: actor.id,
    targetType: TYPE,
    targetId: itemId,
    details: {
      locale,
      from: row.status,
      to: 'published',
      workingCopy: copy !== undefined || sharedCopy !== undefined,
      revisionId,
      ...(sharedChanged && { shared: true, locales: others }),
      ...(scheduled && { scheduled: { id: scheduled.id, at: scheduled.publishAt.toISOString() } }),
    },
    ip: actor.ip,
  });
  if (!claim) {
    const removed = await removeSchedule(tx, TYPE, itemId, locale);
    await auditUnschedule(tx, itemId, locale, removed, 'published', actor);
  }
  const slugChanged = liveSlug !== null && liveSlug !== content.slug;
  if (slugChanged) {
    await audit(tx, {
      action: 'catalog.slug_change',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, from: liveSlug, to: content.slug, published: true },
      ip: actor.ip,
    });
  }
  // Live addresses that moved, with the slug or with the category, and the last one of a
  // language that was offline get a 301; no redirect entry starts at a live address
  // (docs/adr/0023, 0041).
  await recordPublication(tx, ref, locale, addresses, actor);
  // Its addresses in every language and the pages of its category and type, before and after,
  // and the move of every language's address (docs/adr/0022).
  await webhook?.emit('content.published', { locale, moved: true });
  return { revisionId, slugChanged };
}

/** Applies a status action to a language, through its working copy when it has one. */
async function applyAction(
  tx: Executor,
  itemId: string,
  locale: string,
  action: StatusAction,
  actor: Actor,
  confirmShared: readonly string[] | 'all' | undefined,
): Promise<ContentStatus> {
  const item = await lockItem(tx, itemId);
  const language = await lockLanguage(tx, itemId, locale);
  if (action === 'publish') {
    await publishLocked(tx, itemId, locale, { item, language }, actor, confirmShared);
    return 'published';
  }
  const { row, copy } = language;
  const parts = [copy, item.sharedCopy].filter((p) => p !== undefined);
  if (!canAct(row.status, copyState(parts), action)) throw new CatalogError('invalid_status');
  if (parts.length > 0 && (action === 'submit' || action === 'withdraw')) {
    const to = action === 'submit' ? 'in_review' : 'draft';
    await setCopyStatus(
      tx,
      parts.map((p) => p.id),
      to,
      actor,
    );
    await audit(tx, {
      action: 'catalog.item_status',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, from: copyState(parts), to, workingCopy: true },
      ip: actor.ip,
    });
    return row.status;
  }
  const t = schema.catalogItemsTranslations;
  const to = TRANSITIONS[action].to;
  const webhook =
    action === 'unpublish' ? await trackContent(tx, { type: 'catalogItem', id: itemId }) : null;
  if (action === 'unpublish') await keepAddress(tx, { type: 'catalogItem', id: itemId }, locale);
  await tx
    .update(t)
    .set({
      status: to,
      updatedBy: actor.id,
      updatedAt: sql`now()`,
      ...(action === 'unpublish' && { unpublishedAt: sql`now()` }),
    })
    .where(eq(t.id, row.id));
  await audit(tx, {
    action: to === 'unpublished' ? 'catalog.item_unpublish' : 'catalog.item_status',
    actorId: actor.id,
    targetType: TYPE,
    targetId: itemId,
    details: { locale, from: row.status, to },
    ip: actor.ip,
  });
  await webhook?.emit('content.unpublished', { locale });
  if (action === 'unpublish') {
    // Taking a language offline is a decision of its own: it must not come back at the time of
    // a publication scheduled before (docs/adr/0021).
    const removed = await removeSchedule(tx, TYPE, itemId, locale);
    await auditUnschedule(tx, itemId, locale, removed, 'unpublished', actor);
  }
  return to;
}

/** Schedules the publication of a language (docs/adr/0021); returns the job made stale. */
async function scheduleLocked(
  tx: Executor,
  itemId: string,
  locale: string,
  schedule: { at: Date; queue: PublishQueue },
  actor: Actor,
  confirmShared: readonly string[] | 'all' | undefined,
): Promise<string | undefined> {
  const item = await lockItem(tx, itemId);
  const { row, copy } = await lockLanguage(tx, itemId, locale);
  requireReviewed(row);
  const parts = [copy, item.sharedCopy].filter((p) => p !== undefined);
  if (!canAct(row.status, copyState(parts), 'publish')) throw new CatalogError('no_changes');
  const reach = await sharedReach(tx, itemId, locale, item, confirmShared);
  // Told now rather than by a failed publication at the time; checked again then.
  await requireCategoryLanguages(tx, locale, reach);
  const { changed, others } = reach;
  const confirmed = changed ? others : [];
  const { previous } = await writeSchedule(
    tx,
    schedule.queue,
    { type: TYPE, id: itemId, locale },
    schedule.at,
    actor,
    { confirmShared: confirmed },
  );
  await audit(tx, {
    action: 'catalog.item_schedule',
    actorId: actor.id,
    targetType: TYPE,
    targetId: itemId,
    details: {
      locale,
      at: schedule.at.toISOString(),
      ...(previous && { previousAt: previous.publishAt.toISOString() }),
      ...(confirmed.length > 0 && { confirmShared: confirmed }),
    },
    ip: actor.ip,
  });
  return previous?.jobId;
}

async function saveItemContent(
  ctx: MediaContext,
  itemId: string,
  locale: string,
  parsed: ParsedItem,
  actor: Actor,
  options: SaveOptions,
  entry: Entry,
): Promise<SaveResult> {
  const { schedule } = options;
  if (schedule && !schedulable(schedule.at)) {
    throw new CatalogError('schedule_past', { fields: ['scheduleAt'] });
  }
  const uses = contentMediaUses(parsed.content);
  await prepareMedia(ctx, [...(parsed.shared ? sharedMediaUses(parsed.shared) : []), ...uses]);
  let stale: string | undefined;
  let result: SaveResult;
  try {
    result = await ctx.db.transaction(async (tx) => {
      const item = await lockItem(tx, itemId);
      const language = await lockLanguage(tx, itemId, locale);
      if (options.version && versionOf(language.copy, language.row.updatedAt) !== options.version) {
        throw new CatalogError('edit_conflict');
      }
      const stored = await storeItem(
        tx,
        itemId,
        locale,
        { item, language },
        parsed,
        uses,
        actor,
        options,
        entry,
      );
      const status = options.status
        ? await applyAction(tx, itemId, locale, options.status, actor, options.confirmShared)
        : language.row.status;
      if (schedule) {
        stale = await scheduleLocked(tx, itemId, locale, schedule, actor, options.confirmShared);
      }
      return { status, ...stored, ...(schedule && { scheduledAt: schedule.at }) };
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return itemUniqueRace(error);
  }
  if (schedule) await cancelStaleJobs(schedule.queue, [stale], warn);
  return result;
}

/**
 * Saves the content of one language, optionally the shared fields and a status change. Live
 * content keeps its live version: the save goes into the working copy, which is published later
 * (docs/adr/0020).
 */
export async function saveItem(
  ctx: MediaContext,
  itemId: string,
  locale: string,
  input: ItemInput,
  actor: Actor,
  options: SaveOptions = {},
): Promise<SaveResult> {
  await getItemTranslation(ctx.db, itemId, locale);
  return saveItemContent(ctx, itemId, locale, parseItemInput(input), actor, options, {
    action: 'catalog.item_update',
  });
}

/** Changes the status of one language without saving content. */
export async function changeItemStatus(
  db: Database,
  itemId: string,
  locale: string,
  action: StatusAction,
  actor: Actor,
  options: { confirmShared?: readonly string[] | 'all' } = {},
): Promise<ContentStatus> {
  try {
    return await db.transaction((tx) =>
      applyAction(tx, itemId, locale, action, actor, options.confirmShared),
    );
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return itemUniqueRace(error);
  }
}

/**
 * Publishes one language from its working copy (or the version itself when it is not live),
 * with the shared fields' working copy. The editor's publish buttons and scheduled publishing
 * both end here: a scheduled run passes its `schedule` claim, and a stale one throws
 * StaleSchedule without publishing anything. `confirmShared` lists the other published
 * languages the shared changes may reach (`'all'`: whichever they are).
 */
export async function publishItem(
  db: Database,
  itemId: string,
  locale: string,
  actor: Actor,
  options: { confirmShared?: readonly string[] | 'all'; schedule?: ScheduleClaim } = {},
): Promise<{ revisionId: string }> {
  try {
    return await db.transaction(async (tx) => {
      const item = await lockItem(tx, itemId);
      const language = await lockLanguage(tx, itemId, locale);
      const { revisionId } = await publishLocked(
        tx,
        itemId,
        locale,
        { item, language },
        actor,
        options.confirmShared,
        options.schedule,
      );
      return { revisionId };
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return itemUniqueRace(error);
  }
}

/**
 * Confirms that someone reviewed the AI text of a language (chapter 14, "审核"): from then on
 * it can be published and scheduled like any other. For users who may publish. Edits by hand
 * afterwards leave it reviewed.
 */
export async function reviewItem(
  db: Database,
  itemId: string,
  locale: string,
  actor: Actor,
  /** Figures and standard numbers still marked for checking at that moment. */
  openClaims?: number,
  /**
   * The version of the language the reviewer looked at. AI text written since is another
   * text: confirming it is refused with `edit_conflict` (docs/adr/0081, B1).
   */
  version?: string,
): Promise<{ reviewedAt: Date }> {
  return db.transaction(async (tx) => {
    await lockItem(tx, itemId);
    const { row, copy } = await lockLanguage(tx, itemId, locale);
    if (aiStateOf(row) !== 'draft') throw new CatalogError('ai_not_draft');
    if (version && versionOf(copy, row.updatedAt) !== version) {
      throw new CatalogError('edit_conflict');
    }
    const reviewedAt = await confirmReview(tx, TYPE, row.id, actor.id);
    await audit(tx, {
      action: 'catalog.item_ai_review',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, ...(openClaims !== undefined && { openClaims }) },
      ip: actor.ip,
    });
    return { reviewedAt };
  });
}

/**
 * Notes that an AI translation marked as possibly out of date is still right (chapter 14,
 * "可能已过时"): the mark goes until the source language is published with other text again.
 */
export async function keepItemTranslation(
  db: Database,
  itemId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const kept = await clearStaleMark(tx, TYPE, itemId, locale, async (from) => {
      const source = await findTranslation(tx, itemId, from);
      return source ? rowContent(source) : null;
    });
    if (!kept) throw new CatalogError('not_found');
    await audit(tx, {
      action: 'catalog.item_translation_keep',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, from: kept.from },
      ip: actor.ip,
    });
  });
}

/**
 * The content of a language as its editor shows it, its name and the images a translation
 * may suggest descriptions for (those of the description, the gallery and the OG image);
 * null without the language.
 */
export async function itemSource(
  db: Executor,
  itemId: string,
  locale: string,
): Promise<{ title: string; content: ItemContent; mediaIds: string[]; version: string } | null> {
  const row = await findTranslation(db, itemId, locale);
  if (!row) return null;
  const item = await findItem(db, itemId);
  if (!item) return null;
  const copy = await findCopy(db, TYPE, itemId, locale);
  const content = copy ? readContent(copy.content) : rowContent(row);
  const sharedCopy = await findCopy(db, TYPE, itemId, SHARED);
  const shared = sharedCopy ? readShared(sharedCopy.content) : await sharedOf(db, item);
  return {
    title: content.name,
    content,
    version: versionOf(copy, row.updatedAt),
    mediaIds: [
      ...new Set([
        ...shared.gallery,
        ...richTextMedia(content.description),
        ...(content.seo.ogImage ? [content.seo.ogImage] : []),
      ]),
    ],
  };
}

/**
 * Writes an AI translation into a language of an item (chapter 14, "翻译的调用与写入";
 * docs/adr/0078), in the caller's transaction: a language that does not exist yet is created
 * as a draft; one that exists gets its texts replaced — in its working copy when it is live,
 * so the live content stays. The shared fields are not touched. The language is an AI draft
 * afterwards. The item row is locked first, as by a save: nothing of the item is saved or
 * published meanwhile, so the source language read here is the one the translation is
 * compared with (docs/adr/0081, B3).
 */
export async function writeAiItemTranslation(
  tx: Executor,
  itemId: string,
  input: {
    from: string;
    hash: string;
    locale: string;
    /** Its slug is what a new language version gets; one that exists keeps its own. */
    content: ItemContent;
    /** The translation record that writes (docs/adr/0081, B15). */
    translationId?: string;
    /** What the run was asked to write into; anything else is refused with `edit_conflict` (B4). */
    expect?: AiTargetExpectation;
  },
  actor: Actor,
  details: Record<string, unknown> = {},
): Promise<{ created: boolean }> {
  const { locale, from } = input;
  await requireLanguage(tx, locale);
  const item = await lockItem(tx, itemId);
  const source = await itemSource(tx, itemId, from);
  const changed = source !== null && textFingerprint(TYPE, source.content) !== input.hash;
  const row = await findTranslation(tx, itemId, locale, true);
  const copy = row ? await findCopy(tx, TYPE, itemId, locale, true) : undefined;
  if (
    input.expect &&
    !targetStillExpected(input.expect, row ? versionOf(copy, row.updatedAt) : null)
  ) {
    throw new CatalogError('edit_conflict');
  }
  const origin = { source: 'ai', translatedFrom: from, ...details };
  let workingCopy = false;
  if (!row) {
    const { content } = parseItemInput({
      ...input.content,
      seo: { ...input.content.seo, canonical: '' },
    });
    const cards = await missingCatalogItems(tx, richTextCatalogItems(content.description));
    if (cards.size > 0) throw new CatalogError('invalid', { fields: ['description'] });
    const slug = await freeSlug(tx, locale, content.slug);
    await tx.insert(schema.catalogItemsTranslations).values({
      entityId: itemId,
      locale,
      slug,
      name: content.name,
      description: content.description,
      descriptionText: richTextPlain(content.description),
      applications: content.applications,
      seo: content.seo,
      source: 'ai',
      createdBy: actor.id,
      updatedBy: actor.id,
    });
    await writeUsages(tx, target(itemId, locale), contentMediaUses(content));
    await audit(tx, {
      action: 'catalog.item_translation_create',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, slug, ...origin },
      ip: actor.ip,
    });
  } else {
    const before = copy ? readContent(copy.content) : rowContent(row);
    const parsed = parseItemInput({
      ...input.content,
      slug: before.slug,
      seo: { ...input.content.seo, canonical: before.seo.canonical },
    });
    const stored = await storeItem(
      tx,
      itemId,
      locale,
      { item, language: { row, copy } },
      parsed,
      contentMediaUses(parsed.content),
      actor,
      {},
      { action: 'catalog.item_update', details: origin },
    );
    workingCopy = stored.workingCopy;
    // The translation says exactly what the live language says: no working copy is left, and
    // the language stays what it was.
    if (workingCopy && !(await findCopy(tx, TYPE, itemId, locale))) return { created: false };
  }
  await markAiText(tx, TYPE, itemId, locale, {
    from,
    hash: input.hash,
    changed,
    workingCopy,
    ...(input.translationId && { translationId: input.translationId }),
  });
  return { created: !row };
}

/**
 * Throws away the unpublished changes the editor of a language shows: the language's working
 * copy and the shared fields' one. The live versions stay as they are.
 */
export async function discardItemCopy(
  db: Database,
  itemId: string,
  locale: string,
  actor: Actor,
  options: { version?: string | undefined; sharedVersion?: string | undefined } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    const { item, sharedCopy } = await lockItem(tx, itemId);
    const { row, copy } = await lockLanguage(tx, itemId, locale);
    if (options.version && versionOf(copy, row.updatedAt) !== options.version) {
      throw new CatalogError('edit_conflict');
    }
    if (options.sharedVersion && versionOf(sharedCopy, item.updatedAt) !== options.sharedVersion) {
      throw new CatalogError('edit_conflict');
    }
    if (!copy && !sharedCopy) throw new CatalogError('no_changes');
    if (copy) {
      await removeCopies(tx, TYPE, itemId, [locale]);
      await restoreAiText(tx, TYPE, itemId, locale);
      await writeUsages(tx, target(itemId, locale), contentMediaUses(rowContent(row)));
    }
    if (sharedCopy) {
      await removeCopies(tx, TYPE, itemId, [SHARED]);
      await writeUsages(tx, target(itemId, SHARED), sharedMediaUses(item));
    }
    await audit(tx, {
      action: 'catalog.item_discard',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, language: copy !== undefined, shared: sharedCopy !== undefined },
      ip: actor.ip,
    });
    if (row.status === 'published') {
      // Nothing is left to publish: the schedule has no purpose any more (docs/adr/0021).
      const removed = await removeSchedule(tx, TYPE, itemId, locale);
      await auditUnschedule(tx, itemId, locale, removed, 'discarded', actor);
    }
  });
}

/** Cancels a language's scheduled publication, waiting or failed; the content stays. */
export async function unscheduleItem(
  db: Database,
  queue: PublishQueue,
  itemId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  const removed = await db.transaction(async (tx) => {
    await lockItem(tx, itemId);
    await lockLanguage(tx, itemId, locale);
    const row = await removeSchedule(tx, TYPE, itemId, locale);
    if (!row) throw new CatalogError('not_scheduled');
    await auditUnschedule(tx, itemId, locale, row, 'cancelled', actor);
    return row;
  });
  await cancelStaleJobs(queue, [removed.jobId], warn);
}

// ---------------------------------------------------------------------------------------------
// Versions

/** Version snapshots of a language, newest first. */
export async function itemRevisions(
  db: Executor,
  itemId: string,
  locale: string,
): Promise<RevisionSummary[]> {
  if (!isUuid(itemId)) return [];
  return listRevisions(db, TYPE, itemId, locale);
}

export interface ItemRevision extends RevisionSummary {
  content: ItemContent;
  shared: ItemShared;
  /** Fields that differ from what the editor edits now (language and shared fields). */
  changed: string[];
}

const sharedFieldsOf = (s: ItemShared): ItemShared => ({
  categoryId: s.categoryId,
  model: s.model,
  brandId: s.brandId,
  gallery: s.gallery,
  downloads: s.downloads,
  relatedIds: s.relatedIds,
  sortOrder: s.sortOrder,
  defaultBusinessType: s.defaultBusinessType,
  specs: s.specs,
});

/** One snapshot of a language, compared with what the editor edits now. */
export async function getItemRevision(
  db: Executor,
  itemId: string,
  locale: string,
  revisionId: string,
): Promise<ItemRevision> {
  const item = await getItem(db, itemId);
  const current = await getItemTranslation(db, itemId, locale);
  const revision = await findRevision(db, TYPE, itemId, locale, revisionId);
  if (!revision) throw new CatalogError('revision_not_found');
  const content = readContent(revision.snapshot.content);
  const shared = readShared(revision.snapshot.shared);
  return {
    id: revision.id,
    publishedAt: revision.publishedAt,
    publishedBy: revision.publishedBy,
    title: revision.title,
    slug: revision.slug,
    content,
    shared,
    changed: [
      ...changedFields({ ...contentOf(current) }, { ...content }),
      ...changedFields({ ...sharedFieldsOf(item) }, { ...shared }),
    ],
  };
}

/**
 * Loads a snapshot into the working copy — the language's fields and the shared ones (chapter 6:
 * rollback never changes the live version); it is reviewed and published like any edit. A brand,
 * related item, spec or option deleted since is left out; a deleted category or media item makes
 * it fail. Values of specs that do not apply to the snapshot's category stay as they are now.
 */
export async function rollbackItem(
  ctx: MediaContext,
  itemId: string,
  locale: string,
  revisionId: string,
  actor: Actor,
  options: { version?: string | undefined; sharedVersion?: string | undefined } = {},
): Promise<SaveResult> {
  const revision = await findRevision(ctx.db, TYPE, itemId, locale, revisionId);
  if (!revision) throw new CatalogError('revision_not_found');
  const content = readContent(revision.snapshot.content);
  const parsed = parseItemInput({ ...content, shared: readShared(revision.snapshot.shared) });
  return saveItemContent(
    ctx,
    itemId,
    locale,
    parsed,
    actor,
    { version: options.version, sharedVersion: options.sharedVersion },
    {
      action: 'catalog.item_rollback',
      details: { revisionId, revisionPublishedAt: revision.publishedAt.toISOString() },
    },
  );
}

// ---------------------------------------------------------------------------------------------
// Copying

/** `slug`, or `slug-2`, `slug-3`… when taken in the language (or by this copy already). */
async function freeSlug(tx: Executor, locale: string, slug: string): Promise<string> {
  for (let n = 1; n < 1000; n += 1) {
    const candidate = n === 1 ? slug : `${slug}-${n}`;
    if (isSlug(candidate) && (await itemSlugFree(tx, locale, candidate))) return candidate;
  }
  throw new CatalogError('slug_taken', { fields: ['slug'] });
}

/**
 * Copies an item into a category, which may belong to another catalog type (chapter 8): a new
 * item whose languages are all drafts, with the texts (SEO fields too, except the canonical URL),
 * gallery, downloads, brand, model and the spec values that apply to the target category — as the editor shows them, working copies
 * included. Related items, schedules and the version history are not copied; slugs avoid those
 * taken. The two items are independent afterwards.
 */
export async function copyItem(
  ctx: MediaContext,
  itemId: string,
  input: { categoryId: string },
  actor: Actor,
): Promise<string> {
  if (!isUuid(input.categoryId)) throw new CatalogError('invalid', { fields: ['categoryId'] });
  const source = await getItem(ctx.db, itemId);
  const contents: { locale: string; content: ItemContent; unreviewed: boolean }[] = [];
  for (const { locale } of source.translations) {
    const shown = await getItemTranslation(ctx.db, itemId, locale);
    contents.push({
      locale,
      content: contentOf(shown),
      // A copy of an AI draft nobody reviewed is one itself: copying is no way around the
      // review (chapter 14, "审核"; docs/adr/0081, A1).
      unreviewed: shown.source === 'ai' && shown.aiReview === null,
    });
  }
  const wanted: ItemShared = {
    ...sharedFieldsOf(source),
    categoryId: input.categoryId,
    relatedIds: [],
  };
  await prepareMedia(ctx, [
    ...sharedMediaUses(wanted),
    ...contents.flatMap(({ content }) => contentMediaUses(content)),
  ]);
  try {
    return await ctx.db.transaction(async (tx) => {
      const setup = await catalogSetup(tx);
      const [category] = await tx
        .select({ enabled: schema.catalogTypes.enabled })
        .from(schema.categories)
        .innerJoin(schema.catalogTypes, eq(schema.catalogTypes.id, schema.categories.catalogTypeId))
        .where(eq(schema.categories.id, input.categoryId));
      if (!category?.enabled) throw new CatalogError('invalid', { fields: ['categoryId'] });
      // Without previous values, those of specs that do not apply to the target are left out.
      const resolved = await resolveShared(tx, wanted, { previous: null, strict: false, setup });
      const [item] = await tx
        .insert(schema.catalogItems)
        .values({
          categoryId: resolved.shared.categoryId,
          catalogTypeId: resolved.catalogTypeId,
          createdBy: actor.id,
        })
        .returning({ id: schema.catalogItems.id });
      const id = item!.id;
      await writeShared(tx, id, resolved);
      const slugs: Record<string, string> = {};
      for (const { locale, content, unreviewed } of contents) {
        const slug = await freeSlug(tx, locale, content.slug);
        slugs[locale] = slug;
        await tx.insert(schema.catalogItemsTranslations).values({
          entityId: id,
          locale,
          slug,
          name: content.name,
          description: content.description,
          descriptionText: richTextPlain(content.description),
          applications: content.applications,
          // The canonical URL is an address: the source's would declare the copy a duplicate
          // of the item it was made from. The copy starts without one.
          seo: { ...content.seo, canonical: '' },
          ...(unreviewed && { source: 'ai' as const }),
          createdBy: actor.id,
          updatedBy: actor.id,
        });
        await writeUsages(tx, target(id, locale), contentMediaUses(content));
      }
      await audit(tx, {
        action: 'catalog.item_copy',
        actorId: actor.id,
        targetType: TYPE,
        targetId: id,
        details: { from: itemId, categoryId: input.categoryId, slugs },
        ip: actor.ip,
      });
      return id;
    });
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    return itemUniqueRace(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Deleting

/** Deletes one language version; the last one is refused (delete the item). */
export async function deleteItemTranslation(
  db: Database,
  itemId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await findItem(tx, itemId, 'edit'))) throw new CatalogError('not_found');
    const row = await findTranslation(tx, itemId, locale, true);
    if (!row) throw new CatalogError('not_found');
    const t = schema.catalogItemsTranslations;
    const [others] = await tx
      .select({ n: count() })
      .from(t)
      .where(and(eq(t.entityId, itemId), ne(t.id, row.id)));
    if ((others?.n ?? 0) === 0) throw new CatalogError('last_translation');
    const ref = { type: 'catalogItem' as const, id: itemId };
    // Only a live language leaves addresses behind (its own, and hreflang of the others).
    const webhook = row.status === 'published' ? await trackContent(tx, ref) : null;
    const gone = await goneAddresses(tx, ref, [locale]);
    await tx.delete(t).where(eq(t.id, row.id));
    await removeHistory(tx, TYPE, itemId, locale);
    await clearMediaUsages(tx, target(itemId, locale));
    await audit(tx, {
      action: 'catalog.item_translation_delete',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { locale, slug: row.slug, name: row.name, status: row.status },
      ip: actor.ip,
    });
    await webhook?.emit('content.deleted', { locale });
    // Its address answers 410 from now on (docs/adr/0023).
    await recordGone(tx, gone, actor, ref);
  });
}

/**
 * Deletes an item with every language version. Refused while pages, posts, other items'
 * descriptions or menus use it (`referenced`, docs/adr/0040), so none is left pointing nowhere;
 * other items that list it as related lose that relation.
 */
export async function deleteItem(db: Database, itemId: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await findItem(tx, itemId, 'delete'))) throw new CatalogError('not_found');
    const uses = await catalogItemUses(tx, itemId, (await contentLanguages(tx)).primary);
    if (uses.length > 0) throw referenced(uses);
    const t = schema.catalogItemsTranslations;
    const versions = await tx
      .select({ locale: t.locale, slug: t.slug, status: t.status })
      .from(t)
      .where(eq(t.entityId, itemId));
    const ref = { type: 'catalogItem' as const, id: itemId };
    const webhook = versions.some((v) => v.status === 'published')
      ? await trackContent(tx, ref)
      : null;
    const gone = await goneAddresses(tx, ref);
    await clearMediaUsages(tx, target(itemId));
    await removeHistory(tx, TYPE, itemId);
    try {
      await tx.delete(schema.catalogItems).where(eq(schema.catalogItems.id, itemId));
    } catch (error) {
      // A post took it as a related item meanwhile (ON DELETE RESTRICT).
      if (pgError(error).code === '23503') throw referenced([]);
      throw error;
    }
    await audit(tx, {
      action: 'catalog.item_delete',
      actorId: actor.id,
      targetType: TYPE,
      targetId: itemId,
      details: { versions },
      ip: actor.ip,
    });
    await webhook?.emit('content.deleted', { locale: null });
    // Its addresses answer 410 from now on (docs/adr/0023).
    await recordGone(tx, gone, actor, ref);
  });
}
