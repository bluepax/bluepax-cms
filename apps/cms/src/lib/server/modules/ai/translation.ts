// AI translation (docs/spec/README.md chapter 14, "翻译", "翻译的范围", "翻译的调用与写入";
// docs/adr/0078). One language version of a post, a page or a catalog item is translated into
// another language, field by field, and written as a draft: a new language version, or the
// text of one that exists — in its working copy when it is live. The language is an AI draft
// afterwards and passes the review like any AI text; nothing here publishes.
//
// A translation is one record (`ai_translations`) and one job. Its text is taken apart into
// numbered fields (`#lib/ai-translation.ts`); the model gets only those, in batches, through
// `aiComplete` with the translation template in effect (`aiPrompt`) and the output format the
// system adds. Its answer is text from outside: each field is cleaned and put back into its
// place in a copy of the source, so structure, links, media and settings never pass through
// the model. One field missing or empty fails the whole run and nothing is written.
//
// A run is named by the record's `job_id`, as a generation on `ai_briefs`: the job takes the
// record only while it is queued under that name and writes only while it is still running
// under it, in the transaction that writes the content. A job delivered twice translates
// once; a cancelled run writes nothing; nothing is retried on its own.
import { randomUUID } from 'node:crypto';
import type { ModuleRegistry } from '@bluepax/core';
import {
  AI_TRANSLATION_TYPES,
  schema,
  type AiAltSuggestion,
  type AiTranslationStatus,
  type AiTranslationType,
  type Database,
  type Executor,
} from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import type { AiPromptLanguage } from '@bluepax/presets';
import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { AI_TRANSLATION_LIMITS, type AiError, type AiTranslationError } from '#lib/ai.ts';
import {
  batchUnits,
  cleanPlain,
  cleanSlug,
  collectSlots,
  hasWords,
  parseFields,
  renderFields,
  type Unit,
} from '#lib/ai-translation.ts';
import { audit } from '../../audit.ts';
import {
  aiTranslationOf,
  targetStillExpected,
  textFingerprint,
  unreviewedAiTranslations,
  type AiTargetExpectation,
} from '../../content/ai-text.ts';
import { isUuid } from '../../content/status.ts';
import { log } from '../../log.ts';
import { instanceSettings } from '../../instance.ts';
import { inactiveModules } from '../../module-switches.ts';
import { CatalogError } from '../catalog/errors.ts';
import { itemSource, writeAiItemTranslation } from '../catalog/items.ts';
import { CATALOG_EDIT } from '../catalog/manifest.ts';
import { MediaError } from '../media/errors.ts';
import { PageError } from '../pages/errors.ts';
import { PAGES_EDIT } from '../pages/manifest.ts';
import { pageSource, writeAiPageTranslation } from '../pages/pages.ts';
import { PostError } from '../posts/errors.ts';
import { POSTS_EDIT } from '../posts/manifest.ts';
import { postSource, writeAiPostTranslation } from '../posts/posts.ts';
import type { Actor } from '../site/settings.ts';
import { can, loadAuthUser } from '../users/auth.ts';
import { aiComplete } from './calls.ts';
import { aiPrompt, readPromptSettings } from './prompts.ts';
import type { AiServices } from './providers.ts';
import { AI_USE } from './settings.ts';

const r = schema.aiTranslations;

export type TranslationProblem =
  | 'not_found'
  /** The request names no content, language or target that can be translated; `fields`. */
  | 'invalid'
  /** A target language has content already and the request does not confirm replacing it. */
  | 'exists'
  /** A translation into that language is on its way. */
  | 'running'
  /** The record is queued or running: cancel it first. */
  | 'locked'
  /** There is no run to cancel, or no failed run to repeat. */
  | 'not_running'
  | 'not_failed';

export class AiTranslationProblem extends Error {
  override name = 'AiTranslationProblem';
  readonly code: TranslationProblem;
  readonly fields: string[];
  /** `exists`, `running`: the languages concerned. */
  readonly locales: string[];

