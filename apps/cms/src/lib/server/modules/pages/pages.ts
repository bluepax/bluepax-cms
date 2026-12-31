// Block pages (docs/spec/README.md chapters 6, 7 and 17; docs/adr/0009, 0020). Pages are flat.
// Each content language is a translation row with its own slug, title, SEO fields, status and
// blocks; the status is managed per language. Live data only changes when a language is
// published: edits of a published language go into its working copy (`drafts`), publishing
// writes the copy's `PageContent` through `writeContent` and stores a version snapshot, and a
// rollback loads a snapshot back into the working copy. A language that is not live is edited
// directly, as nothing of it is online.
import { randomUUID } from 'node:crypto';
import type { Block } from '@bluepax/cms-blocks';
import { isSlug, type ModuleId, type ModuleRegistry } from '@bluepax/core';
import {
  schema,
  type ContentStatus,
  type Database,
  type DraftStatus,
  type Executor,
  type Localized,
  type SeoFields,
  type TextSource,
} from '@bluepax/db';
import { routeFixedSegments, type RouteTemplates } from '@bluepax/presets';
import { and, asc, count, desc, eq, exists, inArray, ne, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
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
import { catalogTypeKeys } from '../../content/routes.ts';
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
import { instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import { trackContent } from '../../webhooks/outbox.ts';
import { MediaError } from '../media/errors.ts';
import {
  clearMediaUsages,
  prepareMediaUse,
  setMediaUsages,
  type MediaContext,
  type UsageRef,
  firstImageOf,
} from '../media/library.ts';
import {
  blockOffer,
  blocksMediaUses,
  parseBlocks,
  readBlockData,
  rebuiltBlocks,
  sameJson,
  type BlockMediaUse,
  type BlockOffer,
} from './blocks.ts';
import { unknownBlockReferences } from '../posts/references.ts';
import { unknownNetworkReferences } from '../regions/references.ts';
import { lockTypeKeys, unknownCatalogReferences } from '../catalog/references.ts';
import {
  addressesBefore,
  claimAddresses,
  goneAddresses,
  keepAddress,
  recordGone,
  recordPublication,
} from '../seo/auto.ts';
import { pageBodyText } from '../../search/text.ts';
import { containsFolded } from '../../search/admin.ts';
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
import { PageError } from './errors.ts';
import { checkSlug } from './slugs.ts';

export interface Actor {
  id: string;
  ip: string | null;
}

export const TITLE_MAX_LENGTH = 200;

export { STATUS_ACTIONS, canAct, canTransition, type StatusAction } from '../../content/status.ts';

/** Columns a status change writes: the status, and the time of publishing or going offline. */
function statusFields(action: StatusAction) {
  return {
    status: TRANSITIONS[action].to,
    ...(action === 'publish' && { publishedAt: sql`now()` }),
    ...(action === 'unpublish' && { unpublishedAt: sql`now()` }),
  };
}

const target = (pageId: string, locale?: string) => ({
  module: 'pages',
  targetType: 'page',
  targetId: pageId,
  ...(locale !== undefined && { locale }),
});

// ---------------------------------------------------------------------------------------------
// Instance context

export interface PagesSetup {
  /** Content languages with their writing direction. */
  languages: { code: string; dir: 'ltr' | 'rtl' }[];
  primary: string;
  frontendBaseUrl: string;
  /** Route templates, for the address preview. */
  routes: RouteTemplates;
  offer: BlockOffer;
  /**
   * Reserved slugs: the configured ones, and under `routes` the fixed segments of the route
   * templates and the catalog type keys.
   */
  reserved: { configured: string[]; routes: string[] };
  /** The site's time zone, which scheduled publications are entered and shown in. */
  timeZone: string;
}

export async function pagesSetup(
  db: Executor,
  registry: ModuleRegistry,
  active: ReadonlySet<ModuleId>,
): Promise<PagesSetup> {
  const config = await instanceSettings(db);
  return {
    languages: config.languages.content.map((l) => ({ code: l.code, dir: l.dir })),
    primary: config.languages.primary,
    frontendBaseUrl: config.frontend.baseUrl,
    routes: config.frontend.routes,
    offer: blockOffer(config, registry, active),
    reserved: {
      configured: config.frontend.reservedSlugs,
      routes: [...routeFixedSegments(config.frontend.routes), ...(await catalogTypeKeys(db))],
    },
    timeZone: config.site.timezone,
  };
}

async function requireLanguage(db: Executor, locale: string): Promise<void> {
  const config = await instanceSettings(db);
  if (!config.languages.content.some((l) => l.code === locale)) {
    throw new PageError('invalid', { fields: ['locale'] });
  }
}

/** A unique violation on (locale, slug) from a concurrent save. */
function slugRace(error: unknown): never {
  const { code, constraint } = pgError(error);
  if (code === '23505' && constraint === 'pages_translations_locale_slug_unique') {
    throw new PageError('slug_taken', { fields: ['slug'] });
  }
  if (code === '23505' && constraint === 'pages_translations_entity_locale_unique') {
    throw new PageError('translation_exists', { fields: ['locale'] });
  }
  throw error;
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface LanguageStatus {
  locale: string;
  status: ContentStatus;
  /** Review state of the language's working copy; null without unpublished changes. */
  copy: DraftStatus | null;
  /** The language's scheduled publication; null without one (docs/adr/0021). */
  schedule: ScheduleMark | null;
  /** How far an AI text is: a draft still to review, or reviewed; null when written by hand. */
  ai: AiState | null;
  /** An AI translation whose source language was published with other text since. */
  stale: boolean;
}

export interface PageListItem {
  id: string;
  isHome: boolean;
  /** The language listed; null when the page has no version in it (`missing`). */
  locale: string | null;
  title: string;
  slug: string | null;
  status: ContentStatus | null;
  /** Unpublished changes of the listed language (its working copy); null without. */
  copy: DraftStatus | null;
  /** Scheduled publication of the listed language; null without. */
  schedule: ScheduleMark | null;
  /** AI state of the listed language; null when written by hand or missing. */
  ai: AiState | null;
  /** Whether the listed language is an AI translation that may be out of date. */
  stale: boolean;
  publishedAt: Date | null;
  updatedAt: Date;
  /** Status of every language version, for the list's language column. */
  languages: LanguageStatus[];
}

export interface PageFilter {
  locale: string;
  /**
   * A status, `missing` (pages without this language), `scheduled` (languages with a scheduled
   * publication, failed ones too) or undefined for all. `in_review` also lists languages whose
   * working copy is in review.
   */
  status?: ContentStatus | 'missing' | 'scheduled';
  /** Part of the title or slug. */
  query?: string;
  page?: number;
  pageSize?: number;
}

async function languageStatuses(db: Executor, ids: string[]) {
  const map = new Map<string, (LanguageStatus & { title: string })[]>();
  if (ids.length === 0) return map;
  const rows = await db
    .select({
      pageId: schema.pagesTranslations.entityId,
      locale: schema.pagesTranslations.locale,
      status: schema.pagesTranslations.status,
      title: schema.pagesTranslations.title,
      source: schema.pagesTranslations.source,
      aiReviewedAt: schema.pagesTranslations.aiReviewedAt,
      translatedFrom: schema.pagesTranslations.translatedFrom,
      sourceChangedAt: schema.pagesTranslations.sourceChangedAt,
    })
    .from(schema.pagesTranslations)
    .where(inArray(schema.pagesTranslations.entityId, ids))
    .orderBy(asc(schema.pagesTranslations.locale));
  const copies = await copyStates(db, 'page', ids);
  const schedules = await scheduleMarks(db, 'page', ids);
  for (const { source, aiReviewedAt, translatedFrom, sourceChangedAt, ...row } of rows) {
    const copy = copies.get(row.pageId)?.get(row.locale) ?? null;
    const schedule = schedules.get(row.pageId)?.get(row.locale) ?? null;
    const ai = aiStateOf({ source, aiReviewedAt });
    const stale = staleOf({ translatedFrom, sourceChangedAt }) !== null;
    map.set(row.pageId, [...(map.get(row.pageId) ?? []), { ...row, copy, schedule, ai, stale }]);
  }
  return map;
}

/** A scheduled publication of the language row `t`. */
function hasSchedule(t: typeof schema.pagesTranslations) {
  const p = schema.publishSchedules;
  return exists(
    sql`(select 1 from ${p} where ${p.entityType} = 'page' and ${p.entityId} = ${t.entityId} and ${p.locale} = ${t.locale})`,
  );
}

/** A working copy of the language row `t` that is in review. */
function copyInReview(t: typeof schema.pagesTranslations) {
  const d = schema.drafts;
  return exists(
    sql`(select 1 from ${d} where ${d.entityType} = 'page' and ${d.entityId} = ${t.entityId} and ${d.locale} = ${t.locale} and ${d.status} = 'in_review')`,
  );
}

export async function listPages(
  db: Executor,
  filter: PageFilter,
): Promise<{ items: PageListItem[]; total: number; page: number; pageSize: number }> {
  const pageSize = Math.min(Math.max(filter.pageSize ?? 50, 1), 200);
  const page = Math.max(filter.page ?? 1, 1);
  const query = filter.query?.trim();
  const t = schema.pagesTranslations;

  const matches = (q: string) => containsFolded([t.title, t.slug], q);

  if (filter.status === 'missing') {
    const where = and(
      notExists(
        db
          .select({ one: sql`1` })
          .from(t)
          .where(and(eq(t.entityId, schema.pages.id), eq(t.locale, filter.locale))),
      ),
      query
        ? exists(
            db
              .select({ one: sql`1` })
              .from(t)
              .where(and(eq(t.entityId, schema.pages.id), matches(query))),
          )
        : undefined,
    );
    const [total] = await db.select({ n: count() }).from(schema.pages).where(where);
    const rows = await db
      .select({
        id: schema.pages.id,
        isHome: schema.pages.isHome,
        updatedAt: schema.pages.updatedAt,
      })
      .from(schema.pages)
      .where(where)
      .orderBy(desc(schema.pages.updatedAt), desc(schema.pages.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const languages = await languageStatuses(
      db,
      rows.map((r) => r.id),
    );
    const items = rows.map((row) => {
      const versions = languages.get(row.id) ?? [];
      return {
        id: row.id,
        isHome: row.isHome,
        locale: null,
        // Shown in another language, since this one does not exist yet.
        title: versions[0]?.title ?? '',
        slug: null,
        status: null,
        copy: null,
        schedule: null,
        ai: null,
        stale: false,
        publishedAt: null,
        updatedAt: row.updatedAt,
        languages: versions.map(({ locale, status, copy, schedule, ai, stale }) => ({
          locale,
          status,
          copy,
          schedule,
          ai,
          stale,
        })),
      };
    });
    return { items, total: total?.n ?? 0, page, pageSize };
  }

  const where = and(
    eq(t.locale, filter.locale),
    filter.status === 'in_review'
      ? or(eq(t.status, 'in_review'), copyInReview(t))
      : filter.status === 'scheduled'
        ? hasSchedule(t)
        : filter.status
          ? eq(t.status, filter.status)
          : undefined,
    query ? matches(query) : undefined,
  );
  const [total] = await db.select({ n: count() }).from(t).where(where);
  const rows = await db
    .select({
      id: schema.pages.id,
      isHome: schema.pages.isHome,
      locale: t.locale,
      title: t.title,
      slug: t.slug,
      status: t.status,
      publishedAt: t.publishedAt,
      updatedAt: t.updatedAt,
    })
    .from(t)
    .innerJoin(schema.pages, eq(schema.pages.id, t.entityId))
    .where(where)
    .orderBy(desc(schema.pages.isHome), desc(t.updatedAt), desc(t.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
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
    total: total?.n ?? 0,
    page,
    pageSize,
  };
}

export interface TranslationSummary extends LanguageStatus {
  title: string;
  slug: string;
}

export interface PageSummary {
  id: string;
  isHome: boolean;
  createdAt: Date;
  updatedAt: Date;
  translations: TranslationSummary[];
}

export async function getPage(db: Executor, id: string): Promise<PageSummary> {
  if (!isUuid(id)) throw new PageError('not_found');
  const [row] = await db.select().from(schema.pages).where(eq(schema.pages.id, id));
  if (!row) throw new PageError('not_found');
  const translations = await db
    .select({
      locale: schema.pagesTranslations.locale,
      status: schema.pagesTranslations.status,
      title: schema.pagesTranslations.title,
      slug: schema.pagesTranslations.slug,
      source: schema.pagesTranslations.source,
      aiReviewedAt: schema.pagesTranslations.aiReviewedAt,
      translatedFrom: schema.pagesTranslations.translatedFrom,
      sourceChangedAt: schema.pagesTranslations.sourceChangedAt,
    })
    .from(schema.pagesTranslations)
    .where(eq(schema.pagesTranslations.entityId, id))
    .orderBy(asc(schema.pagesTranslations.locale));
  const copies = (await copyStates(db, 'page', [id])).get(id);
  const schedules = (await scheduleMarks(db, 'page', [id])).get(id);
  return {
    id: row.id,
    isHome: row.isHome,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    translations: translations.map(
      ({ source, aiReviewedAt, translatedFrom, sourceChangedAt, ...t }) => ({
        ...t,
        copy: copies?.get(t.locale) ?? null,
        schedule: schedules?.get(t.locale) ?? null,
        ai: aiStateOf({ source, aiReviewedAt }),
        stale: staleOf({ translatedFrom, sourceChangedAt }) !== null,
      }),
    ),
  };
}

/** The editable content of one language (shared page fields are on the page itself). */
export interface PageContent {
  title: string;
  slug: string;
  seo: SeoFields;
  blocks: Block[];
}

/** A language's unpublished changes (docs/adr/0020). */
export interface WorkingCopyInfo {
  status: DraftStatus;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One language as the editor edits it: the content of its working copy when there is one,
 * else of the language version itself. `updatedAt` is the version of that content.
 */
export interface PageTranslation extends PageContent {
  id: string;
  pageId: string;
  locale: string;
  status: ContentStatus;
  /** Written by hand, or by AI (a translation; chapter 14, "审核"). */
  source: TextSource;
  /** Who confirmed having reviewed the AI text, and when; null before that and for manual text. */
  aiReview: { at: Date; by: string | null } | null;
  /** Set while this AI translation may be out of date (chapter 14, "可能已过时"). */
  stale: StaleMark | null;
  publishedAt: Date | null;
  unpublishedAt: Date | null;
  updatedAt: Date;
  updatedBy: string | null;
  workingCopy: WorkingCopyInfo | null;
  /** When the language version itself (the live one, when published) last changed. */
  liveUpdatedAt: Date;
  /** The language's scheduled publication (docs/adr/0021); null without one. */
  schedule: ScheduleInfo | null;
}

async function storedBlocks(db: Executor, translationId: string): Promise<Block[]> {
  const rows = await db
    .select({
      id: schema.pageBlocks.id,
      type: schema.pageBlocks.type,
      data: schema.pageBlocks.data,
    })
    .from(schema.pageBlocks)
    .where(eq(schema.pageBlocks.translationId, translationId))
    .orderBy(asc(schema.pageBlocks.sortOrder));
  return rows.map((row) => ({ ...row, data: readBlockData(row.type, row.data) }) as Block);
}

async function findTranslation(db: Executor, pageId: string, locale: string, lock = false) {
  if (!isUuid(pageId)) return undefined;
  const query = db
    .select()
    .from(schema.pagesTranslations)
    .where(
      and(
        eq(schema.pagesTranslations.entityId, pageId),
        eq(schema.pagesTranslations.locale, locale),
      ),
    );
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

type TranslationRow = typeof schema.pagesTranslations.$inferSelect;

/** The content of the language version itself (live when it is published). */
async function rowContent(db: Executor, row: TranslationRow): Promise<PageContent> {
  const seo = seoSchema.safeParse(row.seo);
  return {
    title: row.title,
    slug: row.slug,
    seo: seo.success ? seo.data : row.seo,
    blocks: await storedBlocks(db, row.id),
  };
}

/** A stored PageContent (working copy or snapshot) in its current schema form. */
export function readContent(value: unknown): PageContent {
  const stored = (value ?? {}) as Partial<Record<keyof PageContent, unknown>>;
  const seo = seoSchema.safeParse(stored.seo);
  const blocks = Array.isArray(stored.blocks) ? stored.blocks : [];
  return {
    title: typeof stored.title === 'string' ? stored.title : '',
    slug: typeof stored.slug === 'string' ? stored.slug : '',
    seo: seo.success ? seo.data : emptySeo(),
    blocks: blocks.map((block: { id: string; type: string; data: unknown }) => ({
      id: block.id,
      type: block.type,
      data: readBlockData(block.type, block.data),
    })) as Block[],
  };
}

async function editorName(db: Executor, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [editor] = await db
    .select({ name: schema.users.displayName })
    .from(schema.users)
    .where(eq(schema.users.id, id));
  return editor?.name ?? null;
}

export async function getTranslation(
  db: Executor,
  pageId: string,
  locale: string,
): Promise<PageTranslation> {
  const row = await findTranslation(db, pageId, locale);
  if (!row) throw new PageError('not_found');
  const copy = await findCopy(db, 'page', pageId, locale);
  const content = copy ? readContent(copy.content) : await rowContent(db, row);
  return {
    id: row.id,
    pageId: row.entityId,
    locale: row.locale,
    status: row.status,
    source: row.source,
    aiReview: row.aiReviewedAt
      ? { at: row.aiReviewedAt, by: await reviewerName(db, row.aiReviewedBy) }
      : null,
    stale: staleOf(row),
    publishedAt: row.publishedAt,
    unpublishedAt: row.unpublishedAt,
    ...content,
    updatedAt: copy?.updatedAt ?? row.updatedAt,
    updatedBy: await editorName(db, copy ? copy.updatedBy : row.updatedBy),
    workingCopy: copy
      ? { status: copy.status, createdAt: copy.createdAt, updatedAt: copy.updatedAt }
      : null,
    liveUpdatedAt: row.updatedAt,
    schedule: await scheduleInfo(db, 'page', pageId, locale),
  };
}

/** One language of a page for the Management API: the version itself and its working copy. */
export interface PageLanguageVersions {
  locale: string;
  status: ContentStatus;
  source: TextSource;
  /** When the AI text was confirmed as reviewed; null before that and for manual text. */
  aiReviewedAt: Date | null;
  publishedAt: Date | null;
  unpublishedAt: Date | null;
  updatedAt: Date;
  /** The language version itself: the live one when published. */
  content: PageContent;
  workingCopy: (WorkingCopyInfo & { content: PageContent }) | null;
  schedule: ScheduleInfo | null;
}

/**
 * A page with every language as stored, the live content and the working copy apart (docs/adr/
 * 0049); null when there is no such page. Reads only.
 */
export async function pageVersions(
  db: Executor,
  id: string,
): Promise<{
  id: string;
  isHome: boolean;
  createdAt: Date;
  updatedAt: Date;
  translations: PageLanguageVersions[];
} | null> {
  if (!isUuid(id)) return null;
  const [page] = await db.select().from(schema.pages).where(eq(schema.pages.id, id));
  if (!page) return null;
  const rows = await db
    .select()
    .from(schema.pagesTranslations)
    .where(eq(schema.pagesTranslations.entityId, id))
    .orderBy(asc(schema.pagesTranslations.locale));
  const translations: PageLanguageVersions[] = [];
  for (const row of rows) {
    const copy = await findCopy(db, 'page', id, row.locale);
    translations.push({
      locale: row.locale,
      status: row.status,
      source: row.source,
      aiReviewedAt: row.aiReviewedAt,
      publishedAt: row.publishedAt,
      unpublishedAt: row.unpublishedAt,
      updatedAt: row.updatedAt,
      content: await rowContent(db, row),
      workingCopy: copy
        ? {
            status: copy.status,
            createdAt: copy.createdAt,
            updatedAt: copy.updatedAt,
            content: readContent(copy.content),
          }
        : null,
      schedule: await scheduleInfo(db, 'page', id, row.locale),
    });
  }
  return {
    id: page.id,
    isHome: page.isHome,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    translations,
  };
}

/** Pages with their title and slug per language, e.g. for the navigation editor. */
export async function pageOptions(db: Executor) {
  const rows = await db
    .select({
      id: schema.pages.id,
      isHome: schema.pages.isHome,
      locale: schema.pagesTranslations.locale,
      title: schema.pagesTranslations.title,
      slug: schema.pagesTranslations.slug,
      status: schema.pagesTranslations.status,
    })
    .from(schema.pages)
    .innerJoin(schema.pagesTranslations, eq(schema.pagesTranslations.entityId, schema.pages.id))
    .orderBy(asc(schema.pagesTranslations.title));
  const pages = new Map<
    string,
    { id: string; isHome: boolean; titles: Localized; slugs: Localized; published: string[] }
  >();
  for (const row of rows) {
    const page = pages.get(row.id) ?? {
      id: row.id,
      isHome: row.isHome,
      titles: {},
      slugs: {},
      published: [],
    };
    page.titles[row.locale] = row.title;
    page.slugs[row.locale] = row.slug;
    if (row.status === 'published') page.published.push(row.locale);
    pages.set(row.id, page);
  }
  return [...pages.values()];
}

// ---------------------------------------------------------------------------------------------
// Writing

const titleSchema = z.string().trim().min(1).max(TITLE_MAX_LENGTH);

function parseTitle(value: string): string {
  const title = titleSchema.safeParse(value);
  if (!title.success) throw new PageError('invalid', { fields: ['title'] });
  return title.data;
}

function parseSeo(value: unknown): SeoFields {
  const seo = seoSchema.safeParse(value);
  if (!seo.success) {
    throw new PageError('invalid', {
      fields: seo.error.issues.map((i) => ['seo', ...i.path].join('.')),
    });
  }
  return seo.data;
}

interface MediaUse {
  ref: UsageRef;
  formField: string;
}

function contentMediaUses(content: Pick<PageContent, 'seo' | 'blocks'>): MediaUse[] {
  const uses: MediaUse[] = blocksMediaUses(content.blocks);
  if (content.seo.ogImage) {
    uses.push({
      ref: { mediaId: content.seo.ogImage, field: 'seo.ogImage', purpose: 'og', kind: 'image' },
      formField: 'seo.ogImage',
    });
  }
  return uses;
}

/**
 * Without an OG image in the SEO panel the page's first image stands in (chapter 6); its usage
 * gets the purpose `og`, so the 1200×630 JPG that the Delivery API returns exists (chapter 10).
 */
async function withOgFallback<T extends MediaUse>(
  db: Executor,
  uses: readonly T[],
  ogImage: string | null,
): Promise<T[]> {
  if (ogImage) return [...uses];
  const first = await firstImageOf(
    db,
    uses.map((u) => u.ref.mediaId),
  );
  const index = uses.findIndex((u) => u.ref.mediaId === first);
  return uses.map((u, i) => (i === index ? { ...u, ref: { ...u.ref, purpose: 'og' } } : u));
}

/**
 * Checks the media of a language's content and derives what they need (the OG image), before
 * the transaction. A media item that does not fit fails its form field with the reason.
 */
async function prepareMedia(ctx: MediaContext, uses: readonly MediaUse[]): Promise<void> {
  for (const use of uses) {
    try {
      await prepareMediaUse(ctx, [use.ref]);
    } catch (error) {
      if (!(error instanceof MediaError)) throw error;
      throw new PageError('media', { fields: [use.formField], reason: error.code });
    }
  }
}

async function writeUsages(
  tx: Executor,
  pageId: string,
  locale: string,
  uses: readonly (MediaUse | BlockMediaUse)[],
): Promise<void> {
  try {
    await setMediaUsages(
      tx,
      target(pageId, locale),
      uses.map((u) => u.ref),
    );
  } catch (error) {
    // Deleted between the check and the save.
    if (error instanceof MediaError) {
      throw new PageError('media', {
        fields: uses.map((u) => u.formField),
        reason: error.code,
      });
    }
    throw error;
  }
}

/**
 * Writes the content of one language: the translation row and its blocks. Callers hold the
 * row lock and have validated the content. Publishing a working copy and saving a language
 * that is not live both end here.
 */
async function writeContent(
  tx: Executor,
  translationId: string,
  content: PageContent,
  actor: Actor,
  statusChange?: StatusAction,
): Promise<void> {
  await tx
    .update(schema.pagesTranslations)
    .set({
      title: content.title,
      slug: content.slug,
      seo: content.seo,
      // Searched together with the row's own texts (docs/adr/0024).
      bodyText: pageBodyText(content.blocks),
      updatedBy: actor.id,
      updatedAt: sql`now()`,
      ...(statusChange && statusFields(statusChange)),
    })
    .where(eq(schema.pagesTranslations.id, translationId));
  await tx.delete(schema.pageBlocks).where(eq(schema.pageBlocks.translationId, translationId));
  if (content.blocks.length > 0) {
    await tx.insert(schema.pageBlocks).values(
      content.blocks.map((block, sortOrder) => ({
        id: block.id,
        translationId,
        sortOrder,
        type: block.type,
        data: block.data,
      })),
    );
  }
}

async function touchPage(tx: Executor, pageId: string): Promise<void> {
  await tx
    .update(schema.pages)
    .set({ updatedAt: sql`now()` })
    .where(eq(schema.pages.id, pageId));
}

export interface NewTranslation {
  locale: string;
  title: string;
  slug: string;
}

/** Creates a page with its first language version, as a draft. */
export async function createPage(
  ctx: MediaContext,
  input: NewTranslation,
  actor: Actor,
): Promise<string> {
  const title = parseTitle(input.title);
  try {
    return await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      await checkSlug(tx, input.locale, input.slug);
      const [page] = await tx
        .insert(schema.pages)
        .values({ createdBy: actor.id })
        .returning({ id: schema.pages.id });
      const id = page!.id;
      await tx.insert(schema.pagesTranslations).values({
        entityId: id,
        locale: input.locale,
        slug: input.slug,
        title,
        seo: emptySeo(),
        bodyText: '',
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      await audit(tx, {
        action: 'pages.create',
        actorId: actor.id,
        targetType: 'page',
        targetId: id,
        details: { locale: input.locale, slug: input.slug },
        ip: actor.ip,
      });
      return id;
    });
  } catch (error) {
    if (error instanceof PageError) throw error;
    return slugRace(error);
  }
}

/**
 * Adds a language version to a page, as a draft. With `copyFrom`, the blocks of that language
 * are copied (with new IDs) to start the translation from.
 */
export async function createTranslation(
  ctx: MediaContext,
  pageId: string,
  input: NewTranslation & { copyFrom?: string | undefined },
  actor: Actor,
): Promise<void> {
  const title = parseTitle(input.title);
  await getPage(ctx.db, pageId);
  let blocks: Block[] = [];
  // A copy of an AI draft nobody reviewed is one itself: copying is no way around the review.
  let unreviewed = false;
  if (input.copyFrom) {
    // The version its editor shows: the working copy when there is one.
    const source = await getTranslation(ctx.db, pageId, input.copyFrom).catch((error: unknown) => {
      if (error instanceof PageError) throw new PageError('invalid', { fields: ['copyFrom'] });
      throw error;
    });
    blocks = source.blocks.map((block) => ({ ...block, id: randomUUID() }) as Block);
    unreviewed = source.source === 'ai' && source.aiReview === null;
  }
  const uses = await withOgFallback(ctx.db, blocksMediaUses(blocks), null);
  await prepareMedia(ctx, uses);
  try {
    await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      const [page] = await tx
        .select({ id: schema.pages.id })
        .from(schema.pages)
        .where(eq(schema.pages.id, pageId))
        .for('update');
      if (!page) throw new PageError('not_found');
      if (await findTranslation(tx, pageId, input.locale)) {
        throw new PageError('translation_exists', { fields: ['locale'] });
      }
      await checkSlug(tx, input.locale, input.slug, pageId);
      const [row] = await tx
        .insert(schema.pagesTranslations)
        .values({
          entityId: pageId,
          locale: input.locale,
          slug: input.slug,
          title,
          seo: emptySeo(),
          ...(unreviewed && { source: 'ai' as const }),
          createdBy: actor.id,
          updatedBy: actor.id,
        })
        .returning({ id: schema.pagesTranslations.id });
      await writeContent(tx, row!.id, { title, slug: input.slug, seo: emptySeo(), blocks }, actor);
      await writeUsages(tx, pageId, input.locale, uses);
      await touchPage(tx, pageId);
      await audit(tx, {
        action: 'pages.translation_create',
        actorId: actor.id,
        targetType: 'page',
        targetId: pageId,
        details: {
          locale: input.locale,
          slug: input.slug,
          ...(input.copyFrom && { copyFrom: input.copyFrom }),
        },
        ip: actor.ip,
      });
    });
  } catch (error) {
    if (error instanceof PageError) throw error;
    slugRace(error);
  }
}

export interface ContentInput {
  title: string;
  slug: string;
  /** SEO fields as submitted; see seoSchema. */
  seo: unknown;
  /** Blocks as submitted: `{ id?, type, data }[]`. */
  blocks: unknown;
}

export interface SaveOptions {
  /**
   * `updatedAt` of the version the editor opened (ISO 8601): the working copy when there is
   * one, else the language version. If someone saved, published, discarded or rolled back
   * since, the save is refused with `edit_conflict` (409) instead of overwriting their changes.
   */
  version?: string | undefined;
  /** A status change in the same transaction, e.g. save and publish. */
  status?: StatusAction | undefined;
  /**
   * Schedules the language's publication in the same transaction (save, then schedule;
   * docs/adr/0021). Needs `pages.publish`, like publishing.
   */
  schedule?: { at: Date; queue: PublishQueue } | undefined;
  /** The blocks and features this instance offers, see pagesSetup. */
  offer: BlockOffer;
}

export interface SaveResult {
  /** Status of the language version afterwards. */
  status: ContentStatus;
  /** Whether the content went into the working copy (the language is or was live). */
  workingCopy: boolean;
  /** Whether the saved slug differs from the one edited before. */
  slugChanged: boolean;
  /** When the language is now scheduled to be published, if this save scheduled it. */
  scheduledAt?: Date;
}

/** Fields whose values differ, for the audit log and the snapshot view (names only). */
function changedFields(before: PageContent, after: PageContent): string[] {
  const fields: string[] = [];
  if (before.title !== after.title) fields.push('title');
  if (before.slug !== after.slug) fields.push('slug');
  if (!sameJson(before.seo, after.seo)) fields.push('seo');
  if (!sameJson(before.blocks, after.blocks)) fields.push('blocks');
  return fields;
}

/**
 * Validates submitted content: the title, the slug format, the SEO fields and the blocks on
 * offer. `stored` are the blocks that may come back unchanged although their type is no longer
 * offered (docs/adr/0009).
 */
function parseContent(
  input: ContentInput,
  offer: BlockOffer,
  stored: readonly Block[],
): PageContent {
  const errors: string[] = [];
  const attempt = <T>(run: () => T): T | undefined => {
    try {
      return run();
    } catch (error) {
      if (error instanceof PageError && error.code === 'invalid') {
        errors.push(...(error.details.fields ?? []));
        return undefined;
      }
      throw error;
    }
  };
  const title = attempt(() => parseTitle(input.title));
  const seo = attempt(() => parseSeo(input.seo));
  const blocks = attempt(() =>
    parseBlocks(input.blocks, offer, new Map(stored.map((b) => [b.id, b]))),
  );
  if (!isSlug(input.slug)) errors.push('slug');
  if (errors.length > 0 || !title || !seo || !blocks) {
    throw new PageError('invalid', { fields: [...new Set(errors)] });
  }
  return { title, slug: input.slug, seo, blocks };
}

interface LanguageState {
  row: TranslationRow;
  copy: CopyRow | undefined;
}

/**
 * Locks a language (its translation row, then its working copy) for the transaction. Before
 * that, the keys of the catalog types its blocks may name (`lockTypeKeys`).
 */
async function lockLanguage(tx: Executor, pageId: string, locale: string): Promise<LanguageState> {
  await lockTypeKeys(tx, 'use');
  const row = await findTranslation(tx, pageId, locale, true);
  if (!row) throw new PageError('not_found');
  return { row, copy: await findCopy(tx, 'page', pageId, locale, true) };
}

/** Refuses a change based on an older version than the one the language has now. */
function checkVersion(state: LanguageState, version: string | undefined): void {
  const current = (state.copy?.updatedAt ?? state.row.updatedAt).toISOString();
  if (version && version !== current) throw new PageError('edit_conflict');
}

/** Media of a content with the OG fallback (the first image when there is no OG image). */
async function usesOf(db: Executor, content: PageContent): Promise<MediaUse[]> {
  return withOgFallback(db, contentMediaUses(content), content.seo.ogImage);
}

/**
 * Form fields of blocks that name a record that does not exist (posts, regions, entities,
 * catalog types, categories and items).
 */
async function unknownReferences(tx: Executor, blocks: readonly Block[]): Promise<string[]> {
  return [
    ...(await unknownBlockReferences(tx, blocks)),
    ...(await unknownNetworkReferences(tx, blocks)),
    ...(await unknownCatalogReferences(tx, blocks)),
  ];
}

/**
 * Stores edited content of a language: into its working copy when the language is live (or has
 * a working copy already), else into the language version itself, which is not online. Content
 * equal to the language version removes the working copy: nothing is left to publish.
 */
async function storeContent(
  tx: Executor,
  pageId: string,
  locale: string,
  state: LanguageState,
  content: PageContent,
  uses: readonly MediaUse[],
  actor: Actor,
  entry: { action: 'pages.update' | 'pages.rollback'; details?: Record<string, unknown> },
): Promise<{ workingCopy: boolean; slugChanged: boolean }> {
  const { row, copy } = state;
  const own = await rowContent(tx, row);
  const before = copy ? readContent(copy.content) : own;
  if (content.slug !== row.slug) await checkSlug(tx, locale, content.slug, pageId);
  // Featured-posts and latest-posts blocks may only name posts and categories that exist, the
  // service network block only regions and legal entities that exist.
  const unknown = await unknownReferences(tx, content.blocks);
  if (unknown.length > 0) throw new PageError('invalid', { fields: unknown });
  const intoCopy = row.status === 'published' || copy !== undefined;
  if (intoCopy) {
    if (!sameJson(content, own)) {
      await writeCopy(tx, 'page', pageId, locale, content, actor);
    } else if (copy) {
      await removeCopies(tx, 'page', pageId, [locale]);
      // Back to what the language itself says: AI text of the working copy went with it.
      await restoreAiText(tx, 'page', pageId, locale);
    }
    await writeUsages(tx, pageId, locale, unionUses(await usesOf(tx, own), uses));
  } else {
    await writeContent(tx, row.id, content, actor);
    await writeUsages(tx, pageId, locale, uses);
  }
  await touchPage(tx, pageId);
  const fields = changedFields(before, content);
  if (fields.length > 0 || entry.action === 'pages.rollback') {
    await audit(tx, {
      action: entry.action,
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale, fields, workingCopy: intoCopy, ...entry.details },
      ip: actor.ip,
    });
  }
  return { workingCopy: intoCopy, slugChanged: content.slug !== before.slug };
}

/** Logs that a language's scheduled publication went away without running. */
async function auditUnschedule(
  tx: Executor,
  pageId: string,
  locale: string,
  removed: { publishAt: Date } | undefined,
  reason: 'cancelled' | 'published' | 'unpublished' | 'discarded',
  actor: Actor,
): Promise<void> {
  if (!removed) return;
  await audit(tx, {
    action: 'pages.unschedule',
    actorId: actor.id,
    targetType: 'page',
    targetId: pageId,
    details: { locale, at: removed.publishAt.toISOString(), reason },
    ip: actor.ip,
  });
}

/**
 * The review of AI text (chapter 14, "审核"; docs/adr/0078): a language whose text an AI wrote
 * — a translation — goes live only after someone who may publish confirmed having reviewed
 * it. Checked where a language is published and where its publication is scheduled:
 * `publishLocked` is the one publish path, so the publish buttons, save-and-publish and a
 * scheduled publication at its time all pass here, whether the ai module is on or off.
 */
function requireReviewed(row: TranslationRow): void {
  if (aiStateOf(row) === 'draft') throw new PageError('ai_unreviewed');
}

/**
 * Publishes a locked language: its working copy, or the language version itself when it is not
 * live. What must still hold is checked again (slug, block references, media); then the content
 * goes live, the working copy is removed and a snapshot is stored. A slug change of a live
 * address is logged here (`pages.slug_change`), for the redirects of the seo item. This is the
 * one publish path (docs/adr/0020): by hand, and at the time of a scheduled publication, whose
 * `claim` must still be current (docs/adr/0021). A publication by hand takes the place of a
 * pending schedule.
 */
async function publishLocked(
  tx: Executor,
  pageId: string,
  locale: string,
  state: LanguageState,
  actor: Actor,
  claim?: ScheduleClaim,
): Promise<{ revisionId: string; slugChanged: boolean }> {
  const { row, copy } = state;
  const part = { type: 'page' as const, id: pageId, locale };
  // A stale job stops here, before anything else is checked or recorded.
  const scheduled = claim ? await claimSchedule(tx, part, claim) : undefined;
  requireReviewed(row);
  if (!copy && row.status === 'published') throw new PageError('no_changes');
  const own = await rowContent(tx, row);
  const content = copy ? readContent(copy.content) : own;
  if (content.slug !== row.slug) {
    await checkSlug(tx, locale, content.slug, pageId, { copies: false });
  }
  const unknown = await unknownReferences(tx, content.blocks);
  if (unknown.length > 0) throw new PageError('invalid', { fields: unknown });
  const webhook = await trackContent(tx, { type: 'page', id: pageId });
  const addresses = await addressesBefore(tx, part, locale);

  const previous = await latestRevision(tx, 'page', pageId, locale);
  if (!previous && row.status === 'published') {
    // Published before working copies existed: keep the version that goes away in the history.
    await addRevision(
      tx,
      'page',
      pageId,
      locale,
      { content: own, shared: {} },
      row.updatedBy,
      row.publishedAt ?? row.updatedAt,
    );
  }
  const liveSlug = row.status === 'published' ? row.slug : (previous?.slug ?? null);
  await writeContent(tx, row.id, content, actor, 'publish');
  await writeUsages(tx, pageId, locale, await usesOf(tx, content));
  if (copy) await removeCopies(tx, 'page', pageId, [locale]);
  await forgetAiBefore(tx, 'page', pageId, locale);
  // AI translations made from this language out of other text may be out of date now.
  await noteSourcePublished(tx, 'page', pageId, locale, content);
  const revisionId = await addRevision(
    tx,
    'page',
    pageId,
    locale,
    { content, shared: {} },
    actor.id,
  );
  await touchPage(tx, pageId);
  await audit(tx, {
    action: 'pages.publish',
    actorId: actor.id,
    targetType: 'page',
    targetId: pageId,
    details: {
      locale,
      from: row.status,
      to: 'published',
      workingCopy: copy !== undefined,
      revisionId,
      ...(scheduled && { scheduled: { id: scheduled.id, at: scheduled.publishAt.toISOString() } }),
    },
    ip: actor.ip,
  });
  if (!claim) {
    await auditUnschedule(
      tx,
      pageId,
      locale,
      await removeSchedule(tx, 'page', pageId, locale),
      'published',
      actor,
    );
  }
  const slugChanged = liveSlug !== null && liveSlug !== content.slug;
  if (slugChanged) {
    await audit(tx, {
      action: 'pages.slug_change',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale, from: liveSlug, to: content.slug, published: true },
      ip: actor.ip,
    });
  }
  // A live address that moved, and the last one of a language that was offline, get a 301; no
  // redirect entry starts at a live address (docs/adr/0023, 0041).
  await recordPublication(tx, { type: 'page', id: pageId }, locale, addresses, actor);
  // Its addresses in every language (hreflang), and the move of this one's (docs/adr/0022).
  await webhook?.emit('content.published', { locale, moved: true });
  return { revisionId, slugChanged };
}

/** Applies a status action to a locked language, through its working copy when it has one. */
async function applyAction(
  tx: Executor,
  pageId: string,
  locale: string,
  action: StatusAction,
  actor: Actor,
): Promise<ContentStatus> {
  const state = await lockLanguage(tx, pageId, locale);
  const { row, copy } = state;
  if (action === 'publish') {
    await publishLocked(tx, pageId, locale, state, actor);
    return 'published';
  }
  if (!canAct(row.status, copyState(copy ? [copy] : []), action)) {
    throw new PageError('invalid_status');
  }
  if (copy && (action === 'submit' || action === 'withdraw')) {
    const to = action === 'submit' ? 'in_review' : 'draft';
    await setCopyStatus(tx, [copy.id], to, actor);
    await touchPage(tx, pageId);
    await audit(tx, {
      action: 'pages.status',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale, from: copy.status, to, workingCopy: true },
      ip: actor.ip,
    });
    return row.status;
  }
  const to = TRANSITIONS[action].to;
  const webhook =
    action === 'unpublish' ? await trackContent(tx, { type: 'page', id: pageId }) : null;
  if (action === 'unpublish') await keepAddress(tx, { type: 'page', id: pageId }, locale);
  await tx
    .update(schema.pagesTranslations)
    .set({ ...statusFields(action), updatedBy: actor.id, updatedAt: sql`now()` })
    .where(eq(schema.pagesTranslations.id, row.id));
  await touchPage(tx, pageId);
  await auditStatus(tx, pageId, locale, row.status, to, actor);
  await webhook?.emit('content.unpublished', { locale });
  if (action === 'unpublish') {
    // Taking a language offline is a decision of its own: it must not come back at the time
    // of a publication scheduled before (docs/adr/0021).
    const removed = await removeSchedule(tx, 'page', pageId, locale);
    await auditUnschedule(tx, pageId, locale, removed, 'unpublished', actor);
  }
  return to;
}

/**
 * Schedules the publication of a locked language at `at` (docs/adr/0021): there must be
 * something to publish, as for the publish button. Returns the job a reschedule made stale.
 */
async function scheduleLocked(
  tx: Executor,
  pageId: string,
  locale: string,
  schedule: { at: Date; queue: PublishQueue },
  actor: Actor,
): Promise<string | undefined> {
  const { row, copy } = await lockLanguage(tx, pageId, locale);
  requireReviewed(row);
  if (!canAct(row.status, copyState(copy ? [copy] : []), 'publish')) {
    throw new PageError('no_changes');
  }
  const { previous } = await writeSchedule(
    tx,
    schedule.queue,
    { type: 'page', id: pageId, locale },
    schedule.at,
    actor,
  );
  await touchPage(tx, pageId);
  await audit(tx, {
    action: 'pages.schedule',
    actorId: actor.id,
    targetType: 'page',
    targetId: pageId,
    details: {
      locale,
      at: schedule.at.toISOString(),
      ...(previous && { previousAt: previous.publishAt.toISOString() }),
    },
    ip: actor.ip,
  });
  return previous?.jobId;
}

async function saveContent(
  ctx: MediaContext,
  pageId: string,
  locale: string,
  content: PageContent,
  actor: Actor,
  options: {
    version?: string | undefined;
    status?: StatusAction | undefined;
    schedule?: { at: Date; queue: PublishQueue } | undefined;
    entry: { action: 'pages.update' | 'pages.rollback'; details?: Record<string, unknown> };
  },
): Promise<SaveResult> {
  const { schedule } = options;
  if (schedule && !schedulable(schedule.at)) {
    throw new PageError('schedule_past', { fields: ['scheduleAt'] });
  }
  const uses = await usesOf(ctx.db, content);
  await prepareMedia(ctx, uses);
  let stale: string | undefined;
  let result: SaveResult;
  try {
    result = await ctx.db.transaction(async (tx) => {
      const state = await lockLanguage(tx, pageId, locale);
      checkVersion(state, options.version);
      const stored = await storeContent(
        tx,
        pageId,
        locale,
        state,
        content,
        uses,
        actor,
        options.entry,
      );
      const status = options.status
        ? await applyAction(tx, pageId, locale, options.status, actor)
        : state.row.status;
      if (schedule) stale = await scheduleLocked(tx, pageId, locale, schedule, actor);
      return { status, ...stored, ...(schedule && { scheduledAt: schedule.at }) };
    });
  } catch (error) {
    if (error instanceof PageError) throw error;
    return slugRace(error);
  }
  if (schedule) await cancelStaleJobs(schedule.queue, [stale], warn);
  return result;
}

const warn = (message: string, fields: Record<string, unknown>) => log('warn', message, fields);

/**
 * Saves the content of one language (and optionally changes its status). Validation covers the
 * title, the slug (format, reserved, unique in the language), the SEO fields, the blocks on
 * offer and the media they use. A live language keeps its live content: the save goes into its
 * working copy, which is published later (docs/adr/0020).
 */
export async function saveTranslation(
  ctx: MediaContext,
  pageId: string,
  locale: string,
  input: ContentInput,
  actor: Actor,
  options: SaveOptions,
): Promise<SaveResult> {
  const current = await getTranslation(ctx.db, pageId, locale);
  const content = parseContent(input, options.offer, [
    ...current.blocks,
    // The blocks of the language version itself keep their IDs too, e.g. when an edit of the
    // working copy goes back to what is live.
    ...(current.workingCopy ? await storedBlocks(ctx.db, current.id) : []),
  ]);
  return saveContent(ctx, pageId, locale, content, actor, {
    version: options.version,
    status: options.status,
    schedule: options.schedule,
    entry: { action: 'pages.update' },
  });
}

async function auditStatus(
  tx: Executor,
  pageId: string,
  locale: string,
  from: ContentStatus,
  to: ContentStatus,
  actor: Actor,
): Promise<void> {
  const action = to === 'unpublished' ? 'pages.unpublish' : 'pages.status';
  await audit(tx, {
    action,
    actorId: actor.id,
    targetType: 'page',
    targetId: pageId,
    details: { locale, from, to },
    ip: actor.ip,
  });
}

/** Changes the status of one language without saving content. */
export async function changeStatus(
  db: Database,
  pageId: string,
  locale: string,
  action: StatusAction,
  actor: Actor,
): Promise<ContentStatus> {
  try {
    return await db.transaction((tx) => applyAction(tx, pageId, locale, action, actor));
  } catch (error) {
    if (error instanceof PageError) throw error;
    return slugRace(error);
  }
}

/**
 * Publishes one language from its working copy, or the language version itself when it is not
 * live (docs/adr/0020). The editor's publish buttons and scheduled publishing both end here: a
 * scheduled run passes its `schedule` claim, and a stale one throws StaleSchedule without
 * publishing anything (docs/adr/0021).
 */
export async function publishPage(
  db: Database,
  pageId: string,
  locale: string,
  actor: Actor,
  options: { schedule?: ScheduleClaim } = {},
): Promise<{ revisionId: string }> {
  try {
    return await db.transaction(async (tx) => {
      const state = await lockLanguage(tx, pageId, locale);
      const { revisionId } = await publishLocked(
        tx,
        pageId,
        locale,
        state,
        actor,
        options.schedule,
      );
      return { revisionId };
    });
  } catch (error) {
    if (error instanceof PageError) throw error;
    return slugRace(error);
  }
}

/**
 * Confirms that someone reviewed the AI text of a language (chapter 14, "审核"): from then on
 * it can be published and scheduled like any other. For users who may publish. Edits by hand
 * afterwards leave it reviewed.
 */
export async function reviewPage(
  db: Database,
  pageId: string,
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
    const state = await lockLanguage(tx, pageId, locale);
    const { row } = state;
    if (aiStateOf(row) !== 'draft') throw new PageError('ai_not_draft');
    checkVersion(state, version);
    const reviewedAt = await confirmReview(tx, 'page', row.id, actor.id);
    await audit(tx, {
      action: 'pages.ai_review',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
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
export async function keepPageTranslation(
  db: Database,
  pageId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const kept = await clearStaleMark(tx, 'page', pageId, locale, async (from) => {
      const source = await findTranslation(tx, pageId, from);
      return source ? rowContent(tx, source) : null;
    });
    if (!kept) throw new PageError('not_found');
    await audit(tx, {
      action: 'pages.translation_keep',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale, from: kept.from },
      ip: actor.ip,
    });
  });
}

/** The content of a language as its editor shows it, and its title; null without the language. */
export async function pageSource(
  db: Executor,
  pageId: string,
  locale: string,
): Promise<{ title: string; content: PageContent; mediaIds: string[]; version: string } | null> {
  const row = await findTranslation(db, pageId, locale);
  if (!row) return null;
  const copy = await findCopy(db, 'page', pageId, locale);
  const content = copy ? readContent(copy.content) : await rowContent(db, row);
  return {
    title: content.title,
    content,
    version: (copy?.updatedAt ?? row.updatedAt).toISOString(),
    mediaIds: [...new Set(contentMediaUses(content).map((use) => use.ref.mediaId))],
  };
}

/** `slug`, or `slug-2`, `slug-3` … — the first one no page of the language has and none reserves. */
async function freeSlug(tx: Executor, locale: string, slug: string): Promise<string> {
  for (let n = 1; n <= 50; n += 1) {
    const candidate = n === 1 ? slug : `${slug.slice(0, 90)}-${n}`;
    try {
      await checkSlug(tx, locale, candidate);
      return candidate;
    } catch (error) {
      if (!(error instanceof PageError)) throw error;
      if (error.code !== 'slug_taken' && error.code !== 'slug_reserved') throw error;
    }
  }
  throw new PageError('slug_taken', { fields: ['slug'] });
}

/**
 * Writes an AI translation into a language of a page (chapter 14, "翻译的调用与写入";
 * docs/adr/0078), in the caller's transaction: a language that does not exist yet is created
 * as a draft; one that exists gets its texts and blocks replaced — in its working copy when it
 * is live, so the live content stays. The blocks are those of the source language with new
 * IDs: their structure was saved by an editor, only their words are new, and each is checked
 * against its schema again. The language is an AI draft afterwards.
 *
 * Locks are taken in the order of a save — the catalog type keys, the language row, its
 * working copy; the page row is written last (`touchPage`) — so a save of the same language
 * at the same moment waits instead of deadlocking (docs/adr/0081, B14). Before the target, the
 * source language's row is locked for sharing: it cannot be published while its text is
 * compared with what was translated (B3). A target that is not what the run was asked to
 * write — there or not, and the version agreed to — is refused with `edit_conflict` (B4).
 */
export async function writeAiPageTranslation(
  tx: Executor,
  pageId: string,
  input: {
    from: string;
    hash: string;
    locale: string;
    /** Its slug is what a new language version gets; one that exists keeps its own. */
    content: PageContent;
    translationId?: string;
    expect?: AiTargetExpectation;
  },
  actor: Actor,
  details: Record<string, unknown> = {},
): Promise<{ created: boolean }> {
  const { locale, from } = input;
  await requireLanguage(tx, locale);
  const title = parseTitle(input.content.title);
  const blocks = rebuiltBlocks(input.content.blocks, randomUUID);
  if (!blocks) throw new PageError('invalid', { fields: ['blocks'] });
  const origin = { source: 'ai', translatedFrom: from, ...details };
  await lockTypeKeys(tx, 'use');
  await tx
    .select({ id: schema.pagesTranslations.id })
    .from(schema.pagesTranslations)
    .where(
      and(eq(schema.pagesTranslations.entityId, pageId), eq(schema.pagesTranslations.locale, from)),
    )
    .for('share');
  const source = await pageSource(tx, pageId, from);
  const changed = source !== null && textFingerprint('page', source.content) !== input.hash;
  const row = await findTranslation(tx, pageId, locale, true);
  const copy = row ? await findCopy(tx, 'page', pageId, locale, true) : undefined;
  if (
    input.expect &&
    !targetStillExpected(
      input.expect,
      row ? (copy?.updatedAt ?? row.updatedAt).toISOString() : null,
    )
  ) {
    throw new PageError('edit_conflict');
  }
  let workingCopy = false;
  if (!row) {
    // No language row to hold: the page row keeps two creations apart, as in `createTranslation`.
    const [page] = await tx
      .select({ id: schema.pages.id })
      .from(schema.pages)
      .where(eq(schema.pages.id, pageId))
      .for('update');
    if (!page) throw new PageError('not_found');
    if (await findTranslation(tx, pageId, locale)) throw new PageError('edit_conflict');
    const seo = parseSeo({ ...input.content.seo, canonical: '' });
    if (!isSlug(input.content.slug)) throw new PageError('invalid', { fields: ['slug'] });
    const slug = await freeSlug(tx, locale, input.content.slug);
    const content: PageContent = { title, slug, seo, blocks };
    const unknown = await unknownReferences(tx, blocks);
    if (unknown.length > 0) throw new PageError('invalid', { fields: unknown });
    const [created] = await tx
      .insert(schema.pagesTranslations)
      .values({
        entityId: pageId,
        locale,
        slug,
        title,
        seo,
        source: 'ai',
        createdBy: actor.id,
        updatedBy: actor.id,
      })
      .returning({ id: schema.pagesTranslations.id });
    await writeContent(tx, created!.id, content, actor);
    await writeUsages(tx, pageId, locale, await usesOf(tx, content));
    await touchPage(tx, pageId);
    await audit(tx, {
      action: 'pages.translation_create',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale, slug, ...origin },
      ip: actor.ip,
    });
  } else {
    const before = copy ? readContent(copy.content) : await rowContent(tx, row);
    const content: PageContent = {
      title,
      slug: before.slug,
      seo: parseSeo({ ...input.content.seo, canonical: before.seo.canonical }),
      blocks,
    };
    const stored = await storeContent(
      tx,
      pageId,
      locale,
      { row, copy },
      content,
      await usesOf(tx, content),
      actor,
      {
        action: 'pages.update',
        details: origin,
      },
    );
    workingCopy = stored.workingCopy;
    // The translation says exactly what the live language says: no working copy is left, and
    // the language stays what it was.
    if (workingCopy && !(await findCopy(tx, 'page', pageId, locale))) return { created: false };
  }
  await markAiText(tx, 'page', pageId, locale, {
    from,
    hash: input.hash,
    changed,
    workingCopy,
    ...(input.translationId && { translationId: input.translationId }),
  });
  return { created: !row };
}

/** Throws away a language's working copy; the live version stays as it is. */
export async function discardWorkingCopy(
  db: Database,
  pageId: string,
  locale: string,
  actor: Actor,
  options: { version?: string | undefined } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    const state = await lockLanguage(tx, pageId, locale);
    checkVersion(state, options.version);
    if (!state.copy) throw new PageError('no_changes');
    await removeCopies(tx, 'page', pageId, [locale]);
    await restoreAiText(tx, 'page', pageId, locale);
    await writeUsages(tx, pageId, locale, await usesOf(tx, await rowContent(tx, state.row)));
    await touchPage(tx, pageId);
    await audit(tx, {
      action: 'pages.discard',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale },
      ip: actor.ip,
    });
    if (state.row.status === 'published') {
      // Nothing is left to publish: the schedule has no purpose any more (docs/adr/0021).
      const removed = await removeSchedule(tx, 'page', pageId, locale);
      await auditUnschedule(tx, pageId, locale, removed, 'discarded', actor);
    }
  });
}

