// The check of an AI draft against its grounding, on the server (docs/spec/README.md
// chapter 14, "核实提示"; docs/adr/0077). The rules themselves are in `#lib/ai-grounding.ts`
// and run in the post editor too; here is what they are fed: the grounding a writing record
// kept when its draft was written — the brand facts, the catalog items' specifications and
// the internal links as the model got them — and the brief a person filled in. Nothing of it
// is asked of a model, and nothing of it reaches a post: the editor marks the places on the
// screen, and the keys of the claims someone checked by hand are kept on the record.
import { schema, type Database, type Executor } from '@bluepax/db';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import {
  AI_CHECK_LIMITS,
  groundingIndex,
  isClaimKey,
  postClaims,
  type CheckedContent,
  type GroundingIndex,
} from '#lib/ai-grounding.ts';
import { audit } from '../../audit.ts';
import { isUuid } from '../../content/status.ts';
import type { Actor } from '../site/settings.ts';

const b = schema.aiBriefs;

export interface DraftCheck {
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
  if (!isUuid(postId)) return null;
  const [row] = await recordOf(db, postId, locale);
  if (!row?.grounding) return null;
  const { facts, catalogItems, links } = row.grounding;
  return {
    index: groundingIndex([
      facts,
      catalogItems,
      links ?? '',
      row.topic,
      row.keywords,
      row.intent,
      row.audience,
      row.outline,
      row.linkLines,
    ]),
    verified: row.verifiedClaims,
  };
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
  const { key } = input;
  if (!isClaimKey(key)) throw new AiCheckError('invalid');
  if (!isUuid(postId)) throw new AiCheckError('not_found');
  return db.transaction(async (tx) => {
    const [row] = await recordOf(tx, postId, locale).for('update');
    if (!row) throw new AiCheckError('not_found');
    const kept = row.verifiedClaims.filter((entry) => entry !== key);
    if (input.verified) {
      if (kept.length >= AI_CHECK_LIMITS.verified) throw new AiCheckError('limit');
      kept.push(key);
    }
    if (kept.length === row.verifiedClaims.length) return row.verifiedClaims;
    await tx.update(b).set({ verifiedClaims: kept }).where(eq(b.id, row.id));
    await audit(tx, {
      action: input.verified ? 'posts.ai_claim_verify' : 'posts.ai_claim_unverify',
      actorId: actor.id,
      targetType: 'post',
      targetId: postId,
      details: { locale, claim: key },
      ip: actor.ip,
    });
    return kept;
  });
}
