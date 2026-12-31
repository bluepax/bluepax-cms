// The check of an AI draft against its grounding, on the server (docs/spec/README.md
// chapter 14, "核实提示"; docs/adr/0077). The rules themselves are in `#lib/ai-grounding.ts`
// and run in the post editor too; here is what they are fed: the grounding a writing record
// kept when its draft was written — the brand facts, the catalog items' specifications and
// the internal links as the model got them — and the brief a person filled in. Nothing of it
// is asked of a model, and nothing of it reaches a post: the editor marks the places on the
// screen, and the keys of the claims someone checked by hand are kept on the record.
//
// A translation is checked the same way (docs/adr/0078), for posts, pages and catalog items:
// against the source text it was made from, kept on its translation record. A translation
// should say every number its source says and no other, so years count there as well
// (docs/adr/0081).
import { schema, type AiTranslationType, type Database, type Executor } from '@bluepax/db';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import {
  AI_CHECK_LIMITS,
  fieldClaims,
  groundingIndex,
  isClaimKey,
  postClaims,
  type CheckedContent,
  type FieldClaim,
  type GroundingIndex,
} from '#lib/ai-grounding.ts';
import { checkedTexts, type SlotField } from '#lib/ai-translation.ts';
import { audit } from '../../audit.ts';
import { aiTranslationIdOf } from '../../content/ai-text.ts';
import { isUuid } from '../../content/status.ts';
import type { Actor } from '../site/settings.ts';

const b = schema.aiBriefs;
const r = schema.aiTranslations;

export interface DraftCheck {
  /** What wrote the text: a draft from a brief, or a translation of another language. */
  kind: 'draft' | 'translation';
  /** What the grounding of the draft gives grounds for. */
  index: GroundingIndex;
  /** Keys of the claims checked by hand. */
  verified: string[];
}

export class AiCheckError extends Error {
  override name = 'AiCheckError';
  readonly code: 'not_found' | 'invalid' | 'limit';

  constructor(code: AiCheckError['code']) {
    super(`ai check: ${code}`);
    this.code = code;
  }
}

/** The record a language of a post was drafted from, with its grounding; the latest one. */
const recordOf = (db: Executor, postId: string, locale: string) =>
  db
    .select()
    .from(b)
    .where(and(eq(b.postId, postId), eq(b.locale, locale), isNotNull(b.grounding)))
    .orderBy(desc(b.finishedAt))
    .limit(1);

/**
 * The translation that wrote what a language says now, with its source text: the record the
 * language names, and no older one in its place (docs/adr/0081, B15).
 */
const translationOf = (db: Executor, type: AiTranslationType, entityId: string, id: string) =>
  db
    .select()
    .from(r)
    .where(
      and(
        eq(r.id, id),
        eq(r.entityType, type),
        eq(r.entityId, entityId),
        eq(r.status, 'done'),
        isNotNull(r.grounding),
      ),
    )
    .limit(1);

type BriefRow = typeof b.$inferSelect;
type TranslationRow = typeof r.$inferSelect;

/**
 * The record whose run wrote the AI text of a language: the translation the language names,
 * or — for a post no translation wrote — the writing record it was drafted from. Once that
 * record is deleted there is none: an older run's source is not what the text was made from
 * (chapter 14: "记录被删除后不提示"; docs/adr/0081, B15).
 */
async function latestRecord(
  db: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
  lock = false,
): Promise<{ brief: BriefRow } | { translation: TranslationRow } | null> {
  const wroteIt = await aiTranslationIdOf(db, type, entityId, locale);
  const [translation] = wroteIt ? await translationOf(db, type, entityId, wroteIt) : [];
  const [brief] = !wroteIt && type === 'post' ? await recordOf(db, entityId, locale) : [];
  const pick = translation ? 'translation' : brief ? 'brief' : null;
  if (pick === null) return null;
  if (pick === 'brief') {
    if (!lock) return { brief: brief! };
    const [row] = await db.select().from(b).where(eq(b.id, brief!.id)).for('update');
    return row ? { brief: row } : null;
  }
  if (!lock) return { translation: translation! };
  const [row] = await db.select().from(r).where(eq(r.id, translation!.id)).for('update');
  return row ? { translation: row } : null;
}

function briefIndex(row: BriefRow): GroundingIndex {
  const { facts, catalogItems, links } = row.grounding!;
  return groundingIndex([
    facts,
    catalogItems,
    links ?? '',
    row.topic,
    row.keywords,
    row.intent,
    row.audience,
    row.outline,
    row.linkLines,
  ]);
}