/**
 * Cancels a language's scheduled publication, waiting or failed (docs/adr/0021); the content
 * stays as it is. Its job is cancelled after the change committed.
 */
export async function unschedulePage(
  db: Database,
  queue: PublishQueue,
  pageId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  const removed = await db.transaction(async (tx) => {
    await lockLanguage(tx, pageId, locale);
    const row = await removeSchedule(tx, 'page', pageId, locale);
    if (!row) throw new PageError('not_scheduled');
    await touchPage(tx, pageId);
    await auditUnschedule(tx, pageId, locale, row, 'cancelled', actor);
    return row;
  });
  await cancelStaleJobs(queue, [removed.jobId], warn);
}

/** Version snapshots of a language, newest first. */
export async function pageRevisions(
  db: Executor,
  pageId: string,
  locale: string,
): Promise<RevisionSummary[]> {
  if (!isUuid(pageId)) return [];
  return listRevisions(db, 'page', pageId, locale);
}

export interface PageRevision extends RevisionSummary {
  content: PageContent;
  /** Fields that differ from what the editor edits now. */
  changed: string[];
}

/** One snapshot of a language, compared with what the editor edits now. */
export async function getPageRevision(
  db: Executor,
  pageId: string,
  locale: string,
  revisionId: string,
): Promise<PageRevision> {
  const current = await getTranslation(db, pageId, locale);
  const revision = await findRevision(db, 'page', pageId, locale, revisionId);
  if (!revision) throw new PageError('revision_not_found');
  const content = readContent(revision.snapshot.content);
  return {
    id: revision.id,
    publishedAt: revision.publishedAt,
    publishedBy: revision.publishedBy,
    title: revision.title,
    slug: revision.slug,
    content,
    changed: changedFields(current, content),
  };
}

