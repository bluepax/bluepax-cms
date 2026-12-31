// Posts (docs/spec/README.md chapters 6, 7 and 17; docs/adr/0010, 0020). Each content language is
// a translation row with its own slug, title, excerpt, rich text body, key takeaways, SEO fields,
// status and dates; cover, categories, tags and authors are shared by all languages. The status
// is managed per language with the same rules as pages. Live data only changes when a language
// is published: edits of a live language go into its working copy (`PostContent`), edits of the
// shared fields while any language is live into theirs (`PostShared`); publishing a language
// writes both through `writeContent` / `writeShared` and stores a version snapshot.
import {
  richTextMedia,
  richTextCatalogItems,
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
  type Localized,
  type PostSource,
  type SeoFields,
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
import { instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import { trackContent } from '../../webhooks/outbox.ts';
import { clearMediaUsages, type MediaContext } from '../media/library.ts';
import { sameJson } from '../pages/blocks.ts';
import { authorOfUser } from './authors.ts';
import {
  changedFields,
  checkSlug,
  contentSetup,
  fieldChecks,
  ogImageUse,
  optionalText,
  parseSeo,
  prepareMedia,
  requireLanguage,
  requiredText,
  uniqueRace,
  writeUsages,
  type Actor,
  type Language,
  type MediaUse,
} from './common.ts';
import {
  addressesBefore,
  goneAddresses,
  keepAddress,
  recordGone,
  recordPublication,
} from '../seo/auto.ts';
import { postBodyText } from '../../search/text.ts';
import { containsFolded } from '../../search/admin.ts';
import {
  aiStateOf,
  clearStaleMark,
  forgetAiBefore,
  markAiText as markAiTextOf,
  noteSourcePublished,
  restoreAiText,
  staleOf,
  targetStillExpected,
  textFingerprint,
  type AiState,
  type AiTargetExpectation,
  type StaleMark,
} from '../../content/ai-text.ts';
import { PostError } from './errors.ts';
import { blockUses, navUses } from './references.ts';
import { missingCatalogItems } from '../catalog/references.ts';

export const TITLE_MAX_LENGTH = 200;
export const EXCERPT_MAX_LENGTH = 1000;
export const TAKEAWAY_MAX_LENGTH = 300;
export const MAX_TAKEAWAYS = 10;
export const MAX_CATEGORIES = 10;
export const MAX_TAGS = 50;
export const MAX_AUTHORS = 10;
/** Catalog items a post relates to (docs/adr/0040). */
export const MAX_CATALOG_ITEMS = 12;

const target = (postId: string, locale?: string) => ({
  module: 'posts',
  targetType: 'post',
  targetId: postId,
  ...(locale !== undefined && { locale }),
});

// ---------------------------------------------------------------------------------------------
// Instance context

export interface PostsSetup {
  languages: Language[];
  primary: string;
  frontendBaseUrl: string;
  /** Route templates, for the address preview. */
  routes: RouteTemplates;
  /**
   * Reserved slugs: the configured ones, and under `routes` the fixed segments of the route
   * templates and the catalog type keys.
   */
  reserved: { configured: string[]; routes: string[] };
  /** The site's time zone, which scheduled publications are entered and shown in. */
  timeZone: string;
}

export async function postsSetup(db: Executor): Promise<PostsSetup> {
  const config = await instanceSettings(db);
  return {
    languages: config.languages.content.map((l) => ({ code: l.code, dir: l.dir })),
    primary: config.languages.primary,
    frontendBaseUrl: config.frontend.baseUrl,
    routes: config.frontend.routes,
    reserved: {
      configured: config.frontend.reservedSlugs,
      routes: [...routeFixedSegments(config.frontend.routes), ...(await catalogTypeKeys(db))],
    },
    timeZone: config.site.timezone,
  };
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface LanguageStatus {
  locale: string;
  status: ContentStatus;
  /**
   * Review state of the language's unpublished changes — its working copy and that of the
   * shared fields; null without any.
   */
  copy: DraftStatus | null;
  /** The language's scheduled publication; null without one (docs/adr/0021). */
  schedule: ScheduleMark | null;
  /** How far an AI text is: a draft still to review, or reviewed; null when written by hand. */
  ai: AiState | null;
  /** An AI translation whose source language was published with other text since. */
  stale: boolean;
}

export { aiStateOf, type AiState };

export interface PostListItem {
  id: string;
  /** The language listed; null when the post has no version in it (`missing`). */
  locale: string | null;
  title: string;
  slug: string | null;
  status: ContentStatus | null;
  /** Unpublished changes of the listed language (see LanguageStatus.copy); null without. */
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
  categoryIds: string[];
}

export interface PostFilter {
  locale: string;
  /**
   * A status, `missing` (posts without this language), `scheduled` (languages with a scheduled
   * publication, failed ones too) or undefined for all. `in_review` also lists languages whose
   * working copy is in review.
   */
  status?: ContentStatus | 'missing' | 'scheduled';
  categoryId?: string;
  /** Part of the title or slug. */
  query?: string;
  page?: number;
  pageSize?: number;
}

/** Review state of a language's working copy parts: its own and the shared one. */
function languageCopy(parts: Map<string, DraftStatus> | undefined, locale: string) {
  const states = [parts?.get(locale), parts?.get(SHARED)].filter((s) => s !== undefined);
  return copyState(states.map((status) => ({ status })));
}

async function languageStatuses(db: Executor, ids: string[]) {
  const map = new Map<string, (LanguageStatus & { title: string })[]>();
  if (ids.length === 0) return map;
  const t = schema.postsTranslations;
  const rows = await db
    .select({
      postId: t.entityId,
      locale: t.locale,
      status: t.status,
      title: t.title,
      source: t.source,
      aiReviewedAt: t.aiReviewedAt,
      translatedFrom: t.translatedFrom,
      sourceChangedAt: t.sourceChangedAt,
    })
    .from(t)
    .where(inArray(t.entityId, ids))
    .orderBy(asc(t.locale));
  const copies = await copyStates(db, 'post', ids);
  const schedules = await scheduleMarks(db, 'post', ids);
  for (const { source, aiReviewedAt, translatedFrom, sourceChangedAt, ...row } of rows) {
    const copy = languageCopy(copies.get(row.postId), row.locale);
    const schedule = schedules.get(row.postId)?.get(row.locale) ?? null;
    const ai = aiStateOf({ source, aiReviewedAt });
    const stale = staleOf({ translatedFrom, sourceChangedAt }) !== null;
    map.set(row.postId, [...(map.get(row.postId) ?? []), { ...row, copy, schedule, ai, stale }]);
  }
  return map;
}

/** A scheduled publication of the language row `t`. */
function hasSchedule(t: typeof schema.postsTranslations) {
  const p = schema.publishSchedules;
  return exists(
    sql`(select 1 from ${p} where ${p.entityType} = 'post' and ${p.entityId} = ${t.entityId} and ${p.locale} = ${t.locale})`,
  );
}

/** A working copy of the language row `t` (or of its post's shared fields) in review. */
function copyInReview(t: typeof schema.postsTranslations) {
  const d = schema.drafts;
  return exists(
    sql`(select 1 from ${d} where ${d.entityType} = 'post' and ${d.entityId} = ${t.entityId} and ${d.locale} in (${t.locale}, '') and ${d.status} = 'in_review')`,
  );
}

async function linkedIds(
  db: Executor,
  kind: 'category' | 'tag' | 'author',
  postIds: string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (postIds.length === 0) return map;
  const l =
    kind === 'category'
      ? { table: schema.postCategoryLinks, id: schema.postCategoryLinks.categoryId }
      : kind === 'tag'
        ? { table: schema.postTagLinks, id: schema.postTagLinks.tagId }
        : { table: schema.postAuthorLinks, id: schema.postAuthorLinks.authorId };
  const rows = await db
    .select({ postId: l.table.postId, id: l.id })
    .from(l.table)
    .where(inArray(l.table.postId, postIds))
    .orderBy(asc(l.table.postId), asc(l.table.sortOrder));
  for (const row of rows) map.set(row.postId, [...(map.get(row.postId) ?? []), row.id]);
  return map;
}

export async function listPosts(
  db: Executor,
  filter: PostFilter,
): Promise<{ items: PostListItem[]; total: number; page: number; pageSize: number }> {
  const pageSize = Math.min(Math.max(filter.pageSize ?? 50, 1), 200);
  const page = Math.max(filter.page ?? 1, 1);
  const query = filter.query?.trim();
  const t = schema.postsTranslations;
  const matches = (q: string) => containsFolded([t.title, t.slug], q);
  const inCategory =
    filter.categoryId && isUuid(filter.categoryId)
      ? exists(
          db
            .select({ one: sql`1` })
            .from(schema.postCategoryLinks)
            .where(
              and(
                eq(schema.postCategoryLinks.postId, schema.posts.id),
                eq(schema.postCategoryLinks.categoryId, filter.categoryId),
              ),
            ),
        )
      : filter.categoryId
        ? sql`false`
        : undefined;

  let rows: Omit<
    PostListItem,
    'languages' | 'categoryIds' | 'copy' | 'schedule' | 'ai' | 'stale'
  >[];
  let total: number;
  if (filter.status === 'missing') {
    const where = and(
      notExists(
        db
          .select({ one: sql`1` })
          .from(t)
          .where(and(eq(t.entityId, schema.posts.id), eq(t.locale, filter.locale))),
      ),
      query
        ? exists(
            db
              .select({ one: sql`1` })
              .from(t)
              .where(and(eq(t.entityId, schema.posts.id), matches(query))),
          )
        : undefined,
      inCategory,
    );
    const [n] = await db.select({ n: count() }).from(schema.posts).where(where);
    total = n?.n ?? 0;
    const found = await db
      .select({ id: schema.posts.id, updatedAt: schema.posts.updatedAt })
      .from(schema.posts)
      .where(where)
      .orderBy(desc(schema.posts.updatedAt), desc(schema.posts.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    rows = found.map((row) => ({
      ...row,
      locale: null,
      title: '',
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
      query ? matches(query) : undefined,
      inCategory,
    );
    const [n] = await db
      .select({ n: count() })
      .from(t)
      .innerJoin(schema.posts, eq(schema.posts.id, t.entityId))
      .where(where);
    total = n?.n ?? 0;
    rows = await db
      .select({
        id: schema.posts.id,
        locale: t.locale,
        title: t.title,
        slug: t.slug,
        status: t.status,
        publishedAt: t.publishedAt,
        updatedAt: t.updatedAt,
      })
      .from(t)
      .innerJoin(schema.posts, eq(schema.posts.id, t.entityId))
      .where(where)
      .orderBy(desc(t.updatedAt), desc(t.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
  }
  const ids = rows.map((r) => r.id);
  const [languages, categories] = await allQueries(db, [
    () => languageStatuses(db, ids),
    () => linkedIds(db, 'category', ids),
  ]);
  return {
    items: rows.map((row) => {
      const versions = languages.get(row.id) ?? [];
      const own = versions.find((v) => v.locale === row.locale);
      return {
        ...row,
        // A post without this language is shown with the title of another one.
        title: row.locale ? row.title : (versions[0]?.title ?? ''),
        copy: own?.copy ?? null,
        schedule: own?.schedule ?? null,
        ai: own?.ai ?? null,
        stale: own?.stale ?? false,
        languages: versions.map(({ locale, status, copy, schedule, ai, stale }) => ({
          locale,
          status,
          copy,
          schedule,
          stale,
          ai,
        })),
        categoryIds: categories.get(row.id) ?? [],
      };
    }),
    total,
    page,
    pageSize,
  };
}

/** Fields shared by all languages of a post. */
export interface PostShared {
  /** Media ID of the cover image. */
  cover: string | null;
  /** In order; the first one is the main category. */
  categoryIds: string[];
  tagIds: string[];
  /** In the order they are credited. */
  authorIds: string[];
  /** Catalog items the post relates to, in the order they are shown (docs/adr/0040). */
  catalogItemIds: string[];
}

export interface TranslationSummary extends LanguageStatus {
  title: string;
  slug: string;
}

/**
 * A post as the editor edits it: the shared fields of their working copy when there is one,
 * else the live ones. `updatedAt` is the version of those shared fields.
 */
export interface PostSummary extends PostShared {
  id: string;
  createdAt: Date;
  /** Version of the shared fields as edited: changes only when they change. */
  updatedAt: Date;
  /** Unpublished changes of the shared fields (docs/adr/0020); null without. */
  sharedCopy: { status: DraftStatus; updatedAt: Date } | null;
  translations: TranslationSummary[];
}

async function sharedOf(db: Executor, postId: string, cover: string | null): Promise<PostShared> {
  // In a transaction when a post is saved (savePost).
  const [categories, tags, authors, items] = await allQueries(db, [
    () => linkedIds(db, 'category', [postId]),
    () => linkedIds(db, 'tag', [postId]),
    () => linkedIds(db, 'author', [postId]),
    () =>
      db
        .select({ id: schema.postCatalogItems.itemId })
        .from(schema.postCatalogItems)
        .where(eq(schema.postCatalogItems.postId, postId))
        .orderBy(asc(schema.postCatalogItems.sortOrder)),
  ]);
  return {
    cover,
    categoryIds: categories.get(postId) ?? [],
    tagIds: tags.get(postId) ?? [],
    authorIds: authors.get(postId) ?? [],
    catalogItemIds: items.map((row) => row.id),
  };
}

const storedIds = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** Stored shared fields (working copy or snapshot). */
export function readShared(value: unknown): PostShared {
  const stored = (value ?? {}) as Partial<Record<keyof PostShared, unknown>>;
  return {
    cover: typeof stored.cover === 'string' ? stored.cover : null,
    categoryIds: storedIds(stored.categoryIds),
    tagIds: storedIds(stored.tagIds),
    authorIds: storedIds(stored.authorIds),
    // Absent in working copies and snapshots from before the field existed.
    catalogItemIds: storedIds(stored.catalogItemIds),
  };
}

export async function getPost(db: Executor, id: string): Promise<PostSummary> {
  if (!isUuid(id)) throw new PostError('not_found');
  const [row] = await db.select().from(schema.posts).where(eq(schema.posts.id, id));
  if (!row) throw new PostError('not_found');
  const t = schema.postsTranslations;
  const [translations, copies, sharedCopy, schedules] = await allQueries(db, [
    () =>
      db
        .select({
          locale: t.locale,
          status: t.status,
          title: t.title,
          slug: t.slug,
          source: t.source,
          aiReviewedAt: t.aiReviewedAt,
          translatedFrom: t.translatedFrom,
          sourceChangedAt: t.sourceChangedAt,
        })
        .from(t)
        .where(eq(t.entityId, id))
        .orderBy(asc(t.locale)),
    () => copyStates(db, 'post', [id]),
    () => findCopy(db, 'post', id, SHARED),
    () => scheduleMarks(db, 'post', [id]),
  ]);
  return {
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: sharedCopy?.updatedAt ?? row.updatedAt,
    ...(sharedCopy ? readShared(sharedCopy.content) : await sharedOf(db, id, row.cover)),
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

/** The editable content of one language (shared fields are on the post itself). */
export interface PostContent {
  title: string;
  slug: string;
  excerpt: string;
  body: RichTextDoc;
  keyTakeaways: string[];
  seo: SeoFields;
}

/** A language's working copy: its content, and a publication date that applies when published. */
export interface PostCopy extends PostContent {
  /** ISO 8601; set by users who may publish, applied at publication (docs/adr/0020). */
  publishedAt?: string;
}

/**
 * One language as the editor edits it: the content of its working copy when there is one, else
 * of the language version itself. `updatedAt` is the version of that content.
 */
export interface PostTranslation extends PostContent {
  id: string;
  postId: string;
  locale: string;
  status: ContentStatus;
  source: PostSource;
  /** Who confirmed having reviewed the AI text, and when; null before that and for manual text. */
  aiReview: { at: Date; by: string | null } | null;
  /** Set while this AI translation may be out of date (chapter 14, "可能已过时"). */
  stale: StaleMark | null;
  publishedAt: Date | null;
  /** A publication date waiting in the working copy; null without. */
  pendingPublishedAt: Date | null;
  modifiedAt: Date | null;
  unpublishedAt: Date | null;
  updatedAt: Date;
  updatedBy: string | null;
  workingCopy: { status: DraftStatus; createdAt: Date; updatedAt: Date } | null;
  /** When the language version itself (the live one, when published) last changed. */
  liveUpdatedAt: Date;
  /** The language's scheduled publication (docs/adr/0021); null without one. */
  schedule: ScheduleInfo | null;
}

async function findTranslation(db: Executor, postId: string, locale: string, lock = false) {
  if (!isUuid(postId)) return undefined;
  const t = schema.postsTranslations;
  const query = db
    .select()
    .from(t)
    .where(and(eq(t.entityId, postId), eq(t.locale, locale)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

type TranslationRow = typeof schema.postsTranslations.$inferSelect;

/** The content of the language version itself (live when it is published). */
function rowContent(row: TranslationRow): PostContent {
  const seo = seoSchema.safeParse(row.seo);
  const body = richTextWithCardsSchema.safeParse(row.body);
  return {
    title: row.title,
    slug: row.slug,
    excerpt: row.excerpt,
    body: body.success ? body.data : (row.body as RichTextDoc),
    keyTakeaways: row.keyTakeaways,
    seo: seo.success ? seo.data : row.seo,
  };
}

/** A stored PostContent (working copy or snapshot) in its current schema form. */
export function readContent(value: unknown): PostCopy {
  const stored = (value ?? {}) as Partial<Record<keyof PostCopy, unknown>>;
  const seo = seoSchema.safeParse(stored.seo);
  const body = richTextWithCardsSchema.safeParse(stored.body);
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return {
    title: text(stored.title),
    slug: text(stored.slug),
    excerpt: text(stored.excerpt),
    body: body.success ? body.data : EMPTY_RICH_TEXT,
    keyTakeaways: storedIds(stored.keyTakeaways),
    seo: seo.success ? seo.data : emptySeo(),
    ...(typeof stored.publishedAt === 'string' && { publishedAt: stored.publishedAt }),
  };
}

/** The content alone, without a pending publication date. */
function contentOf(copy: PostCopy): PostContent {
  return {
    title: copy.title,
    slug: copy.slug,
    excerpt: copy.excerpt,
    body: copy.body,
    keyTakeaways: copy.keyTakeaways,
    seo: copy.seo,
  };
}

export async function getPostTranslation(
  db: Executor,
  postId: string,
  locale: string,
): Promise<PostTranslation> {
  const row = await findTranslation(db, postId, locale);
  if (!row) throw new PostError('not_found');
  const copy = await findCopy(db, 'post', postId, locale);
  const stored = copy ? readContent(copy.content) : undefined;
  const editorId = copy ? copy.updatedBy : row.updatedBy;
  const [editor] = editorId
    ? await db
        .select({ name: schema.users.displayName })
        .from(schema.users)
        .where(eq(schema.users.id, editorId))
    : [];
  const [reviewer] = row.aiReviewedBy
    ? await db
        .select({ name: schema.users.displayName })
        .from(schema.users)
        .where(eq(schema.users.id, row.aiReviewedBy))
    : [];
  return {
    id: row.id,
    postId: row.entityId,
    locale: row.locale,
    ...(stored ? contentOf(stored) : rowContent(row)),
    status: row.status,
    source: row.source,
    aiReview: row.aiReviewedAt ? { at: row.aiReviewedAt, by: reviewer?.name ?? null } : null,
    stale: staleOf(row),
    publishedAt: row.publishedAt,
    pendingPublishedAt: stored?.publishedAt ? new Date(stored.publishedAt) : null,
    modifiedAt: row.modifiedAt,
    unpublishedAt: row.unpublishedAt,
    updatedAt: copy?.updatedAt ?? row.updatedAt,
    updatedBy: editor?.name ?? null,
    workingCopy: copy
      ? { status: copy.status, createdAt: copy.createdAt, updatedAt: copy.updatedAt }
      : null,
    liveUpdatedAt: row.updatedAt,
    schedule: await scheduleInfo(db, 'post', postId, locale),
  };
}

/** One language of a post for the Management API: the version itself and its working copy. */
export interface PostLanguageVersions {
  locale: string;
  status: ContentStatus;
  source: PostSource;
  /** When the AI text was confirmed as reviewed; null before that and for manual text. */
  aiReviewedAt: Date | null;
  publishedAt: Date | null;
  modifiedAt: Date | null;
  unpublishedAt: Date | null;
  updatedAt: Date;
  content: PostContent;
  workingCopy: {
    status: DraftStatus;
    createdAt: Date;
    updatedAt: Date;
    /** A publication date that applies when the copy is published. */
    publishedAt: Date | null;
    content: PostContent;
  } | null;
  schedule: ScheduleInfo | null;
}

interface CopyOf<T> {
  status: DraftStatus;
  createdAt: Date;
  updatedAt: Date;
  content: T;
}

/**
 * A post with its live shared fields and every language as stored, each next to its working
 * copy (docs/adr/0049); null when there is no such post. Reads only.
 */
export async function postVersions(
  db: Executor,
  id: string,
): Promise<{
  id: string;
  createdAt: Date;
  updatedAt: Date;
  shared: PostShared;
  sharedWorkingCopy: CopyOf<PostShared> | null;
  translations: PostLanguageVersions[];
} | null> {
  if (!isUuid(id)) return null;
  const [post] = await db.select().from(schema.posts).where(eq(schema.posts.id, id));
  if (!post) return null;
  const t = schema.postsTranslations;
  const rows = await db.select().from(t).where(eq(t.entityId, id)).orderBy(asc(t.locale));
  const sharedCopy = await findCopy(db, 'post', id, SHARED);
  const translations: PostLanguageVersions[] = [];
  for (const row of rows) {
    const copy = await findCopy(db, 'post', id, row.locale);
    const stored = copy ? readContent(copy.content) : undefined;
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
      workingCopy:
        copy && stored
          ? {
              status: copy.status,
              createdAt: copy.createdAt,
              updatedAt: copy.updatedAt,
              publishedAt: stored.publishedAt ? new Date(stored.publishedAt) : null,
              content: contentOf(stored),
            }
          : null,
      schedule: await scheduleInfo(db, 'post', id, row.locale),
    });
  }
  return {
    id: post.id,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    shared: await sharedOf(db, id, post.cover),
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

/** Posts with their title and slug per language, e.g. for the navigation editor. */
export async function postOptions(db: Executor) {
  const t = schema.postsTranslations;
  const rows = await db
    .select({ id: t.entityId, locale: t.locale, title: t.title, slug: t.slug, status: t.status })
    .from(t)
    .orderBy(asc(t.title));
  const posts = new Map<
    string,
    { id: string; titles: Localized; slugs: Localized; published: string[] }
  >();
  for (const row of rows) {
    const post = posts.get(row.id) ?? { id: row.id, titles: {}, slugs: {}, published: [] };
    post.titles[row.locale] = row.title;
    post.slugs[row.locale] = row.slug;
    if (row.status === 'published') post.published.push(row.locale);
    posts.set(row.id, post);
  }
  return [...posts.values()];
}

export interface PickedPost {
  id: string;
  /** Title in the requested language, else in another one (`locale` says which). */
  title: string;
  locale: string;
  /** Status in the requested language; null when the post has no version in it. */
  status: ContentStatus | null;
  publishedAt: Date | null;
}

/**
 * Posts for the post pickers of page blocks: by IDs, or the latest ones matching a category
 * and a search, with the title in the given language where there is one.
 */
export async function pickPosts(
  db: Executor,
  options: {
    locale: string;
    ids?: string[];
    categoryId?: string | null;
    query?: string;
    limit?: number;
  },
): Promise<PickedPost[]> {
  const t = schema.postsTranslations;
  const ids = options.ids?.filter(isUuid);
  if (options.ids && ids!.length === 0) return [];
  let postIds: string[];
  if (ids) {
    postIds = ids;
  } else {
    const query = options.query?.trim();
    const rows = await db
      .selectDistinct({ id: schema.posts.id, updatedAt: schema.posts.createdAt })
      .from(schema.posts)
      .innerJoin(t, eq(t.entityId, schema.posts.id))
      .where(
        and(
          query ? containsFolded([t.title, t.slug], query) : undefined,
          options.categoryId && isUuid(options.categoryId)
            ? exists(
                db
                  .select({ one: sql`1` })
                  .from(schema.postCategoryLinks)
                  .where(
                    and(
                      eq(schema.postCategoryLinks.postId, schema.posts.id),
                      eq(schema.postCategoryLinks.categoryId, options.categoryId),
                    ),
                  ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(schema.posts.createdAt))
      .limit(Math.min(Math.max(options.limit ?? 50, 1), 100));
    postIds = rows.map((r) => r.id);
  }
  if (postIds.length === 0) return [];
  const versions = await db
    .select({
      id: t.entityId,
      locale: t.locale,
      title: t.title,
      status: t.status,
      publishedAt: t.publishedAt,
    })
    .from(t)
    .where(inArray(t.entityId, postIds))
    .orderBy(asc(t.locale));
  const byPost = new Map<string, typeof versions>();
  for (const v of versions) byPost.set(v.id, [...(byPost.get(v.id) ?? []), v]);
  return postIds.flatMap((id) => {
    const list = byPost.get(id) ?? [];
    const own = list.find((v) => v.locale === options.locale);
    const shown = own ?? list[0];
    if (!shown) return [];
    return [
      {
        id,
        title: shown.title,
        locale: shown.locale,
        status: own?.status ?? null,
        publishedAt: own?.publishedAt ?? null,
      },
    ];
  });
}

// ---------------------------------------------------------------------------------------------
// Writing

const idList = (max: number) =>
  z
    .array(z.uuid())
    .max(max)
    .transform((values) => [...new Set(values)]);

const sharedSchema = z.strictObject({
  cover: z.uuid().nullable(),
  categoryIds: idList(MAX_CATEGORIES),
  tagIds: idList(MAX_TAGS),
  authorIds: idList(MAX_AUTHORS),
  // Optional, so a client from before the field existed can still save.
  catalogItemIds: idList(MAX_CATALOG_ITEMS).default([]),
});

const takeawaysSchema = z
  .array(z.string().trim().max(TAKEAWAY_MAX_LENGTH))
  .transform((values) => values.filter(Boolean))
  .pipe(z.array(z.string()).max(MAX_TAKEAWAYS));

function parseBody(value: unknown): RichTextDoc {
  const body = richTextWithCardsSchema.safeParse(value ?? EMPTY_RICH_TEXT);
  if (!body.success) throw new PostError('invalid', { fields: ['body'] });
  return body.data;
}

function parseShared(value: unknown): PostShared {
  const shared = sharedSchema.safeParse(value);
  if (!shared.success) {
    throw new PostError('invalid', {
      fields: [...new Set(shared.error.issues.map((i) => String(i.path[0] ?? 'shared')))],
    });
  }
  return shared.data;
}

/** The publication date as submitted: a past moment, or null for "when first published". */
function parsePublishedAt(value: string | null): Date | null {
  if (value === null || value === '') return null;
  const date = new Date(value);
  // A future date would be scheduled publishing, which follows in M2.
  if (Number.isNaN(date.getTime()) || date.getTime() > Date.now() + 60_000) {
    throw new PostError('invalid', { fields: ['publishedAt'] });
  }
  if (date.getUTCFullYear() < 1900) throw new PostError('invalid', { fields: ['publishedAt'] });
  return date;
}

function contentMediaUses(content: Pick<PostContent, 'seo' | 'body'>): MediaUse[] {
  return [
    ...richTextMedia(content.body).map((mediaId) => ({
      ref: { mediaId, field: 'body', kind: 'image' as const },
      formField: 'body',
    })),
    ...ogImageUse(content.seo.ogImage),
  ];
}

/**
 * The cover is the OG image of every language without its own (chapter 6), so it gets the
 * purpose `og`: the 1200×630 JPG that the Delivery API returns is derived from it (chapter 10).
 */
function sharedMediaUses(shared: PostShared): MediaUse[] {
  return shared.cover
    ? [
        {
          ref: { mediaId: shared.cover, field: 'cover', kind: 'image', purpose: 'og' },
          formField: 'cover',
        },
      ]
    : [];
}

/** Catalog items that the body shows as cards must exist; they are locked like linked records. */
async function requireCards(tx: Executor, body: RichTextDoc): Promise<void> {
  const missing = await missingCatalogItems(tx, richTextCatalogItems(body));
  if (missing.size > 0) throw new PostError('invalid', { fields: ['body'] });
}

/**
 * Locks the categories, tags, authors and catalog items of the shared fields; unknown ones
 * fail.
 */
async function requireLinked(tx: Executor, shared: PostShared): Promise<void> {
  const missing: string[] = [];
  const check = async (
    ids: string[],
    table:
      | typeof schema.postCategories
      | typeof schema.tags
      | typeof schema.authors
      | typeof schema.catalogItems,
    field: string,
  ) => {
    if (ids.length === 0) return;
    const rows = await tx
      .select({ id: table.id })
      .from(table)
      .where(inArray(table.id, ids))
      .for('key share');
    if (rows.length !== ids.length) missing.push(field);
  };
  await check(shared.categoryIds, schema.postCategories, 'categoryIds');
  await check(shared.tagIds, schema.tags, 'tagIds');
  await check(shared.authorIds, schema.authors, 'authorIds');
  await check(shared.catalogItemIds, schema.catalogItems, 'catalogItemIds');
  if (missing.length > 0) throw new PostError('invalid', { fields: missing });
}

async function writeLinks(tx: Executor, postId: string, shared: PostShared): Promise<void> {
  await tx.delete(schema.postCategoryLinks).where(eq(schema.postCategoryLinks.postId, postId));
  await tx.delete(schema.postTagLinks).where(eq(schema.postTagLinks.postId, postId));
  await tx.delete(schema.postAuthorLinks).where(eq(schema.postAuthorLinks.postId, postId));
  await tx.delete(schema.postCatalogItems).where(eq(schema.postCatalogItems.postId, postId));
  if (shared.catalogItemIds.length > 0) {
    await tx
      .insert(schema.postCatalogItems)
      .values(shared.catalogItemIds.map((itemId, sortOrder) => ({ postId, itemId, sortOrder })));
  }
  if (shared.categoryIds.length > 0) {
    await tx
      .insert(schema.postCategoryLinks)
      .values(
        shared.categoryIds.map((categoryId, sortOrder) => ({ postId, categoryId, sortOrder })),
      );
  }
  if (shared.tagIds.length > 0) {
    await tx
      .insert(schema.postTagLinks)
      .values(shared.tagIds.map((tagId, sortOrder) => ({ postId, tagId, sortOrder })));
  }
  if (shared.authorIds.length > 0) {
    await tx
      .insert(schema.postAuthorLinks)
      .values(shared.authorIds.map((authorId, sortOrder) => ({ postId, authorId, sortOrder })));
  }
}

/**
 * Writes the shared fields of a post: the cover with its media usage and the links. Callers
 * hold the post's row lock and have validated the fields. Publishing the shared fields' working
 * copy and saving a post that is not live both end here.
 */
async function writeShared(tx: Executor, postId: string, shared: PostShared): Promise<void> {
  await requireLinked(tx, shared);
  await tx
    .update(schema.posts)
    .set({ cover: shared.cover, updatedAt: sql`now()` })
    .where(eq(schema.posts.id, postId));
  await writeLinks(tx, postId, shared);
  await writeUsages(tx, target(postId, ''), sharedMediaUses(shared));
}

interface DateChange {
  /** The publication date to store; undefined keeps the stored one. */
  publishedAt?: Date | null;
  /** Whether the live content changed (dateModified). */
  liveChanged: boolean;
}

/**
 * Writes the content of one language: the translation row and its dates. Callers hold the row
 * lock and have validated the content. Publishing a working copy and saving a language that is
 * not live both end here.
 */
async function writeContent(
  tx: Executor,
  translationId: string,
  content: PostContent,
  actor: Actor,
  dates: DateChange,
  statusChange?: StatusAction,
): Promise<void> {
  const t = schema.postsTranslations;
  const publishedAt =
    statusChange === 'publish'
      ? // The first publication sets the date; later ones keep it.
        dates.publishedAt === undefined || dates.publishedAt === null
        ? sql`coalesce(${t.publishedAt}, now())`
        : dates.publishedAt
      : dates.publishedAt;
  await tx
    .update(t)
    .set({
      title: content.title,
      slug: content.slug,
      excerpt: content.excerpt,
      body: content.body,
      keyTakeaways: content.keyTakeaways,
      seo: content.seo,
      // Searched together with the row's own texts (docs/adr/0024).
      bodyText: postBodyText(content.body),
      updatedBy: actor.id,
      updatedAt: sql`now()`,
      ...(publishedAt !== undefined && { publishedAt }),
      ...((statusChange === 'publish' || dates.liveChanged) && { modifiedAt: sql`now()` }),
      ...(statusChange && { status: TRANSITIONS[statusChange].to }),
      ...(statusChange === 'unpublish' && { unpublishedAt: sql`now()` }),
    })
    .where(eq(t.id, translationId));
}

export interface NewTranslation {
  locale: string;
  title: string;
  slug: string;
}

/**
 * Creates a post with its first language version, as a draft. The author linked to the
 * creator's account is credited by default.
 */
export async function createPost(
  ctx: MediaContext,
  input: NewTranslation,
  actor: Actor,
): Promise<string> {
  const title = requiredText(input.title, 'title', TITLE_MAX_LENGTH);
  try {
    return await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      await checkSlug(tx, 'post', input.locale, input.slug);
      const [post] = await tx
        .insert(schema.posts)
        .values({ createdBy: actor.id })
        .returning({ id: schema.posts.id });
      const id = post!.id;
      await tx.insert(schema.postsTranslations).values({
        entityId: id,
        locale: input.locale,
        slug: input.slug,
        title,
        body: EMPTY_RICH_TEXT,
        bodyText: '',
        seo: emptySeo(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      const author = await authorOfUser(tx, actor.id);
      if (author) {
        await tx
          .insert(schema.postAuthorLinks)
          .values({ postId: id, authorId: author, sortOrder: 0 });
      }
      await audit(tx, {
        action: 'posts.create',
        actorId: actor.id,
        targetType: 'post',
        targetId: id,
        details: { locale: input.locale, slug: input.slug },
        ip: actor.ip,
      });
      return id;
    });
  } catch (error) {
    if (error instanceof PostError) throw error;
    return uniqueRace('post', error);
  }
}

/**
 * Adds a language version to a post, as a draft. With `copyFrom`, the excerpt, body and key
 * takeaways of that language are copied to start the translation from.
 */
export async function createPostTranslation(
  ctx: MediaContext,
  postId: string,
  input: NewTranslation & { copyFrom?: string | undefined },
  actor: Actor,
): Promise<void> {
  const title = requiredText(input.title, 'title', TITLE_MAX_LENGTH);
  await getPost(ctx.db, postId);
  let copied: Pick<PostContent, 'excerpt' | 'body' | 'keyTakeaways'> = {
    excerpt: '',
    body: EMPTY_RICH_TEXT,
    keyTakeaways: [],
  };
  // A copy of an AI draft nobody reviewed is one itself: copying is no way around the review.
  let unreviewed = false;
  if (input.copyFrom) {
    // The version its editor shows: the working copy when there is one.
    const source = await getPostTranslation(ctx.db, postId, input.copyFrom).catch(
      (error: unknown) => {
        if (error instanceof PostError) throw new PostError('invalid', { fields: ['copyFrom'] });
        throw error;
      },
    );
    copied = {
      excerpt: source.excerpt,
      body: parseBody(source.body),
      keyTakeaways: source.keyTakeaways,
    };
    unreviewed = source.source === 'ai' && source.aiReview === null;
  }
  const uses = contentMediaUses({ body: copied.body, seo: emptySeo() });
  await prepareMedia(ctx, uses);
  try {
    await ctx.db.transaction(async (tx) => {
      await requireLanguage(tx, input.locale);
      const [post] = await tx
        .select({ id: schema.posts.id })
        .from(schema.posts)
        .where(eq(schema.posts.id, postId))
        .for('update');
      if (!post) throw new PostError('not_found');
      if (await findTranslation(tx, postId, input.locale)) {
        throw new PostError('translation_exists', { fields: ['locale'] });
      }
      await checkSlug(tx, 'post', input.locale, input.slug, postId);
      await tx.insert(schema.postsTranslations).values({
        entityId: postId,
        locale: input.locale,
        slug: input.slug,
        title,
        ...copied,
        bodyText: postBodyText(copied.body),
        seo: emptySeo(),
        ...(unreviewed && { source: 'ai' as const }),
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      await writeUsages(tx, target(postId, input.locale), uses);
      await audit(tx, {
        action: 'posts.translation_create',
        actorId: actor.id,
        targetType: 'post',
        targetId: postId,
        details: {
          locale: input.locale,
          slug: input.slug,
          ...(input.copyFrom && { copyFrom: input.copyFrom }),
        },
        ip: actor.ip,
      });
    });
  } catch (error) {
    if (error instanceof PostError) throw error;
    uniqueRace('post', error);
  }
}

export interface PostInput {
  title: string;
  slug: string;
  excerpt: string;
  /** Rich text as submitted; see richTextWithCardsSchema. */
  body: unknown;
  keyTakeaways: string[];
  /** SEO fields as submitted; see seoSchema. */
  seo: unknown;
  /**
   * The publication date as submitted (ISO 8601, empty for "when first published"); undefined
   * leaves it unchanged. Only for users who may publish.
   */
  publishedAt?: string | null | undefined;
  /** The shared fields, when the editor changed them; undefined leaves them unchanged. */
  shared?: unknown;
}

export interface SaveOptions {
  /**
   * `updatedAt` of the language version the editor opened (ISO 8601): its working copy when
   * there is one, else the language version. If someone saved, published, discarded or rolled
   * back since, the save is refused with `edit_conflict` (409).
   */
  version?: string | undefined;
  /** `updatedAt` of the shared fields the editor opened (PostSummary), checked the same way. */
  sharedVersion?: string | undefined;
  /** A status change in the same transaction, e.g. save and publish. */
  status?: StatusAction | undefined;
  /**
   * Publishing and scheduling: the other published languages the shared changes may reach (see
   * publishPost).
   */
  confirmShared?: readonly string[] | 'all' | undefined;
  /**
   * Schedules the language's publication in the same transaction (save, then schedule;
   * docs/adr/0021). Needs `posts.publish`, like publishing.
   */
  schedule?: { at: Date; queue: PublishQueue } | undefined;
}

export interface SaveResult {
  /** Status of the language version afterwards. */
  status: ContentStatus;
  /** Whether the language's content went into its working copy (it is or was live). */
  workingCopy: boolean;
  /** Whether the saved slug differs from the one edited before. */
  slugChanged: boolean;
  /** When the language is now scheduled to be published, if this save scheduled it. */
  scheduledAt?: Date;
  /** The version of the language after this save: what a review right after it confirms. */
  version: string;
}

interface ParsedPost {
  content: PostContent;
  shared: PostShared | undefined;
  /** undefined: unchanged; null: "when first published". */
  publishedAt: Date | null | undefined;
}

function parsePostInput(input: PostInput): ParsedPost {
  const checks = fieldChecks();
  const title = checks.attempt(() => requiredText(input.title, 'title', TITLE_MAX_LENGTH));
  const excerpt = checks.attempt(() => optionalText(input.excerpt, 'excerpt', EXCERPT_MAX_LENGTH));
  const body = checks.attempt(() => parseBody(input.body));
  const takeaways = takeawaysSchema.safeParse(input.keyTakeaways);
  if (!takeaways.success) checks.fail('keyTakeaways');
  const seo = checks.attempt(() => parseSeo(input.seo));
  const shared =
    input.shared === undefined ? undefined : checks.attempt(() => parseShared(input.shared));
  const publishedAt =
    input.publishedAt === undefined
      ? undefined
      : checks.attempt(() => parsePublishedAt(input.publishedAt ?? null));
  if (!isSlug(input.slug)) checks.fail('slug');
  checks.throwIfFailed();
  return {
    content: {
      title: title!,
      slug: input.slug,
      excerpt: excerpt!,
      body: body!,
      keyTakeaways: takeaways.data!,
      seo: seo!,
    },
    shared,
    publishedAt,
  };
}

interface PostState {
  /** The post row (live shared fields), locked. */
  post: { cover: string | null; updatedAt: Date };
  sharedCopy: CopyRow | undefined;
}

interface LanguageState {
  row: TranslationRow;
  copy: CopyRow | undefined;
}

/** Locks a post's shared fields: the post row, then their working copy. */
async function lockPost(tx: Executor, postId: string): Promise<PostState> {
  if (!isUuid(postId)) throw new PostError('not_found');
  const [post] = await tx
    .select({ updatedAt: schema.posts.updatedAt, cover: schema.posts.cover })
    .from(schema.posts)
    .where(eq(schema.posts.id, postId))
    .for('update');
  if (!post) throw new PostError('not_found');
  return { post, sharedCopy: await findCopy(tx, 'post', postId, SHARED, true) };
}

/** Locks a language: its translation row, then its working copy. Lock the post first. */
async function lockLanguage(tx: Executor, postId: string, locale: string): Promise<LanguageState> {
  const row = await findTranslation(tx, postId, locale, true);
  if (!row) throw new PostError('not_found');
  return { row, copy: await findCopy(tx, 'post', postId, locale, true) };
}

const versionOf = (copy: CopyRow | undefined, own: Date) => (copy?.updatedAt ?? own).toISOString();

/** Languages of a post that are live. */
async function publishedLocales(tx: Executor, postId: string): Promise<string[]> {
  const t = schema.postsTranslations;
  const rows = await tx
    .select({ locale: t.locale })
    .from(t)
    .where(and(eq(t.entityId, postId), eq(t.status, 'published')))
    .orderBy(asc(t.locale));
  return rows.map((r) => r.locale);
}

/**
 * Stores edited content of a language and, when given, the shared fields. A live language (or
 * one with a working copy) keeps its content and gets the edit in its working copy; the shared
 * fields do the same while any language is live (or they have a working copy). Content equal to
 * what is stored removes the working copy: nothing is left to publish.
 */
async function storePost(
  tx: Executor,
  postId: string,
  locale: string,
  states: { post: PostState; language: LanguageState },
  parsed: ParsedPost,
  uses: readonly MediaUse[],
  actor: Actor,
  options: { sharedVersion?: string | undefined },
  entry: { action: 'posts.update' | 'posts.rollback'; details?: Record<string, unknown> },
): Promise<{ workingCopy: boolean; slugChanged: boolean }> {
  const { post, sharedCopy } = states.post;
  const { row, copy } = states.language;
  const { content, shared } = parsed;

  // Shared fields: changed compared with what the editor opened?
  const liveShared = await sharedOf(tx, postId, post.cover);
  const editedShared = sharedCopy ? readShared(sharedCopy.content) : liveShared;
  const sharedFields = shared ? changedFields({ ...editedShared }, { ...shared }) : [];
  if (
    sharedFields.length > 0 &&
    options.sharedVersion &&
    versionOf(sharedCopy, post.updatedAt) !== options.sharedVersion
  ) {
    throw new PostError('edit_conflict');
  }

  // The language's own fields.
  await requireCards(tx, content.body);
  const own = rowContent(row);
  const before = copy ? readContent(copy.content) : { ...own };
  if (content.slug !== row.slug) await checkSlug(tx, 'post', locale, content.slug, postId);
  const intoCopy = row.status === 'published' || copy !== undefined;
  const contentFields = changedFields({ ...contentOf(before) }, { ...content });
  let dateChanged: boolean;
  if (intoCopy) {
    // A live version keeps its date until published; clearing it there has no effect.
    const pending =
      parsed.publishedAt === undefined
        ? before.publishedAt
        : parsed.publishedAt === null || parsed.publishedAt.getTime() === row.publishedAt?.getTime()
          ? undefined
          : parsed.publishedAt.toISOString();
    dateChanged = pending !== before.publishedAt;
    const stored: PostCopy = { ...content, ...(pending !== undefined && { publishedAt: pending }) };
    if (pending !== undefined || !sameJson(content, own)) {
      await writeCopy(tx, 'post', postId, locale, stored, actor);
    } else if (copy) {
      await removeCopies(tx, 'post', postId, [locale]);
      // Back to what the language itself says: AI text of the working copy went with it.
      await restoreAiText(tx, 'post', postId, locale);
    }
    await writeUsages(tx, target(postId, locale), unionUses(contentMediaUses(own), uses));
  } else {
    // Not live: the version itself changes. A published one keeps its date (not this branch).
    const date = parsed.publishedAt;
    dateChanged = date !== undefined && date?.getTime() !== row.publishedAt?.getTime();
    await writeContent(tx, row.id, content, actor, { publishedAt: date, liveChanged: false });
    await writeUsages(tx, target(postId, locale), uses);
  }

  if (shared && sharedFields.length > 0) {
    await requireLinked(tx, shared);
    const live = await publishedLocales(tx, postId);
    if (live.length > 0 || sharedCopy) {
      if (!sameJson(shared, liveShared)) {
        await writeCopy(tx, 'post', postId, SHARED, shared, actor);
      } else if (sharedCopy) {
        await removeCopies(tx, 'post', postId, [SHARED]);
      }
      await writeUsages(
        tx,
        target(postId, SHARED),
        unionUses(sharedMediaUses(liveShared), sharedMediaUses(shared)),
      );
    } else {
      await writeShared(tx, postId, shared);
    }
  }

  const fields = [...contentFields, ...(dateChanged ? ['publishedAt'] : []), ...sharedFields];
  if (fields.length > 0 || entry.action === 'posts.rollback') {
    await audit(tx, {
      action: entry.action,
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, fields, workingCopy: intoCopy, ...entry.details },
      ip: actor.ip,
    });
  }
  return { workingCopy: intoCopy, slugChanged: content.slug !== before.slug };
}

/** Logs that a language's scheduled publication went away without running. */
async function auditUnschedule(
  tx: Executor,
  postId: string,
  locale: string,
  removed: { publishAt: Date } | undefined,
  reason: 'cancelled' | 'published' | 'unpublished' | 'discarded',
  actor: Actor,
): Promise<void> {
  if (!removed) return;
  await audit(tx, {
    action: 'posts.unschedule',
    actorId: actor.id,
    targetType: 'post',
    targetId: postId,
    details: { locale, at: removed.publishAt.toISOString(), reason },
    ip: actor.ip,
  });
}

/**
 * The other published languages that publishing a locked language would change too, through
 * the shared fields' working copy; empty when the shared fields stay as they are. Without all of
 * them in `confirmShared`, `shared_confirm` names them (chapter 6: "影响其他已发布语言时先提示").
 */
async function sharedReach(
  tx: Executor,
  postId: string,
  locale: string,
  post: PostState,
  confirmShared: readonly string[] | 'all' | undefined,
): Promise<{ liveShared: PostShared; shared: PostShared; changed: boolean; others: string[] }> {
  const liveShared = await sharedOf(tx, postId, post.post.cover);
  const shared = post.sharedCopy ? readShared(post.sharedCopy.content) : liveShared;
  const changed = !sameJson(shared, liveShared);
  const others = (await publishedLocales(tx, postId)).filter((l) => l !== locale);
  if (changed && others.length > 0 && confirmShared !== 'all') {
    if (!others.every((l) => confirmShared?.includes(l))) {
      throw new PostError('shared_confirm', { locales: others });
    }
  }
  return { liveShared, shared, changed, others };
}

/**
 * The review of AI text (chapter 14, "审核"; docs/adr/0076): a language whose text an AI wrote
 * goes live only after someone who may publish confirmed having reviewed it. Checked where a
 * language is published and where its publication is scheduled — `publishLocked` is the one
 * publish path, so the publish buttons, save-and-publish and a scheduled publication at its
 * time all pass here, whether the ai module is on or off.
 */
function requireReviewed(row: TranslationRow): void {
  if (aiStateOf(row) === 'draft') throw new PostError('ai_unreviewed');
}

/**
 * Publishes a locked language: its working copy (or the version itself when it is not live)
 * together with the shared fields' working copy. When the shared changes reach other published
 * languages, those must be in `confirmShared` (chapter 6: "影响其他已发布语言时先提示"), else
 * `shared_confirm` names them. What must still hold is checked again (slug, categories, tags,
 * authors, media); then the content goes live, the working copies are removed and a snapshot is
 * stored. A slug change of a live address is logged here (`posts.slug_change`). This is the one
 * publish path (docs/adr/0020): by hand, and at the time of a scheduled publication, whose
 * `claim` must still be current (docs/adr/0021). A publication by hand takes the place of a
 * pending schedule.
 */
async function publishLocked(
  tx: Executor,
  postId: string,
  locale: string,
  states: { post: PostState; language: LanguageState },
  actor: Actor,
  confirmShared: readonly string[] | 'all' | undefined,
  claim?: ScheduleClaim,
): Promise<{ revisionId: string; slugChanged: boolean }> {
  const { sharedCopy } = states.post;
  const { row, copy } = states.language;
  const part = { type: 'post' as const, id: postId, locale };
  // A stale job stops here, before anything else is checked or recorded.
  const scheduled = claim ? await claimSchedule(tx, part, claim) : undefined;
  requireReviewed(row);
  if (!copy && !sharedCopy && row.status === 'published') throw new PostError('no_changes');

  const {
    liveShared,
    shared,
    changed: sharedChanged,
    others,
  } = await sharedReach(tx, postId, locale, states.post, confirmShared);

  const own = rowContent(row);
  const stored = copy ? readContent(copy.content) : undefined;
  const content = stored ? contentOf(stored) : own;
  if (content.slug !== row.slug) {
    await checkSlug(tx, 'post', locale, content.slug, postId, { copies: false });
  }
  const webhook = await trackContent(tx, { type: 'post', id: postId });
  const addresses = await addressesBefore(tx, part, locale);

  const previous = await latestRevision(tx, 'post', postId, locale);
  if (!previous && row.status === 'published') {
    // Published before working copies existed: keep the version that goes away in the history.
    await addRevision(
      tx,
      'post',
      postId,
      locale,
      { content: own, shared: liveShared },
      row.updatedBy,
      row.modifiedAt ?? row.publishedAt ?? row.updatedAt,
    );
  }
  const liveSlug = row.status === 'published' ? row.slug : (previous?.slug ?? null);

  if (sharedCopy) {
    // writeShared checks that the categories, tags and authors still exist.
    if (sharedChanged) await writeShared(tx, postId, shared);
    else await writeUsages(tx, target(postId, SHARED), sharedMediaUses(liveShared));
    await removeCopies(tx, 'post', postId, [SHARED]);
  }
  await writeContent(
    tx,
    row.id,
    content,
    actor,
    {
      publishedAt: stored?.publishedAt ? new Date(stored.publishedAt) : undefined,
      liveChanged: false,
    },
    'publish',
  );
  await writeUsages(tx, target(postId, locale), contentMediaUses(content));
  if (copy) await removeCopies(tx, 'post', postId, [locale]);
  await forgetAiBefore(tx, 'post', postId, locale);
  // AI translations made from this language out of other text may be out of date now.
  await noteSourcePublished(tx, 'post', postId, locale, content);
  if (sharedChanged && others.length > 0) {
    // Their live content changed with the shared fields (dateModified, docs/adr/0010).
    const t = schema.postsTranslations;
    await tx
      .update(t)
      .set({ modifiedAt: sql`now()` })
      .where(and(eq(t.entityId, postId), inArray(t.locale, others)));
  }
  const revisionId = await addRevision(tx, 'post', postId, locale, { content, shared }, actor.id);
  await audit(tx, {
    action: 'posts.publish',
    actorId: actor.id,
    targetType: 'post',
    targetId: postId,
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
    await auditUnschedule(
      tx,
      postId,
      locale,
      await removeSchedule(tx, 'post', postId, locale),
      'published',
      actor,
    );
  }
  const slugChanged = liveSlug !== null && liveSlug !== content.slug;
  if (slugChanged) {
    await audit(tx, {
      action: 'posts.slug_change',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, from: liveSlug, to: content.slug, published: true },
      ip: actor.ip,
    });
  }
  // A live address that moved, and the last one of a language that was offline, get a 301; no
  // redirect entry starts at a live address (docs/adr/0023, 0041).
  await recordPublication(tx, { type: 'post', id: postId }, locale, addresses, actor);
  // Its addresses in every language, the category, tag, author and post-list pages before and
  // after (shared fields may have changed them), and the move of this one's (docs/adr/0022).
  await webhook?.emit('content.published', { locale, moved: true });
  return { revisionId, slugChanged };
}

/** Applies a status action to a language, through its working copy when it has one. */
async function applyAction(
  tx: Executor,
  postId: string,
  locale: string,
  action: StatusAction,
  actor: Actor,
  confirmShared: readonly string[] | 'all' | undefined,
): Promise<ContentStatus> {
  const post = await lockPost(tx, postId);
  const language = await lockLanguage(tx, postId, locale);
  if (action === 'publish') {
    await publishLocked(tx, postId, locale, { post, language }, actor, confirmShared);
    return 'published';
  }
  const { row, copy } = language;
  const parts = [copy, post.sharedCopy].filter((p) => p !== undefined);
  if (!canAct(row.status, copyState(parts), action)) throw new PostError('invalid_status');
  if (parts.length > 0 && (action === 'submit' || action === 'withdraw')) {
    const to = action === 'submit' ? 'in_review' : 'draft';
    await setCopyStatus(
      tx,
      parts.map((p) => p.id),
      to,
      actor,
    );
    await audit(tx, {
      action: 'posts.status',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, from: copyState(parts), to, workingCopy: true },
      ip: actor.ip,
    });
    return row.status;
  }
  const t = schema.postsTranslations;
  const to = TRANSITIONS[action].to;
  const webhook =
    action === 'unpublish' ? await trackContent(tx, { type: 'post', id: postId }) : null;
  if (action === 'unpublish') await keepAddress(tx, { type: 'post', id: postId }, locale);
  await tx
    .update(t)
    .set({
      status: to,
      updatedBy: actor.id,
      updatedAt: sql`now()`,
      ...(action === 'unpublish' && { unpublishedAt: sql`now()` }),
    })
    .where(eq(t.id, row.id));
  await auditStatus(tx, postId, locale, row.status, to, actor);
  await webhook?.emit('content.unpublished', { locale });
  if (action === 'unpublish') {
    // Taking a language offline is a decision of its own: it must not come back at the time
    // of a publication scheduled before (docs/adr/0021).
    const removed = await removeSchedule(tx, 'post', postId, locale);
    await auditUnschedule(tx, postId, locale, removed, 'unpublished', actor);
  }
  return to;
}

/**
 * Schedules the publication of a language at `at` (docs/adr/0021): there must be something to
 * publish, as for the publish button, and the other published languages the shared changes
 * would reach must be confirmed now; the confirmation is stored with the schedule. Returns the
 * job a reschedule made stale.
 */
async function scheduleLocked(
  tx: Executor,
  postId: string,
  locale: string,
  schedule: { at: Date; queue: PublishQueue },
  actor: Actor,
  confirmShared: readonly string[] | 'all' | undefined,
): Promise<string | undefined> {
  const post = await lockPost(tx, postId);
  const { row, copy } = await lockLanguage(tx, postId, locale);
  requireReviewed(row);
  const parts = [copy, post.sharedCopy].filter((p) => p !== undefined);
  if (!canAct(row.status, copyState(parts), 'publish')) throw new PostError('no_changes');
  const { changed, others } = await sharedReach(tx, postId, locale, post, confirmShared);
  const confirmed = changed ? others : [];
  const { previous } = await writeSchedule(
    tx,
    schedule.queue,
    { type: 'post', id: postId, locale },
    schedule.at,
    actor,
    { confirmShared: confirmed },
  );
  await audit(tx, {
    action: 'posts.schedule',
    actorId: actor.id,
    targetType: 'post',
    targetId: postId,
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

async function savePostContent(
  ctx: MediaContext,
  postId: string,
  locale: string,
  parsed: ParsedPost,
  actor: Actor,
  options: SaveOptions,
  entry: { action: 'posts.update' | 'posts.rollback'; details?: Record<string, unknown> },
): Promise<SaveResult> {
  const { schedule } = options;
  if (schedule && !schedulable(schedule.at)) {
    throw new PostError('schedule_past', { fields: ['scheduleAt'] });
  }
  const uses = contentMediaUses(parsed.content);
  await prepareMedia(ctx, [...(parsed.shared ? sharedMediaUses(parsed.shared) : []), ...uses]);
  let stale: string | undefined;
  let result: SaveResult;
  try {
    result = await ctx.db.transaction(async (tx) => {
      const post = await lockPost(tx, postId);
      const language = await lockLanguage(tx, postId, locale);
      if (options.version && versionOf(language.copy, language.row.updatedAt) !== options.version) {
        throw new PostError('edit_conflict');
      }
      const stored = await storePost(
        tx,
        postId,
        locale,
        { post, language },
        parsed,
        uses,
        actor,
        options,
        entry,
      );
      const status = options.status
        ? await applyAction(tx, postId, locale, options.status, actor, options.confirmShared)
        : language.row.status;
      if (schedule) {
        stale = await scheduleLocked(tx, postId, locale, schedule, actor, options.confirmShared);
      }
      const after = await lockLanguage(tx, postId, locale);
      return {
        status,
        ...stored,
        ...(schedule && { scheduledAt: schedule.at }),
        version: versionOf(after.copy, after.row.updatedAt),
      };
    });
  } catch (error) {
    if (error instanceof PostError) throw error;
    return uniqueRace('post', error);
  }
  if (schedule) await cancelStaleJobs(schedule.queue, [stale], warn);
  return result;
}

const warn = (message: string, fields: Record<string, unknown>) => log('warn', message, fields);

/**
 * Saves the content of one language, optionally the shared fields and a status change. The
 * title, slug (format, reserved, unique in the language), excerpt, body, key takeaways, SEO
 * fields, publication date, the linked categories, tags and authors and the media are checked.
 * Live content keeps its live version: the save goes into the working copy, which is published
 * later (docs/adr/0020).
 */
export async function savePost(
  ctx: MediaContext,
  postId: string,
  locale: string,
  input: PostInput,
  actor: Actor,
  options: SaveOptions = {},
): Promise<SaveResult> {
  await getPostTranslation(ctx.db, postId, locale);
  return savePostContent(ctx, postId, locale, parsePostInput(input), actor, options, {
    action: 'posts.update',
  });
}

async function auditStatus(
  tx: Executor,
  postId: string,
  locale: string,
  from: ContentStatus,
  to: ContentStatus,
  actor: Actor,
): Promise<void> {
  const action = to === 'unpublished' ? 'posts.unpublish' : 'posts.status';
  await audit(tx, {
    action,
    actorId: actor.id,
    targetType: 'post',
    targetId: postId,
    details: { locale, from, to },
    ip: actor.ip,
  });
}

/** Changes the status of one language without saving content. */
export async function changePostStatus(
  db: Database,
  postId: string,
  locale: string,
  action: StatusAction,
  actor: Actor,
  options: { confirmShared?: readonly string[] | 'all' } = {},
): Promise<ContentStatus> {
  try {
    return await db.transaction((tx) =>
      applyAction(tx, postId, locale, action, actor, options.confirmShared),
    );
  } catch (error) {
    if (error instanceof PostError) throw error;
    return uniqueRace('post', error);
  }
}

/**
 * Confirms that someone reviewed the AI text of a language (chapter 14, "审核"; docs/adr/0076):
 * from then on it can be published and scheduled like any other. For users who may publish;
 * whoever started the draft may review it too. Edits by hand afterwards leave it reviewed.
 */
export async function reviewPost(
  db: Database,
  postId: string,
  locale: string,
  actor: Actor,
  /** Figures and standard numbers still marked for checking at that moment (docs/adr/0077). */
  openClaims?: number,
  /**
   * The version of the language the reviewer looked at. AI text written since is another
   * text: confirming it is refused with `edit_conflict` (docs/adr/0081, B1).
   */
  version?: string,
): Promise<{ reviewedAt: Date }> {
  return db.transaction(async (tx) => {
    await lockPost(tx, postId);
    const { row, copy } = await lockLanguage(tx, postId, locale);
    if (aiStateOf(row) !== 'draft') throw new PostError('ai_not_draft');
    if (version && versionOf(copy, row.updatedAt) !== version) throw new PostError('edit_conflict');
    const t = schema.postsTranslations;
    const [updated] = await tx
      .update(t)
      .set({ aiReviewedAt: sql`now()`, aiReviewedBy: actor.id })
      .where(eq(t.id, row.id))
      .returning({ at: t.aiReviewedAt });
    await audit(tx, {
      action: 'posts.ai_review',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, ...(openClaims !== undefined && { openClaims }) },
      ip: actor.ip,
    });
    return { reviewedAt: updated!.at! };
  });
}

/**
 * Marks a language as written by AI anew: it is an AI draft again and needs its review before
 * it can be published (chapter 14: "再次由 AI 生成或重写这个语言版本时回到未审核"). For whatever
 * writes AI text into an existing language — translation does; the caller holds the row lock or
 * runs in the transaction that writes the text. A pending scheduled publication stays and fails
 * at its time unless the language is reviewed before.
 */
export async function markAiText(tx: Executor, postId: string, locale: string): Promise<void> {
  await markAiTextOf(tx, 'post', postId, locale);
}

/**
 * Notes that an AI translation marked as possibly out of date is still right (chapter 14,
 * "可能已过时"; docs/adr/0078): the mark goes until the source language is published with
 * other text again.
 */
export async function keepPostTranslation(
  db: Database,
  postId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockPost(tx, postId);
    const kept = await clearStaleMark(tx, 'post', postId, locale, async (from) => {
      const source = await findTranslation(tx, postId, from);
      return source ? rowContent(source) : null;
    });
    if (!kept) throw new PostError('not_found');
    await audit(tx, {
      action: 'posts.translation_keep',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, from: kept.from },
      ip: actor.ip,
    });
  });
}

/** The content of a language as its editor shows it, and its title; null without the language. */
export async function postSource(
  db: Executor,
  postId: string,
  locale: string,
): Promise<{ title: string; content: PostContent; mediaIds: string[]; version: string } | null> {
  if (!isUuid(postId)) return null;
  const row = await findTranslation(db, postId, locale);
  if (!row) return null;
  const copy = await findCopy(db, 'post', postId, locale);
  const content = copy ? contentOf(readContent(copy.content)) : rowContent(row);
  const [post] = await db
    .select({ cover: schema.posts.cover })
    .from(schema.posts)
    .where(eq(schema.posts.id, postId));
  const sharedCopy = await findCopy(db, 'post', postId, SHARED);
  const cover = sharedCopy ? readShared(sharedCopy.content).cover : (post?.cover ?? null);
  return {
    title: content.title,
    content,
    version: versionOf(copy, row.updatedAt),
    mediaIds: [
      ...new Set([
        ...(cover ? [cover] : []),
        ...richTextMedia(content.body),
        ...(content.seo.ogImage ? [content.seo.ogImage] : []),
      ]),
    ],
  };
}

export interface AiTranslationWrite<C> {
  /** The language translated from, and the fingerprint of its text. */
  from: string;
  hash: string;
  locale: string;
  /**
   * The translated content. Its slug is what a new language version gets (made free here);
   * a language that exists keeps its own slug and canonical URL.
   */
  content: C;
  /** The translation record that writes (docs/adr/0081, B15). */
  translationId?: string;
  /** What the run was asked to write into; anything else is refused with `edit_conflict` (B4). */
  expect?: AiTargetExpectation;
}

/**
 * Writes an AI translation into a language of a post (chapter 14, "翻译的调用与写入";
 * docs/adr/0078), in the caller's transaction: a language that does not exist yet is created
 * as a draft; one that exists gets its texts replaced — in its working copy when it is live,
 * so the live content stays. Either way the content passes the checks of a save, and the
 * language is an AI draft afterwards. The post row is locked first, as by a save: nothing of
 * the post is saved or published meanwhile, so the source language read here is the one the
 * translation is compared with (docs/adr/0081, B3).
 */
export async function writeAiPostTranslation(
  tx: Executor,
  postId: string,
  input: AiTranslationWrite<PostContent>,
  actor: Actor,
  details: Record<string, unknown> = {},
): Promise<{ created: boolean }> {
  const { locale, from } = input;
  await requireLanguage(tx, locale);
  const post = await lockPost(tx, postId);
  const source = await postSource(tx, postId, from);
  const changed = source !== null && textFingerprint('post', source.content) !== input.hash;
  const row = await findTranslation(tx, postId, locale, true);
  const copy = row ? await findCopy(tx, 'post', postId, locale, true) : undefined;
  if (
    input.expect &&
    !targetStillExpected(input.expect, row ? versionOf(copy, row.updatedAt) : null)
  ) {
    throw new PostError('edit_conflict');
  }
  const origin = { source: 'ai', translatedFrom: from, ...details };
  let workingCopy = false;
  if (!row) {
    const { content } = parsePostInput({
      ...input.content,
      seo: { ...input.content.seo, canonical: '' },
    });
    await requireCards(tx, content.body);
    const slug = await freeSlug(tx, locale, content.slug);
    await tx.insert(schema.postsTranslations).values({
      entityId: postId,
      locale,
      slug,
      title: content.title,
      excerpt: content.excerpt,
      body: content.body,
      bodyText: postBodyText(content.body),
      keyTakeaways: content.keyTakeaways,
      seo: content.seo,
      source: 'ai',
      createdBy: actor.id,
      updatedBy: actor.id,
    });
    await writeUsages(tx, target(postId, locale), contentMediaUses(content));
    await audit(tx, {
      action: 'posts.translation_create',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, slug, ...origin },
      ip: actor.ip,
    });
  } else {
    const before = copy ? contentOf(readContent(copy.content)) : rowContent(row);
    const parsed = parsePostInput({
      ...input.content,
      slug: before.slug,
      seo: { ...input.content.seo, canonical: before.seo.canonical },
    });
    const stored = await storePost(
      tx,
      postId,
      locale,
      { post, language: { row, copy } },
      parsed,
      contentMediaUses(parsed.content),
      actor,
      {},
      { action: 'posts.update', details: origin },
    );
    workingCopy = stored.workingCopy;
    // The translation says exactly what the live language says: no working copy is left, and
    // the language stays what it was.
    if (workingCopy && !(await findCopy(tx, 'post', postId, locale))) return { created: false };
  }
  await markAiTextOf(tx, 'post', postId, locale, {
    from,
    hash: input.hash,
    changed,
    workingCopy,
    ...(input.translationId && { translationId: input.translationId }),
  });
  return { created: !row };
}

export interface AiDraftInput {
  locale: string;
  title: string;
  /** The slug wanted; a number is appended when it is taken or reserved. */
  slug: string;
  excerpt: string;
  body: RichTextDoc;
  keyTakeaways: string[];
  /** The meta description. */
  description: string;
  /** Keywords for the SEO panel; cut to what it takes. */
  keywords?: string[];
}

/**
 * Creates a post from text an AI wrote (chapter 14, "生成草稿"; docs/adr/0076): one language,
 * a draft, its source `ai` and not reviewed. The content passes the checks of a save, so
 * nothing gets in that an editor could not have saved; a slug that is taken or reserved gets
 * the next free number. Runs in the caller's transaction, which also records where the draft
 * came from. The author linked to the account is credited, as for a post made by hand.
 */
export async function createAiDraft(
  tx: Executor,
  input: AiDraftInput,
  actor: Actor,
  details: Record<string, unknown> = {},
): Promise<{ id: string; slug: string }> {
  const { content } = parsePostInput({
    title: input.title,
    slug: input.slug,
    excerpt: input.excerpt,
    body: input.body,
    keyTakeaways: input.keyTakeaways,
    seo: {
      ...emptySeo(),
      metaDescription: input.description,
      keywords: [...new Set((input.keywords ?? []).map((k) => k.trim().slice(0, 100)))]
        .filter(Boolean)
        .slice(0, 20),
    },
  });
  await requireLanguage(tx, input.locale);
  await requireCards(tx, content.body);
  const slug = await freeSlug(tx, input.locale, content.slug);
  const [post] = await tx
    .insert(schema.posts)
    .values({ createdBy: actor.id })
    .returning({ id: schema.posts.id });
  const id = post!.id;
  await tx.insert(schema.postsTranslations).values({
    entityId: id,
    locale: input.locale,
    slug,
    title: content.title,
    excerpt: content.excerpt,
    body: content.body,
    bodyText: postBodyText(content.body),
    keyTakeaways: content.keyTakeaways,
    seo: content.seo,
    source: 'ai',
    createdBy: actor.id,
    updatedBy: actor.id,
  });
  await writeUsages(tx, target(id, input.locale), contentMediaUses(content));
  const author = await authorOfUser(tx, actor.id);
  if (author) {
    await tx.insert(schema.postAuthorLinks).values({ postId: id, authorId: author, sortOrder: 0 });
  }
  await audit(tx, {
    action: 'posts.create',
    actorId: actor.id,
    targetType: 'post',
    targetId: id,
    details: { locale: input.locale, slug, source: 'ai', ...details },
    ip: actor.ip,
  });
  return { id, slug };
}

/** `slug`, or `slug-2`, `slug-3` … — the first one no post of the language has and none reserves. */
async function freeSlug(tx: Executor, locale: string, slug: string): Promise<string> {
  for (let n = 1; n <= 50; n += 1) {
    const candidate = n === 1 ? slug : `${slug.slice(0, SLUG_ROOM)}-${n}`;
    try {
      await checkSlug(tx, 'post', locale, candidate);
      return candidate;
    } catch (error) {
      if (!(error instanceof PostError)) throw error;
      if (error.code !== 'slug_taken' && error.code !== 'slug_reserved') throw error;
    }
  }
  throw new PostError('slug_taken', { fields: ['slug'] });
}

/** Characters of a slug that stay when a number is appended. */
const SLUG_ROOM = 90;

/**
 * Publishes one language from its working copy (or the version itself when it is not live),
 * with the shared fields' working copy (docs/adr/0020). The editor's publish buttons and
 * scheduled publishing both end here: a scheduled run passes its `schedule` claim, and a stale
 * one throws StaleSchedule without publishing anything (docs/adr/0021). `confirmShared` lists
 * the other published languages the shared changes may reach (`'all'`: whichever they are).
 */
export async function publishPost(
  db: Database,
  postId: string,
  locale: string,
  actor: Actor,
  options: { confirmShared?: readonly string[] | 'all'; schedule?: ScheduleClaim } = {},
): Promise<{ revisionId: string }> {
  try {
    return await db.transaction(async (tx) => {
      const post = await lockPost(tx, postId);
      const language = await lockLanguage(tx, postId, locale);
      const { revisionId } = await publishLocked(
        tx,
        postId,
        locale,
        { post, language },
        actor,
        options.confirmShared,
        options.schedule,
      );
      return { revisionId };
    });
  } catch (error) {
    if (error instanceof PostError) throw error;
    return uniqueRace('post', error);
  }
}

/**
 * Throws away the unpublished changes the editor of a language shows: the language's working
 * copy and the shared fields' one. The live versions stay as they are.
 */
export async function discardPostCopy(
  db: Database,
  postId: string,
  locale: string,
  actor: Actor,
  options: { version?: string | undefined; sharedVersion?: string | undefined } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    const { post, sharedCopy } = await lockPost(tx, postId);
    const { row, copy } = await lockLanguage(tx, postId, locale);
    if (options.version && versionOf(copy, row.updatedAt) !== options.version) {
      throw new PostError('edit_conflict');
    }
    if (options.sharedVersion && versionOf(sharedCopy, post.updatedAt) !== options.sharedVersion) {
      throw new PostError('edit_conflict');
    }
    if (!copy && !sharedCopy) throw new PostError('no_changes');
    if (copy) {
      await removeCopies(tx, 'post', postId, [locale]);
      await restoreAiText(tx, 'post', postId, locale);
      await writeUsages(tx, target(postId, locale), contentMediaUses(rowContent(row)));
    }
    if (sharedCopy) {
      await removeCopies(tx, 'post', postId, [SHARED]);
      const live = await sharedOf(tx, postId, post.cover);
      await writeUsages(tx, target(postId, SHARED), sharedMediaUses(live));
    }
    await audit(tx, {
      action: 'posts.discard',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, language: copy !== undefined, shared: sharedCopy !== undefined },
      ip: actor.ip,
    });
    if (row.status === 'published') {
      // Nothing is left to publish: the schedule has no purpose any more (docs/adr/0021).
      const removed = await removeSchedule(tx, 'post', postId, locale);
      await auditUnschedule(tx, postId, locale, removed, 'discarded', actor);
    }
  });
}

/**
 * Cancels a language's scheduled publication, waiting or failed (docs/adr/0021); the content
 * stays as it is. Its job is cancelled after the change committed.
 */
export async function unschedulePost(
  db: Database,
  queue: PublishQueue,
  postId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  const removed = await db.transaction(async (tx) => {
    await lockPost(tx, postId);
    await lockLanguage(tx, postId, locale);
    const row = await removeSchedule(tx, 'post', postId, locale);
    if (!row) throw new PostError('not_scheduled');
    await auditUnschedule(tx, postId, locale, row, 'cancelled', actor);
    return row;
  });
  await cancelStaleJobs(queue, [removed.jobId], warn);
}

/** Version snapshots of a language, newest first. */
export async function postRevisions(
  db: Executor,
  postId: string,
  locale: string,
): Promise<RevisionSummary[]> {
  if (!isUuid(postId)) return [];
  return listRevisions(db, 'post', postId, locale);
}

export interface PostRevision extends RevisionSummary {
  content: PostContent;
  shared: PostShared;
  /** Fields that differ from what the editor edits now (language and shared fields). */
  changed: string[];
}

/** One snapshot of a language, compared with what the editor edits now. */
export async function getPostRevision(
  db: Executor,
  postId: string,
  locale: string,
  revisionId: string,
): Promise<PostRevision> {
  const post = await getPost(db, postId);
  const current = await getPostTranslation(db, postId, locale);
  const revision = await findRevision(db, 'post', postId, locale, revisionId);
  if (!revision) throw new PostError('revision_not_found');
  const content = contentOf(readContent(revision.snapshot.content));
  const shared = readShared(revision.snapshot.shared);
  const summary: RevisionSummary = {
    id: revision.id,
    publishedAt: revision.publishedAt,
    publishedBy: revision.publishedBy,
    title: revision.title,
    slug: revision.slug,
  };
  const editedShared: PostShared = {
    cover: post.cover,
    categoryIds: post.categoryIds,
    tagIds: post.tagIds,
    authorIds: post.authorIds,
    catalogItemIds: post.catalogItemIds,
  };
  return {
    ...summary,
    content,
    shared,
    changed: [
      ...changedFields({ ...current }, { ...content }),
      ...changedFields({ ...editedShared }, { ...shared }),
    ],
  };
}

/**
 * Loads a snapshot into the working copy — the language's fields and the shared ones (chapter 6:
 * rollback never changes the live version); it is reviewed and published like any edit. The same
 * checks as a save apply, so categories, tags, authors or media deleted since make it fail.
 */
export async function rollbackPost(
  ctx: MediaContext,
  postId: string,
  locale: string,
  revisionId: string,
  actor: Actor,
  options: { version?: string | undefined; sharedVersion?: string | undefined } = {},
): Promise<SaveResult> {
  const revision = await findRevision(ctx.db, 'post', postId, locale, revisionId);
  if (!revision) throw new PostError('revision_not_found');
  const content = contentOf(readContent(revision.snapshot.content));
  const parsed = parsePostInput({ ...content, shared: readShared(revision.snapshot.shared) });
  return savePostContent(
    ctx,
    postId,
    locale,
    parsed,
    actor,
    { version: options.version, sharedVersion: options.sharedVersion },
    {
      action: 'posts.rollback',
      details: { revisionId, revisionPublishedAt: revision.publishedAt.toISOString() },
    },
  );
}

/** Deletes one language version; the last one is refused (delete the post). */
export async function deletePostTranslation(
  db: Database,
  postId: string,
  locale: string,
  actor: Actor,
): Promise<void> {
  if (!isUuid(postId)) throw new PostError('not_found');
  await db.transaction(async (tx) => {
    const [post] = await tx
      .select({ id: schema.posts.id })
      .from(schema.posts)
      .where(eq(schema.posts.id, postId))
      .for('update');
    if (!post) throw new PostError('not_found');
    const row = await findTranslation(tx, postId, locale, true);
    if (!row) throw new PostError('not_found');
    const t = schema.postsTranslations;
    const [others] = await tx
      .select({ n: count() })
      .from(t)
      .where(and(eq(t.entityId, postId), ne(t.id, row.id)));
    if ((others?.n ?? 0) === 0) throw new PostError('last_translation');
    // Only a live language leaves addresses behind (its own, and hreflang of the others).
    const webhook =
      row.status === 'published' ? await trackContent(tx, { type: 'post', id: postId }) : null;
    const gone = await goneAddresses(tx, { type: 'post', id: postId }, [locale]);
    await tx.delete(t).where(eq(t.id, row.id));
    await removeHistory(tx, 'post', postId, locale);
    await clearMediaUsages(tx, target(postId, locale));
    await audit(tx, {
      action: 'posts.translation_delete',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, slug: row.slug, title: row.title, status: row.status },
      ip: actor.ip,
    });
    await webhook?.emit('content.deleted', { locale });
    // Its address answers 410 from now on (docs/adr/0023).
    await recordGone(tx, gone, actor, { type: 'post', id: postId });
  });
}

/**
 * Deletes a post with every language version. Refused while menu items or featured-posts blocks
 * point at it (`in_use`), so neither is left pointing nowhere.
 */
export async function deletePost(db: Database, postId: string, actor: Actor): Promise<void> {
  if (!isUuid(postId)) throw new PostError('not_found');
  await db.transaction(async (tx) => {
    const [post] = await tx
      .select({ id: schema.posts.id })
      .from(schema.posts)
      .where(eq(schema.posts.id, postId))
      .for('update');
    if (!post) throw new PostError('not_found');
    const { primary } = await contentSetup(tx);
    const items = [
      ...(await navUses(tx, { postId }, primary)),
      ...(await blockUses(tx, { postId })),
    ];
    if (items.length > 0) throw new PostError('in_use', { items });
    const t = schema.postsTranslations;
    const versions = await tx
      .select({ locale: t.locale, slug: t.slug, status: t.status })
      .from(t)
      .where(eq(t.entityId, postId));
    const webhook = versions.some((v) => v.status === 'published')
      ? await trackContent(tx, { type: 'post', id: postId })
      : null;
    const gone = await goneAddresses(tx, { type: 'post', id: postId });
    await clearMediaUsages(tx, target(postId));
    await removeHistory(tx, 'post', postId);
    try {
      await tx.delete(schema.posts).where(eq(schema.posts.id, postId));
    } catch (error) {
      // A menu item was added meanwhile (nav_items.post_id is ON DELETE RESTRICT).
      if (pgError(error).code === '23503') throw new PostError('in_use', { items: [] });
      throw error;
    }
    await audit(tx, {
      action: 'posts.delete',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { versions },
      ip: actor.ip,
    });
    await webhook?.emit('content.deleted', { locale: null });
    // Its addresses answer 410 from now on (docs/adr/0023).
    await recordGone(tx, gone, actor, { type: 'post', id: postId });
  });
}
