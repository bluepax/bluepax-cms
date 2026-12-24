// The question library of citation monitoring (docs/spec/README.md chapter 14; docs/adr/0060):
// the questions every run puts to every monitoring engine, as they are written. Anyone who
// can see the dashboards keeps it; every change is audited. Engines, cost and runs are an
// admin's (geo.ts).
import { schema, type Database, type Executor } from '@bluepax/db';
import { asc, eq, sql } from 'drizzle-orm';
import { GEO_LIMITS } from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import type { Actor } from '../site/settings.ts';

const p = schema.geoPrompts;

export type PromptProblem = 'empty' | 'too_long' | 'duplicate' | 'too_many' | 'not_found';

/** A request the page turns into a message. */
export class PromptError extends Error {
  override name = 'PromptError';
  readonly code: PromptProblem;
  constructor(code: PromptProblem) {
    super(code);
    this.code = code;
  }
}

export interface Prompt {
  id: string;
  text: string;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const columns = {
  id: p.id,
  text: p.text,
  enabled: p.enabled,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
};

/** The library in the order the questions were added. */
export async function listPrompts(db: Executor): Promise<Prompt[]> {
  return db.select(columns).from(p).orderBy(asc(p.createdAt), asc(p.id));
}

export async function enabledPrompts(db: Executor): Promise<Prompt[]> {
  return db.select(columns).from(p).where(eq(p.enabled, true)).orderBy(asc(p.createdAt), asc(p.id));
}

export async function getPrompt(db: Executor, id: string): Promise<Prompt | null> {
  if (!UUID.test(id)) return null;
  const [row] = await db.select(columns).from(p).where(eq(p.id, id));
  return row ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A question as it is stored: one line, at most 300 characters. */
function clean(text: string): string {
  const value = text.replace(/\s+/g, ' ').trim();
  if (value === '') throw new PromptError('empty');
  if ([...value].length > GEO_LIMITS.promptLength) throw new PromptError('too_long');
  return value;
}

const lock = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('insights.geo_prompts'))`);

async function unused(tx: Executor, text: string, except?: string): Promise<void> {
  const same = await tx
    .select({ id: p.id })
    .from(p)
    .where(sql`lower(${p.text}) = lower(${text})`);
  if (same.some((row) => row.id !== except)) throw new PromptError('duplicate');
}

export async function addPrompt(db: Database, text: string, actor: Actor): Promise<Prompt> {
  const value = clean(text);
  return db.transaction(async (tx) => {
    await lock(tx);
    const [{ total } = { total: 0 }] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(p);
    if (total >= GEO_LIMITS.prompts) throw new PromptError('too_many');
    await unused(tx, value);
    const [row] = await tx
      .insert(p)
      .values({ text: value, createdBy: actor.id })
      .returning(columns);
    await audit(tx, {
      action: 'insights.geo_prompt',
      actorId: actor.id,
      targetType: 'geo_prompt',
      targetId: row!.id,
      details: { change: 'add', text: value },
      ip: actor.ip,
    });
    return row!;
  });
}

/** Changes a question's wording, or pauses and resumes it. */
export async function updatePrompt(
  db: Database,
  id: string,
  change: { text?: string; enabled?: boolean },
  actor: Actor,
): Promise<Prompt> {
  const value = change.text === undefined ? undefined : clean(change.text);
  return db.transaction(async (tx) => {
    await lock(tx);
    const before = await getPrompt(tx, id);
    if (!before) throw new PromptError('not_found');
    if (value !== undefined && value !== before.text) await unused(tx, value, id);
    const text = value ?? before.text;
    const enabled = change.enabled ?? before.enabled;
    if (text === before.text && enabled === before.enabled) return before;
    const [row] = await tx
      .update(p)
      .set({ text, enabled, updatedAt: sql`now()` })
      .where(eq(p.id, id))
      .returning(columns);
    await audit(tx, {
      action: 'insights.geo_prompt',
      actorId: actor.id,
      targetType: 'geo_prompt',
      targetId: id,
      details: {
        change: text !== before.text ? 'edit' : enabled ? 'resume' : 'pause',
        text,
        ...(text !== before.text && { before: before.text }),
      },
      ip: actor.ip,
    });
    return row!;
  });
}

/** Deletes a question. Its results stay and keep counting in the trend. */
export async function deletePrompt(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    const before = await getPrompt(tx, id);
    if (!before) throw new PromptError('not_found');
    await tx.delete(p).where(eq(p.id, id));
    await audit(tx, {
      action: 'insights.geo_prompt',
      actorId: actor.id,
      targetType: 'geo_prompt',
      targetId: id,
      details: { change: 'delete', text: before.text },
      ip: actor.ip,
    });
  });
}