  constructor(code: TranslationProblem, details: { fields?: string[]; locales?: string[] } = {}) {
    super(`ai translation: ${code}`);
    this.code = code;
    this.fields = details.fields ?? [];
    this.locales = details.locales ?? [];
  }
}

// ---------------------------------------------------------------------------------------------
// The three kinds of content

interface Source {
  title: string;
  content: unknown;
  mediaIds: string[];
  /** The version of the language as its editor shows it: what a save is checked against. */
  version: string;
}

interface Kind {
  /** The permission to edit that content; translating needs it next to `ai.use`. */
  edit: string;
  /** What the prompt calls the content. */
  label: Record<AiPromptLanguage, string>;
  /** The slug a new language version takes, at most this long. */
  slugLength: number;
  source: (db: Executor, id: string, locale: string) => Promise<Source | null>;
  write: (
    tx: Executor,
    id: string,
    input: {
      from: string;
      hash: string;
      locale: string;
      content: never;
      translationId: string;
      expect: AiTargetExpectation;
    },
    actor: Actor,
    details: Record<string, unknown>,
  ) => Promise<{ created: boolean }>;
  /** What the module's checks of saved content throw. */
  refused: (error: unknown) => boolean;
  /** The write found another target than the run was asked to write into. */
  changed: (error: unknown) => boolean;
}

const KINDS: Record<AiTranslationType, Kind> = {
  post: {
    edit: POSTS_EDIT,
    label: { zh: '博客文章', en: 'a blog article' },
    slugLength: 80,
    source: postSource,
    write: writeAiPostTranslation,
    refused: (error) => error instanceof PostError,
    changed: (error) => error instanceof PostError && error.code === 'edit_conflict',
  },
  page: {
    edit: PAGES_EDIT,
    label: { zh: '网站页面', en: 'a page of the website' },
    slugLength: 80,
    source: pageSource,
    write: writeAiPageTranslation,
    refused: (error) => error instanceof PageError,
    changed: (error) => error instanceof PageError && error.code === 'edit_conflict',
  },
  catalog_item: {
    edit: CATALOG_EDIT,
    label: { zh: '产品或服务的介绍', en: 'the description of a product or service' },
    slugLength: 80,
    source: itemSource,
    write: writeAiItemTranslation,
    refused: (error) => error instanceof CatalogError,
    changed: (error) => error instanceof CatalogError && error.code === 'edit_conflict',
  },
};

/** The permission to edit a kind of content, which translating it needs next to `ai.use`. */
export const translationEditPermission = (type: AiTranslationType) => KINDS[type].edit;

export const isTranslationType = (value: unknown): value is AiTranslationType =>
  AI_TRANSLATION_TYPES.includes(value as AiTranslationType);

