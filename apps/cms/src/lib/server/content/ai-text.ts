// AI text in language versions (docs/spec/README.md chapter 14, "审核", "可能已过时";
// docs/adr/0076, 0078), for the three kinds of content with a publication of their own: posts,
// pages and catalog items. Their translation tables carry the same columns — where the text
// came from, who confirmed its review, and what an AI translation was made from — so what is
// done with them is written once, here. The modules call it from their one publish path.
import { createHash } from 'node:crypto';
import { schema, type AiTranslationType, type Executor, type TextSource } from '@bluepax/db';
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { collectSlots } from '#lib/ai-translation.ts';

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
 * The fingerprint of what a language says: its translatable texts, in order. Media, link
 * targets and settings are not part of it — a translation is out of date when the words
 * changed.
 */
export function textFingerprint(type: AiTranslationType, content: unknown): string {
  const texts = collectSlots(type, content).slots.map((slot) => slot.text);
  return createHash('sha256').update(JSON.stringify(texts)).digest('hex');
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
  origin?: { from: string; hash: string },
): Promise<void> {
  const t = TABLES[type];
  await tx
    .update(t)
    .set({
      source: 'ai',
      aiReviewedAt: null,
      aiReviewedBy: null,
      ...(origin && {
        translatedFrom: origin.from,
        translatedHash: origin.hash,
        sourceChangedAt: null,
      }),
    })
    .where(and(eq(t.entityId, entityId), eq(t.locale, locale)));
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