/**
 * Loads a snapshot into the working copy (chapter 6: rollback never changes the live version);
 * it is reviewed and published like any edit. The same checks as a save apply; block types no
 * longer offered come back as they were.
 */
export async function rollbackTranslation(
  ctx: MediaContext,
  pageId: string,
  locale: string,
  revisionId: string,
  actor: Actor,
  options: { version?: string | undefined; offer: BlockOffer },
): Promise<SaveResult> {
  const current = await getTranslation(ctx.db, pageId, locale);
  const revision = await findRevision(ctx.db, 'page', pageId, locale, revisionId);
  if (!revision) throw new PageError('revision_not_found');
  const snapshot = readContent(revision.snapshot.content);
  const content = parseContent(snapshot, options.offer, [...current.blocks, ...snapshot.blocks]);
  return saveContent(ctx, pageId, locale, content, actor, {
    version: options.version,
    entry: {
      action: 'pages.rollback',
      details: { revisionId, revisionPublishedAt: revision.publishedAt.toISOString() },
    },
  });
}

/** Makes a page the home page (`/{locale}`); the previous home page becomes an ordinary page. */
export async function setHomePage(db: Database, pageId: string, actor: Actor): Promise<void> {
  if (!isUuid(pageId)) throw new PageError('not_found');
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:pages:home'))`);
    const [page] = await tx
      .select({ id: schema.pages.id, isHome: schema.pages.isHome })
      .from(schema.pages)
      .where(eq(schema.pages.id, pageId))
      .for('update');
    if (!page) throw new PageError('not_found');
    if (page.isHome) return;
    const [home] = await tx
      .select({ id: schema.pages.id })
      .from(schema.pages)
      .where(eq(schema.pages.isHome, true));
    // Both pages change address: the new home page moves to `/{locale}`, the old one away.
    const webhooks = [
      await trackContent(tx, { type: 'page', id: pageId }),
      home ? await trackContent(tx, { type: 'page', id: home.id }) : null,
    ];
    const previous = await tx
      .update(schema.pages)
      .set({ isHome: false, updatedAt: sql`now()` })
      .where(eq(schema.pages.isHome, true))
      .returning({ id: schema.pages.id });
    await tx
      .update(schema.pages)
      .set({ isHome: true, updatedAt: sql`now()` })
      .where(eq(schema.pages.id, pageId));
    await audit(tx, {
      action: 'pages.home',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { previous: previous[0]?.id ?? null },
      ip: actor.ip,
    });
    for (const webhook of webhooks) await webhook?.emit('content.published', { locale: null });
    await claimAddresses(tx, { type: 'page', id: pageId }, actor);
    if (home) await claimAddresses(tx, { type: 'page', id: home.id }, actor);
  });
}

