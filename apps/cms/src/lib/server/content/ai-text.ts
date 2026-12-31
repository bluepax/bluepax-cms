// AI text in language versions (docs/spec/README.md chapter 14, "审核", "可能已过时";
// docs/adr/0076, 0078), for the three kinds of content with a publication of their own: posts,
// pages and catalog items. Their translation tables carry the same columns — where the text
// came from, who confirmed its review, and what an AI translation was made from — so what is
// done with them is written once, here. The modules call it from their one publish path.
import { createHash } from 'node:crypto';
import { schema, type AiTranslationType, type Executor, type TextSource } from '@bluepax/db';
import { and, eq, isNotNull, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { fingerprintTexts } from '#lib/ai-translation.ts';

/**
 * An AI language before and after someone confirmed having reviewed it: a `draft` can be
 * neither published nor scheduled.
 */
export type AiState = 'draft' | 'reviewed';

/** The AI state of a language row. */
export function aiStateOf(row: { source: TextSource; aiReviewedAt: Date | null }): AiState | null {
  if (row.source !== 'ai') return null;
  return row.aiReviewedAt === null ? 'draft' : 'reviewed';
}

/** An AI translation whose source language was published with other content since. */
export interface StaleMark {
  /** The language it was translated from. */
  from: string;
  since: Date;
}

export function staleOf(row: {
  translatedFrom: string | null;
  sourceChangedAt: Date | null;
}): StaleMark | null {
  return row.translatedFrom && row.sourceChangedAt
    ? { from: row.translatedFrom, since: row.sourceChangedAt }
    : null;
}

// The three tables have these columns in common; one of them stands for all in the types.
type AiTable = typeof schema.pagesTranslations;

const TABLES: Record<AiTranslationType, AiTable> = {
  page: schema.pagesTranslations,
  post: schema.postsTranslations as unknown as AiTable,
  catalog_item: schema.catalogItemsTranslations as unknown as AiTable,
};

/**
 * The fingerprint of what a language says: its words and figures as plain text, in order,
 * with whitespace collapsed. Formatting (bold type, links), media, link targets and settings
 * are not part of it — a translation is out of date when what is said changed, a figure in a
 * table cell included (docs/adr/0081, B13 and D9).
 */
export function textFingerprint(type: AiTranslationType, content: unknown): string {
  // The words and figures alone, without marks and white space (docs/adr/0081).
  const texts = fingerprintTexts(type, content);
  return createHash('sha256').update(JSON.stringify(texts)).digest('hex');
}

/** What an AI translation was made from, and how it was written. */
export interface AiTextOrigin {
  /** The language translated from, and the fingerprint of its text as it was translated. */
  from: string;
  hash: string;
  /**
   * The source language says something else by now (it was edited while the model wrote): the
   * translation is marked as possibly out of date from the start (docs/adr/0081, B3).
   */
  changed?: boolean;
  /** The translation record that wrote the text (docs/adr/0081, B15). */
  translationId?: string;
  /**
   * The text went into the language's working copy: what the columns held is kept, so that
   * discarding the working copy can put it back (docs/adr/0081, B5).
   */
  workingCopy?: boolean;
}

/**
 * Marks a language as written by AI anew: an AI draft, to be reviewed before it can be
 * published. With `origin`, it is a translation: what it was made from is noted and an older
 * mark of being out of date goes. The caller holds the row lock or runs in the transaction
 * that writes the text.
 */
export async function markAiText(
  tx: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
  origin?: AiTextOrigin,
): Promise<void> {
  const t = TABLES[type];
  // The first AI text of a working copy keeps what was there before it; a second one into the
  // same working copy leaves that alone. Text written into the language itself has nothing to
  // go back to.
  const before = sql`coalesce(${t.aiBefore}, jsonb_build_object(
    'source', ${t.source},
    'aiReviewedAt', ${t.aiReviewedAt},
    'aiReviewedBy', ${t.aiReviewedBy},
    'translatedFrom', ${t.translatedFrom},
    'translatedHash', ${t.translatedHash},
    'sourceChangedAt', ${t.sourceChangedAt},
    'aiTranslationId', ${t.aiTranslationId}
  ))`;
  await tx
    .update(t)
    .set({
      // Evaluated against the row as it was: PostgreSQL reads the old values on the right.
      ...(origin && { aiBefore: origin.workingCopy ? before : null }),
      source: 'ai',
      aiReviewedAt: null,
      aiReviewedBy: null,
      ...(origin && {
        translatedFrom: origin.from,
        translatedHash: origin.hash,
        sourceChangedAt: origin.changed ? sql`now()` : null,
        aiTranslationId: origin.translationId ?? null,
      }),
    })
    .where(and(eq(t.entityId, entityId), eq(t.locale, locale)));
}

/**
 * Called where a language's working copy is thrown away (discarded, or edited back to what
 * the language itself says): when AI wrote into that working copy, the language is again what
 * it was before — its source, its review, what it was translated from (docs/adr/0081, B5).
 * A reviewer whose account is gone since is not put back. The caller holds the row lock.
 */
export async function restoreAiText(
  tx: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
): Promise<void> {
  const t = TABLES[type];
  const was = (key: string) => sql`${t.aiBefore}->>${key}`;
  await tx
    .update(t)
    .set({
      source: sql`${was('source')}`,
      aiReviewedAt: sql`(${was('aiReviewedAt')})::timestamptz`,
      aiReviewedBy: sql`(select ${schema.users.id} from ${schema.users} where ${schema.users.id} = (${was('aiReviewedBy')})::uuid)`,
      translatedFrom: was('translatedFrom'),
      translatedHash: was('translatedHash'),
      sourceChangedAt: sql`(${was('sourceChangedAt')})::timestamptz`,
      aiTranslationId: sql`(${was('aiTranslationId')})::uuid`,
      aiBefore: null,
    })
    .where(and(eq(t.entityId, entityId), eq(t.locale, locale), isNotNull(t.aiBefore)));
}

/**
 * Called where a language's working copy goes live: there is nothing to go back to any more
 * (docs/adr/0081, B5).
 */
export async function forgetAiBefore(
  tx: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
): Promise<void> {
  const t = TABLES[type];
  await tx
    .update(t)
    .set({ aiBefore: null })
    .where(and(eq(t.entityId, entityId), eq(t.locale, locale), isNotNull(t.aiBefore)));
}

/**
 * What a run of AI translation expects of its target when it writes (docs/adr/0081, B4): a
 * language that is not there yet, or one that still is the version the person agreed to
 * replace. `current` is null when the language does not exist.
 */
export interface AiTargetExpectation {
  created: boolean;
  /** The version of the target when the translation was asked for; null for a new one. */
  version: string | null;
}

export function targetStillExpected(expect: AiTargetExpectation, current: string | null): boolean {
  if (expect.created) return current === null;
  // A record from before versions were noted carries none: only existence is compared.
  return current !== null && (expect.version === null || expect.version === current);
}

/**
 * Called where a language goes live with `content`: the AI translations made from this
 * language out of other text than this may be out of date from now on. Those made from
 * exactly this text are current again.
 */
export async function noteSourcePublished(
  tx: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
  content: unknown,
): Promise<void> {
  const t = TABLES[type];
  const hash = textFingerprint(type, content);
  const made = and(eq(t.entityId, entityId), eq(t.translatedFrom, locale));
  await tx
    .update(t)
    .set({ sourceChangedAt: sql`coalesce(${t.sourceChangedAt}, now())` })
    .where(and(made, isNotNull(t.translatedHash), ne(t.translatedHash, hash)));
  await tx
    .update(t)
    .set({ sourceChangedAt: null })
    .where(and(made, eq(t.translatedHash, hash), isNotNull(t.sourceChangedAt)));
}

/**
 * Someone looked at a translation marked as possibly out of date and found it still right: the
 * mark goes, and the source text as it is now — `current`, or the old fingerprint when the
 * source language is gone — is what it is compared with from here on. False when the language
 * has no such mark.
 */
export async function clearStaleMark(
  tx: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
  current: (sourceLocale: string) => Promise<unknown | null>,
): Promise<{ from: string } | null> {
  const t = TABLES[type];
  const [row] = await tx
    .select({ id: t.id, from: t.translatedFrom, at: t.sourceChangedAt })
    .from(t)
    .where(and(eq(t.entityId, entityId), eq(t.locale, locale)))
    .for('update');
  if (!row?.from || !row.at) return null;
  const content = await current(row.from);
  await tx
    .update(t)
    .set({
      sourceChangedAt: null,
      ...(content !== null && { translatedHash: textFingerprint(type, content) }),
    })
    .where(eq(t.id, row.id));
  return { from: row.from };
}

/**
 * Confirms the review of a language's AI text. The caller has locked the row and checked that
 * it is an AI draft.
 */
export async function confirmReview(
  tx: Executor,
  type: AiTranslationType,
  rowId: string,
  actorId: string,
): Promise<Date> {
  const t = TABLES[type];
  const [updated] = await tx
    .update(t)
    .set({ aiReviewedAt: sql`now()`, aiReviewedBy: actorId })
    .where(eq(t.id, rowId))
    .returning({ at: t.aiReviewedAt });
  return updated!.at!;
}

/** Who confirmed a review, by name; null without one or when the account is gone. */
export async function reviewerName(db: Executor, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [user] = await db
    .select({ name: schema.users.displayName })
    .from(schema.users)
    .where(eq(schema.users.id, id));
  return user?.name ?? null;
}

/**
 * As a subquery: the translation record that wrote what a language says now, NULL when it was
 * not written by a translation (docs/adr/0081, B15).
 */
export function aiTranslationOf(type: AiTranslationType, entityId: string, locale: string): SQL {
  const t = TABLES[type];
  return sql`select ${t.aiTranslationId} from ${t} where ${t.entityId} = ${entityId} and ${t.locale} = ${locale}`;
}

/**
 * The translation records that AI drafts still waiting for their review were written by: the
 * check of their figures needs them (docs/adr/0081, D4).
 */
export async function unreviewedAiTranslations(db: Executor): Promise<string[]> {
  const ids: string[] = [];
  for (const t of Object.values(TABLES)) {
    const rows = await db
      .select({ id: t.aiTranslationId })
      .from(t)
      .where(and(eq(t.source, 'ai'), isNull(t.aiReviewedAt), isNotNull(t.aiTranslationId)));
    ids.push(...rows.flatMap((row) => (row.id ? [row.id] : [])));
  }
  return ids;
}

/** The same as a value: null when the language was not written by a translation or is gone. */
export async function aiTranslationIdOf(
  db: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
): Promise<string | null> {
  const t = TABLES[type];
  const [row] = await db
    .select({ id: t.aiTranslationId })
    .from(t)
    .where(and(eq(t.entityId, entityId), eq(t.locale, locale)));
  return row?.id ?? null;
}