async function contentLanguages(db: Executor): Promise<string[]> {
  const { languages } = await instanceSettings(db);
  return languages.content.map((l) => l.code);
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface TranslationRecord {
  id: string;
  type: AiTranslationType;
  entityId: string;
  title: string;
  from: string;
  to: string;
  status: AiTranslationStatus;
  error: AiTranslationError | null;
  requestedBy: string | null;
  callsTotal: number;
  callsDone: number;
  /** Whether the run created the language version; only said of a run that is done. */
  created: boolean;
  queuedAt: Date | null;
  finishedAt: Date | null;
  updatedAt: Date;
}

/**
 * Runs whose worker stopped are closed as failed: a running one without a sign of life for
 * longer than a call can take, and a queued one that waited far longer than a queue of
 * translations needs — the queue runs one job at a time, so waiting alone says nothing
 * (docs/adr/0081, B2). Done wherever records are read, so nobody waits for a job that is gone.
 */
export async function failStaleTranslations(db: Executor, now = new Date()): Promise<number> {
  const before = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const stale = await db
    .update(r)
    .set({ status: 'failed', error: 'interrupted', jobId: null, finishedAt: now, updatedAt: now })
    .where(
      or(
        and(
          eq(r.status, 'running'),
          lt(
            sql`coalesce(${r.progressAt}, ${r.startedAt}, ${r.updatedAt})`,
            before(AI_TRANSLATION_LIMITS.staleMinutes),
          ),
        ),
        and(
          eq(r.status, 'queued'),
          lt(
            sql`coalesce(${r.queuedAt}, ${r.updatedAt})`,
            before(AI_TRANSLATION_LIMITS.queuedStaleMinutes),
          ),
        ),
      ),
    )
    .returning({ id: r.id });
  return stale.length;
}

const columns = {
  id: r.id,
  type: r.entityType,
  entityId: r.entityId,
  title: r.title,
  from: r.sourceLocale,
  to: r.targetLocale,
  status: r.status,
  error: r.error,
  requestedBy: schema.users.displayName,
  callsTotal: r.callsTotal,
  callsDone: r.callsDone,
  created: r.created,
  queuedAt: r.queuedAt,
  finishedAt: r.finishedAt,
  updatedAt: r.updatedAt,
};

const records = (db: Executor) =>
  db.select(columns).from(r).leftJoin(schema.users, eq(schema.users.id, r.requestedBy));

const recordOf = (row: Awaited<ReturnType<typeof records>>[number]): TranslationRecord => ({
  ...row,
  error: row.error as AiTranslationError | null,
});

/** Every translation record, the latest change first. */
export async function listTranslations(
  db: Executor,
  now = new Date(),
): Promise<TranslationRecord[]> {
  await failStaleTranslations(db, now);
  const rows = await records(db)
    .orderBy(desc(r.updatedAt), desc(r.id))
    .limit(AI_TRANSLATION_LIMITS.records);
  return rows.map(recordOf);
}

/**
 * The latest record of each target language of one content item: what the editor of that item
 * shows of translations on their way and of those that failed.
 */
export async function translationsOf(
  db: Executor,
  type: AiTranslationType,
  entityId: string,
  now = new Date(),
): Promise<TranslationRecord[]> {
  if (!isUuid(entityId)) return [];
  await failStaleTranslations(db, now);
  const rows = await records(db)
    .where(and(eq(r.entityType, type), eq(r.entityId, entityId)))
    .orderBy(desc(r.updatedAt), desc(r.id));
  const latest = new Map<string, TranslationRecord>();
  for (const row of rows) if (!latest.has(row.to)) latest.set(row.to, recordOf(row));
  return [...latest.values()];
}

// ---------------------------------------------------------------------------------------------
// Asking for translations

const LOCK = 'ai_translations';
const lockRecords = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK}))`);

/**
 * Keeps the number of records within the limit: the oldest finished ones go — first those
 * nobody needs any more (failed and cancelled runs, and runs whose text was reviewed or
 * replaced), and only then those an AI draft still waiting for its review is checked against
 * (docs/adr/0081, D4).
 */
async function makeRoom(tx: Executor, incoming: number): Promise<void> {
  const [{ count } = { count: 0 }] = await tx.select({ count: sql<number>`count(*)::int` }).from(r);
  const over = count + incoming - AI_TRANSLATION_LIMITS.records;
  if (over <= 0) return;
  const needed = await unreviewedAiTranslations(tx);
  const oldest = await tx
    .select({ id: r.id })
    .from(r)
    .where(inArray(r.status, ['done', 'failed']))
    .orderBy(
      needed.length > 0 ? sql`(${inArray(r.id, needed)})::int` : sql`0`,
      asc(r.updatedAt),
      asc(r.id),
    )
    .limit(over);
  if (oldest.length > 0) {
    await tx.delete(r).where(
      inArray(
        r.id,
        oldest.map((row) => row.id),
      ),
    );
  }
}

export interface TranslationRequest {
  type: AiTranslationType;
  entityId: string;
  from: string;
  to: readonly string[];
  /** The person agreed to replace the text of the target languages that have content. */
  overwrite: boolean;
  /** A failed record this request repeats; it goes when the new one is queued. */
  replaces?: string;
}

/**
 * Queues one translation per target language; the worker writes them, each on its own. The
 * source language must exist, a target with content must be confirmed (`overwrite`), and no
 * target may have a translation on its way. Whether the person may translate that content is
 * the caller's to check; the job checks it again.
 */
export async function requestTranslations(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  input: TranslationRequest,
  actor: Actor,
  now = new Date(),
): Promise<string[]> {
  const { type, entityId, from } = input;
  if (!isTranslationType(type) || !isUuid(entityId)) throw new AiTranslationProblem('not_found');
  const kind = KINDS[type];
  const targets = [...new Set(input.to)];
  const queued = await db.transaction(async (tx) => {
    await lockRecords(tx);
    await failStaleTranslations(tx, now);
    const languages = await contentLanguages(tx);
    const source = languages.includes(from) ? await kind.source(tx, entityId, from) : null;
    if (!source) throw new AiTranslationProblem('invalid', { fields: ['from'] });
    if (
      targets.length === 0 ||
      targets.some((locale) => locale === from || !languages.includes(locale))
    ) {
      throw new AiTranslationProblem('invalid', { fields: ['to'] });
    }
    const busy = await tx
      .select({ to: r.targetLocale })
      .from(r)
      .where(
        and(
          eq(r.entityType, type),
          eq(r.entityId, entityId),
          inArray(r.targetLocale, targets),
          inArray(r.status, ['queued', 'running']),
        ),
      );
    if (busy.length > 0) {
      throw new AiTranslationProblem('running', { locales: busy.map((row) => row.to) });
    }
    // The version of each target that has content: what the person agrees to replace.
    const versions = new Map<string, string>();
    for (const locale of targets) {
      const target = await kind.source(tx, entityId, locale);
      if (target) versions.set(locale, target.version);
    }
    const existing = [...versions.keys()];
    if (existing.length > 0 && !input.overwrite) {
      throw new AiTranslationProblem('exists', { locales: existing });
    }
    if (input.replaces && isUuid(input.replaces)) {
      await tx.delete(r).where(and(eq(r.id, input.replaces), eq(r.status, 'failed')));
    }
    await makeRoom(tx, targets.length);
    const rows = await tx
      .insert(r)
      .values(
        targets.map((locale) => ({
          entityType: type,
          entityId,
          title: source.title.slice(0, 300),
          sourceLocale: from,
          targetLocale: locale,
          status: 'queued' as const,
          jobId: randomUUID(),
          requestedBy: actor.id,
          queuedAt: now,
          // What the person agreed to: a new language version, or new text for one that exists.
          created: !existing.includes(locale),
          targetVersion: versions.get(locale) ?? null,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .returning({ id: r.id, jobId: r.jobId, to: r.targetLocale });
    await audit(tx, {
      action: 'ai.translation_request',
      actorId: actor.id,
      targetType: type,
      targetId: entityId,
      details: { from, to: targets, ...(existing.length > 0 && { overwrite: existing }) },
      ip: actor.ip,
    });
    return rows;
  });
  // After the commit, so each job finds its record. Should this fail, or no worker take a job,
  // the record counts as interrupted after a while (failStaleTranslations).
  for (const row of queued) {
    await jobs.send('ai-translate', { translationId: row.id, jobId: row.jobId! });
  }
  return queued.map((row) => row.id);
}

async function lockRecord(tx: Executor, id: string) {
  if (!isUuid(id)) throw new AiTranslationProblem('not_found');
  const [row] = await tx.select().from(r).where(eq(r.id, id)).for('update');
  if (!row) throw new AiTranslationProblem('not_found');
  return row;
}

/** The content a record is about, for the caller's check of permissions. */
export async function translationTarget(
  db: Executor,
  id: string,
): Promise<{ type: AiTranslationType; entityId: string; from: string; to: string }> {
  if (!isUuid(id)) throw new AiTranslationProblem('not_found');
  const [row] = await db.select().from(r).where(eq(r.id, id));
  if (!row) throw new AiTranslationProblem('not_found');
  return {
    type: row.entityType,
    entityId: row.entityId,
    from: row.sourceLocale,
    to: row.targetLocale,
  };
}

/**
 * Cancels the run on its way. A call already sent is paid for, and its answer is thrown away
 * when it arrives; nothing is written.
 */
export async function cancelTranslation(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lockRecord(tx, id);
    if (row.status !== 'queued' && row.status !== 'running') {
      throw new AiTranslationProblem('not_running');
    }
    const now = new Date();
    await tx
      .update(r)
      .set({ status: 'failed', error: 'cancelled', jobId: null, finishedAt: now, updatedAt: now })
      .where(eq(r.id, id));
    await audit(tx, {
      action: 'ai.translation_cancel',
      actorId: actor.id,
      targetType: row.entityType,
      targetId: row.entityId,
      details: { from: row.sourceLocale, to: row.targetLocale, was: row.status },
      ip: actor.ip,
    });
  });
}

/**
 * Asks for a failed translation again: a new run, with the same content and languages. The
 * target language may have content by now, so the request confirms replacing it like a first
 * one.
 */
export async function retryTranslation(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  id: string,
  overwrite: boolean,
  actor: Actor,
): Promise<void> {
  const row = await lockRecord(db, id);
  if (row.status !== 'failed') throw new AiTranslationProblem('not_failed');
  await requestTranslations(
    db,
    jobs,
    {
      type: row.entityType,
      entityId: row.entityId,
      from: row.sourceLocale,
      to: [row.targetLocale],
      overwrite,
      replaces: id,
    },
    actor,
  );
}

/**
 * Removes a record that is not on its way. The content it wrote stays; the check of its
 * figures and its image descriptions go with it.
 */
export async function deleteTranslationRecord(
  db: Database,
  id: string,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lockRecord(tx, id);
    if (row.status === 'queued' || row.status === 'running') {
      throw new AiTranslationProblem('locked');
    }
    await tx.delete(r).where(eq(r.id, id));
    await audit(tx, {
      action: 'ai.translation_delete',
      actorId: actor.id,
      targetType: row.entityType,
      targetId: row.entityId,
      details: { from: row.sourceLocale, to: row.targetLocale, status: row.status },
      ip: actor.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The run

/**
 * What the answer must look like. Not part of the template an admin can edit, so an edit can
 * never break the parsing (docs/adr/0075).
 */
export const TRANSLATION_FORMAT: Record<AiPromptLanguage, string> = {
  en: `Answer format. Return every field of <fields> exactly once and in the same order, each as <field id="N">translation</field> with the id it has above, and nothing else: no introduction, no notes, no code fence.