/** Menu items that link to a page, by label in the primary language. */
async function navigationLinks(tx: Executor, pageId: string): Promise<string[]> {
  const rows = await tx
    .select({ menu: schema.navItems.menu, label: schema.navItems.label })
    .from(schema.navItems)
    .where(eq(schema.navItems.pageId, pageId));
  const { primary } = (await instanceSettings(tx)).languages;
  return rows.map((r) => `${r.menu}: ${r.label[primary] ?? Object.values(r.label)[0] ?? ''}`);
}

/** Deletes one language version with its blocks; the last one is refused (delete the page). */
export async function deleteTranslation(
  db: Database,
  pageId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  if (!isUuid(pageId)) throw new PageError('not_found');
  await db.transaction(async (tx) => {
    const [page] = await tx
      .select({ id: schema.pages.id })
      .from(schema.pages)
      .where(eq(schema.pages.id, pageId))
      .for('update');
    if (!page) throw new PageError('not_found');
    const row = await findTranslation(tx, pageId, locale, true);
    if (!row) throw new PageError('not_found');
    const [others] = await tx
      .select({ n: count() })
      .from(schema.pagesTranslations)
      .where(
        and(eq(schema.pagesTranslations.entityId, pageId), ne(schema.pagesTranslations.id, row.id)),
      );
    if ((others?.n ?? 0) === 0) throw new PageError('last_translation');
    // Only a live language leaves addresses behind (its own, and hreflang of the others).
    const webhook =
      row.status === 'published' ? await trackContent(tx, { type: 'page', id: pageId }) : null;
    const gone = await goneAddresses(tx, { type: 'page', id: pageId }, [locale]);
    await tx.delete(schema.pagesTranslations).where(eq(schema.pagesTranslations.id, row.id));
    await removeHistory(tx, 'page', pageId, locale);
    await clearMediaUsages(tx, target(pageId, locale));
    await touchPage(tx, pageId);
    await audit(tx, {
      action: 'pages.translation_delete',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { locale, slug: row.slug, title: row.title, status: row.status },
      ip: actor.ip,
    });
    await webhook?.emit('content.deleted', { locale });
    // Its address answers 410 from now on (docs/adr/0023).
    await recordGone(tx, gone, actor, { type: 'page', id: pageId });
  });
}