/**
 * What the AI text of a language is checked against, or null when there is nothing to check it
 * against: for a draft, what the model was given and the brief; for a translation, the source
 * text as it was translated — a figure or a standard number of the translation that the source
 * does not have was added or changed on the way. Null too when the record is gone (deleted, or
 * a copy into another language). Whether to check at all — the language is AI text nobody
 * reviewed yet, the module is on — is the caller's to decide.
 */
export async function aiCheckOf(
  db: Executor,
  type: AiTranslationType,
  entityId: string,
  locale: string,
): Promise<DraftCheck | null> {
  if (!isUuid(entityId)) return null;
  const record = await latestRecord(db, type, entityId, locale);
  if (!record) return null;
  if ('brief' in record) {
    return {
      kind: 'draft',
      index: briefIndex(record.brief),
      verified: record.brief.verifiedClaims,
    };
  }
  return {
    kind: 'translation',
    // Read as the source of a translation: its years are checked, and every number of the
    // source is grounds (docs/adr/0081). The index carries that to wherever the text is read.
    index: groundingIndex((record.translation.grounding ?? '').split('\n'), 'translation'),
    verified: record.translation.verifiedClaims,
  };
}

export type ContentClaim = FieldClaim<SlotField>;

/**
 * The figures and standard numbers of a content item's language that its check gives no
 * grounds for (pages and catalog items; posts have `postClaims`).
 */
export function contentClaims(
  type: AiTranslationType,
  content: unknown,
  check: DraftCheck,
): ContentClaim[] {
  return fieldClaims(
    checkedTexts(type, content).map(({ field, text }) => [field, text] as const),
    check.index,
  );
}

/** How many claims of a page or catalog item still wait to be checked; 0 without a check. */
export function openContentClaims(
  type: AiTranslationType,
  content: unknown,
  check: DraftCheck | null,
): number {
  if (!check) return 0;
  return contentClaims(type, content, check).filter((claim) => !check.verified.includes(claim.key))
    .length;
}

/**
 * What the draft of a post's language is checked against, or null when there is nothing to
 * check it against: the language was not drafted by AI from a record that still exists (a
 * copy into another language, a deleted record). Whether to check at all — the language is
 * AI text nobody reviewed yet, the module is on — is the caller's to decide.
 */
export async function draftCheckOf(
  db: Executor,
  postId: string,
  locale: string,
): Promise<DraftCheck | null> {
  return aiCheckOf(db, 'post', postId, locale);
}

/** How many claims of the content still wait to be checked; 0 without a check. */
export function openClaims(check: DraftCheck | null, content: CheckedContent): number {
  if (!check) return 0;
  return postClaims(content, check.index).filter((claim) => !check.verified.includes(claim.key))
    .length;
}

/**
 * Notes that someone checked a claim of the draft by hand, or takes that note back. The claim
 * is named by its key — the value and unit, or the standard — so every place it is written in
 * goes with it. Returns the keys now kept.
 */
export async function setClaimVerified(
  db: Database,
  postId: string,
  locale: string,
  input: { key: unknown; verified: boolean },
  actor: Actor,
): Promise<string[]> {
  return setContentClaimVerified(db, 'post', postId, locale, input, actor);
}

const CLAIM_AUDIT: Record<AiTranslationType, string> = {
  post: 'posts',
  page: 'pages',
  catalog_item: 'catalog.item',
};

/** The same for any of the three kinds of content, on the record `aiCheckOf` reads. */
export async function setContentClaimVerified(
  db: Database,
  type: AiTranslationType,
  entityId: string,
  locale: string,
  input: { key: unknown; verified: boolean },
  actor: Actor,
): Promise<string[]> {
  const { key } = input;
  if (!isClaimKey(key)) throw new AiCheckError('invalid');
  if (!isUuid(entityId)) throw new AiCheckError('not_found');
  return db.transaction(async (tx) => {
    const record = await latestRecord(tx, type, entityId, locale, true);
    if (!record) throw new AiCheckError('not_found');
    const row = 'brief' in record ? record.brief : record.translation;
    const kept = row.verifiedClaims.filter((entry) => entry !== key);
    if (input.verified) {
      if (kept.length >= AI_CHECK_LIMITS.verified) throw new AiCheckError('limit');
      kept.push(key);
    }
    if (kept.length === row.verifiedClaims.length) return row.verifiedClaims;
    if ('brief' in record) await tx.update(b).set({ verifiedClaims: kept }).where(eq(b.id, row.id));
    else await tx.update(r).set({ verifiedClaims: kept }).where(eq(r.id, row.id));
    await audit(tx, {
      action: `${CLAIM_AUDIT[type]}${type === 'catalog_item' ? '_' : '.'}ai_claim_${input.verified ? 'verify' : 'unverify'}`,
      actorId: actor.id,
      targetType: type,
      targetId: entityId,
      details: { locale, claim: key },
      ip: actor.ip,
    });
    return kept;
  });
}