- Tags such as <m1>…</m1> mark formatted words (bold type, a link). Keep each of them, with its number, around the words that correspond to the ones it surrounds in the source. <br> is a line break: keep it. Add no other tags.
- A field with kind="slug" holds a title. Answer with a short address segment for the translated title: lower-case English letters, digits and hyphens only. For a language not written in Latin letters, use English words.
- A field with kind="alt" is the description of an image.`,
  zh: `回答格式。把 <fields> 里的每个字段各返回一次，顺序不变，写成 <field id="N">译文</field>，id 用上面给出的编号。除此之外什么都不要写：不要开场白，不要说明，不要代码块标记。
- <m1>…</m1> 这样的标签标出带格式的文字（加粗、链接）。每个标签连同编号都要保留，包住译文里与原文对应的那几个词。<br> 是换行，原样保留。不要添加别的标签。
- 带 kind="slug" 的字段是一个标题。请给出译文标题对应的一段简短地址：只用小写英文字母、数字和连字符。目标语言不用拉丁字母书写时，用英文单词。
- 带 kind="alt" 的字段是一张图片的说明。`,
};

/** The language's name as the prompt names it, e.g. `German (de)`. */
export function languageLabel(locale: string, prompt: AiPromptLanguage): string {
  try {
    const name = new Intl.DisplayNames([prompt === 'zh' ? 'zh-CN' : 'en'], {
      type: 'language',
    }).of(locale);
    return name && name !== locale ? `${name} (${locale})` : locale;
  } catch {
    return locale;
  }
}

/** Images of the source with a description in its language and none in the target's. */
async function altUnits(
  db: Executor,
  mediaIds: readonly string[],
  from: string,
  to: string,
): Promise<{ mediaId: string; text: string }[]> {
  const ids = mediaIds.filter(isUuid);
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: schema.media.id, alt: schema.media.alt })
    .from(schema.media)
    .where(inArray(schema.media.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row.alt]));
  const units: { mediaId: string; text: string }[] = [];
  for (const mediaId of ids) {
    const alt = byId.get(mediaId);
    const text = alt?.[from]?.trim() ?? '';
    if (!alt || !hasWords(text) || alt[to]?.trim()) continue;
    units.push({ mediaId, text });
    if (units.length >= AI_TRANSLATION_LIMITS.altSuggestions) break;
  }
  return units;
}

export interface TranslationJobContext {
  db: Database;
  services: AiServices;
  registry: ModuleRegistry;
  now?: () => Date;
}

export type TranslationJobOutcome =
  /** Not this job's record any more: cancelled, replaced, taken before or deleted. */
  | 'stale'
  | 'done'
  | 'failed'
  /** The answer arrived after the run was cancelled. */
  | 'discarded';

/** Thrown inside the writing transaction to undo it and record a failure instead. */
class Refused extends Error {
  readonly reason: AiTranslationError;

  constructor(reason: AiTranslationError) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Translates what a queued record names; see the file's first lines. Never throws for what a
 * translation can fail with: the failure is recorded on the record.
 */
export async function runTranslationJob(
  ctx: TranslationJobContext,
  data: { translationId: string; jobId: string },
): Promise<TranslationJobOutcome> {
  const { db } = ctx;
  const now = ctx.now ?? (() => new Date());
  if (!isUuid(data.translationId) || !isUuid(data.jobId)) return 'stale';
  const mine = and(eq(r.id, data.translationId), eq(r.jobId, data.jobId));

  // Taken once: a job delivered again finds the record running, done or failed.
  const [record] = await db
    .update(r)
    .set({ status: 'running', startedAt: now(), progressAt: now(), updatedAt: now() })
    .where(and(mine, eq(r.status, 'queued')))
    .returning();
  if (!record) return 'stale';
  const fail = async (error: AiTranslationError): Promise<TranslationJobOutcome> => {
    const [failed] = await db
      .update(r)
      .set({ status: 'failed', error, jobId: null, finishedAt: now(), updatedAt: now() })
      .where(and(mine, eq(r.status, 'running')))
      .returning({ id: r.id });
    return failed ? 'failed' : 'discarded';
  };
  try {
    return await translate(ctx, data, record, fail, now);
  } catch (error) {
    // Nothing a translation is known to fail with: the database hiccuped, a row went away in
    // the middle. The record says so at once instead of looking busy until it counts as
    // interrupted, so the person can ask again (docs/adr/0081, C11).
    log('error', 'ai translation failed unexpectedly', {
      translation: record.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return await fail('internal').catch(() => 'failed' as const);
  }
}

/** The run itself, once the record is taken. */
async function translate(
  ctx: TranslationJobContext,
  data: { translationId: string; jobId: string },
  record: typeof r.$inferSelect,
  fail: (error: AiTranslationError) => Promise<TranslationJobOutcome>,
  now: () => Date,
): Promise<TranslationJobOutcome> {
  const { db } = ctx;
  const mine = and(eq(r.id, data.translationId), eq(r.jobId, data.jobId));
  const kind = KINDS[record.entityType];
  const { sourceLocale: from, targetLocale: to, entityId } = record;
  const expect: AiTargetExpectation = {
    created: record.created,
    version: record.targetVersion,
  };

  // Who asked must still be allowed to, with the module on.
  const inactive = await inactiveModules(db, ctx.registry);
  if (inactive.has('ai')) return fail('module_off');
  const user = record.requestedBy ? await loadAuthUser(db, record.requestedBy) : null;
  if (!user) return fail('not_allowed');
  const allowed = { ...user, inactiveModules: inactive };
  if (!can(allowed, AI_USE) || !can(allowed, kind.edit)) return fail('not_allowed');
  const languages = await contentLanguages(db);
  if (!languages.includes(from) || !languages.includes(to)) return fail('language_gone');

  const source = await kind.source(db, entityId, from);
  if (!source) return fail('source_gone');
  // The person agreed to a new language version or to new text for one, as it was then: still
  // the case? Asked before any call is paid for, and again where the text is written (B4).
  const target = await kind.source(db, entityId, to);
  if (!targetStillExpected(expect, target?.version ?? null)) return fail('target_changed');

  // The text, taken apart. Fields are numbered from 1 through the whole run.
  const collected = collectSlots(record.entityType, source.content);
  const alts = await altUnits(db, source.mediaIds, from, to);
  const units: (Unit & { use: (answer: string) => boolean })[] = [];
  const add = (kindOf: Unit['kind'], text: string, use: (answer: string) => boolean) =>
    units.push({ id: String(units.length + 1), kind: kindOf, text, use });
  for (const slot of collected.slots) add(slot.kind, slot.text, slot.apply);
  let slug = '';
  if (record.created && hasWords(source.title)) {
    add('slug', source.title, (answer) => {
      slug = cleanSlug(answer, kind.slugLength);
      // Without a usable one the language takes the source's: never a reason to fail.
      return true;
    });
  }
  const suggestions: AiAltSuggestion[] = [];
  for (const alt of alts) {
    add('alt', alt.text, (answer) => {
      const text = cleanPlain(answer, AI_TRANSLATION_LIMITS.altLength);
      if (text !== '') suggestions.push({ mediaId: alt.mediaId, alt: text });
      return true;
    });
  }

  const batches = batchUnits(units, AI_TRANSLATION_LIMITS.batchChars);
  if (batches.length > AI_TRANSLATION_LIMITS.maxCalls) return fail('too_long');
  await db.update(r).set({ callsTotal: batches.length, callsDone: 0 }).where(mine);

  const { language } = await readPromptSettings(db);
  let model = '';
  const callIds: string[] = [];
  for (const [index, batch] of batches.entries()) {
    const prompt = await aiPrompt(db, 'translation', {
      locale: to,
      values: {
        source_language: languageLabel(from, language),
        target_language: languageLabel(to, language),
        content_type: kind.label[language],
        fields: renderFields(batch),
      },
    });
    const result = await aiComplete(db, ctx.services, {
      purpose: 'translation',
      actorId: user.id,
      messages: [
        { role: 'user', content: `${prompt.text}\n\n${TRANSLATION_FORMAT[prompt.language]}` },
      ],
      timeoutMs: AI_TRANSLATION_LIMITS.callTimeoutMs,
    });
    if (!result.ok) return fail(result.error satisfies AiError);
    // A translation cut off in the middle is not a translation.
    if (result.truncated) return fail('truncated');
    model = result.model;
    callIds.push(result.callId);
    const answers = parseFields(result.text);
    for (const unit of batch) {
      const answer = answers.get(unit.id);
      if (answer === undefined || !unit.use(answer)) return fail('bad_format');
    }
    // A sign of life, and the place a cancelled run stops at: no further call is made.
    const [alive] = await db
      .update(r)
      .set({ callsDone: index + 1, progressAt: now(), updatedAt: now() })
      .where(and(mine, eq(r.status, 'running')))
      .returning({ id: r.id });
    if (!alive) return 'discarded';
  }

  const content = collected.content as Record<string, unknown>;
  if (record.created) {
    const own = typeof content.slug === 'string' ? content.slug : '';
    content.slug = slug || own;
  }
  const grounding = collected.slots
    .map((slot) => slot.plain)
    .join('\n')
    .slice(0, AI_TRANSLATION_LIMITS.groundingLength);

  try {
    return await db.transaction(async (tx): Promise<TranslationJobOutcome> => {
      // Still this run? Cancelled while the model wrote: nothing is kept.
      const [current] = await tx.select().from(r).where(eq(r.id, record.id)).for('update');
      if (!current || current.jobId !== data.jobId || current.status !== 'running') {
        return 'discarded';
      }
      const written = await kind.write(
        tx,
        entityId,
        {
          from,
          hash: textFingerprint(record.entityType, source.content),
          locale: to,
          content: content as never,
          translationId: record.id,
          expect,
        },
        { id: user.id, ip: null },
        { translationId: record.id, model, calls: callIds.length },
      );
      // Someone added or removed the language in the last moment.
      if (written.created !== record.created) throw new Refused('target_changed');
      await tx
        .update(r)
        .set({
          status: 'done',
          error: null,
          jobId: null,
          // The source text, word for word: the figures and standard numbers of the
          // translation are checked against it (grounding.ts).
          grounding,
          verifiedClaims: [],
          altSuggestions: suggestions,
          finishedAt: now(),
          updatedAt: now(),
        })
        .where(eq(r.id, record.id));
      return 'done';
    });
  } catch (error) {
    if (error instanceof Refused) return fail(error.reason);
    // Someone edited, added or removed the target while the model wrote.
    if (kind.changed(error)) return fail('target_changed');
    // What the checks of saved content refuse (too long, a language or a record that went).
    if (kind.refused(error) || error instanceof MediaError) return fail('invalid_content');
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Image descriptions

export interface AltSuggestion extends AiAltSuggestion {
  /** Display name of the media item. */
  name: string;
}

/**
 * The finished record that wrote what the language says now. No older one stands in for it
 * once it is deleted: its source text is not what the language was made from
 * (docs/adr/0081, B15).
 */
const latestDone = (db: Executor, type: AiTranslationType, entityId: string, locale: string) =>
  db
    .select()
    .from(r)
    .where(
      and(
        eq(r.id, sql`(${aiTranslationOf(type, entityId, locale)})`),
        eq(r.entityType, type),
        eq(r.entityId, entityId),
        eq(r.targetLocale, locale),
        eq(r.status, 'done'),
      ),
    )
    .limit(1);

/**
 * The image descriptions the latest translation of a language suggests and nobody adopted:
 * those of images that exist and still have no description in that language.
 */
export async function altSuggestionsFor(
  db: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
): Promise<AltSuggestion[]> {
  if (!isUuid(entityId)) return [];
  const [row] = await latestDone(db, type, entityId, locale);
  if (!row || row.altSuggestions.length === 0) return [];
  const media = await db
    .select({ id: schema.media.id, name: schema.media.name, alt: schema.media.alt })
    .from(schema.media)
    .where(
      inArray(
        schema.media.id,
        row.altSuggestions.map((entry) => entry.mediaId),
      ),
    );
  const byId = new Map(media.map((entry) => [entry.id, entry]));
  return row.altSuggestions.flatMap((entry) => {
    const item = byId.get(entry.mediaId);
    return item && !item.alt[locale]?.trim() ? [{ ...entry, name: item.name }] : [];
  });
}

/**
 * Adopts a suggested image description: it becomes the description of that image in that
 * language in the media library, unless the image has one by now. The text is the one kept on
 * the record, not one the request carries. For users who may edit media.
 */
export async function adoptAltSuggestion(
  db: Database,
  target: { type: AiTranslationType; entityId: string; locale: string },
  mediaId: string,
  actor: Actor,
): Promise<boolean> {
  if (!isUuid(target.entityId) || !isUuid(mediaId)) throw new AiTranslationProblem('not_found');
  return db.transaction(async (tx) => {
    const [row] = await latestDone(tx, target.type, target.entityId, target.locale).for('update');
    const suggestion = row?.altSuggestions.find((entry) => entry.mediaId === mediaId);
    if (!row || !suggestion) throw new AiTranslationProblem('not_found');
    const [media] = await tx
      .select({ alt: schema.media.alt })
      .from(schema.media)
      .where(eq(schema.media.id, mediaId))
      .for('update');
    await tx
      .update(r)
      .set({ altSuggestions: row.altSuggestions.filter((entry) => entry.mediaId !== mediaId) })
      .where(eq(r.id, row.id));
    if (!media || media.alt[target.locale]?.trim()) return false;
    await tx
      .update(schema.media)
      .set({ alt: { ...media.alt, [target.locale]: suggestion.alt }, updatedAt: sql`now()` })
      .where(eq(schema.media.id, mediaId));
    await audit(tx, {
      action: 'media.update',
      actorId: actor.id,
      targetType: 'media',
      targetId: mediaId,
      details: { fields: ['alt'], locale: target.locale, source: 'ai', translationId: row.id },
      ip: actor.ip,
    });
    return true;
  });
}