/**
 * Deletes a page with every language version. The home page and pages that menus link to are
 * refused, so neither the home address nor a menu item is left pointing nowhere.
 */
export async function deletePage(db: Database, pageId: string, actor: Actor): Promise<void> {
  if (!isUuid(pageId)) throw new PageError('not_found');
  await db.transaction(async (tx) => {
    const [page] = await tx
      .select({ id: schema.pages.id, isHome: schema.pages.isHome })
      .from(schema.pages)
      .where(eq(schema.pages.id, pageId))
      .for('update');
    if (!page) throw new PageError('not_found');
    if (page.isHome) throw new PageError('home_page');
    const links = await navigationLinks(tx, pageId);
    if (links.length > 0) throw new PageError('in_navigation', { items: links });
    const versions = await tx
      .select({
        locale: schema.pagesTranslations.locale,
        slug: schema.pagesTranslations.slug,
        status: schema.pagesTranslations.status,
      })
      .from(schema.pagesTranslations)
      .where(eq(schema.pagesTranslations.entityId, pageId));
    const webhook = versions.some((v) => v.status === 'published')
      ? await trackContent(tx, { type: 'page', id: pageId })
      : null;
    const gone = await goneAddresses(tx, { type: 'page', id: pageId });
    await clearMediaUsages(tx, target(pageId));
    await removeHistory(tx, 'page', pageId);
    try {
      await tx.delete(schema.pages).where(eq(schema.pages.id, pageId));
    } catch (error) {
      // A menu item was added meanwhile (nav_items.page_id is ON DELETE RESTRICT).
      if (pgError(error).code === '23503') throw new PageError('in_navigation', { items: [] });
      throw error;
    }
    await audit(tx, {
      action: 'pages.delete',
      actorId: actor.id,
      targetType: 'page',
      targetId: pageId,
      details: { versions },
      ip: actor.ip,
    });
    await webhook?.emit('content.deleted', { locale: null });
    // Its addresses answer 410 from now on (docs/adr/0023).
    await recordGone(tx, gone, actor, { type: 'page', id: pageId });
  });
}
