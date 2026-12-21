// Reading and writing the redirect table (docs/adr/0023). Every change runs in a transaction
// that first takes the table's advisory lock, so two changes never collapse chains past each
// other; it loads the entries the change can touch, applies the rules of RedirectPlan, writes
// the difference and announces the changed sources with one `redirects.updated` per
// transaction.
import { schema, type Executor, type RedirectSource } from '@bluepax/db';
import { inArray, or, sql } from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { contentAt, contentPaths, type RoutingSetup } from '../../content/routes.ts';
import { emitRedirectsUpdated } from '../../webhooks/outbox.ts';
import { RedirectPlan, type PlanChanges, type RedirectRule } from './plan.ts';

/** Who changes the table; automatic entries of the replay have no user. */
export interface RedirectActor {
  id: string | null;
  ip: string | null;
}

/** What an operation records about the entries it writes. */
export interface RedirectMeta {
  source: RedirectSource;
  contentType: string | null;
  contentId: string | null;
  locale: string | null;
}

export const MANUAL: RedirectMeta = {
  source: 'manual',
  contentType: null,
  contentId: null,
  locale: null,
};

/** Rows per statement: well below the 65 535 parameters of a query. */
const CHUNK = 1000;

function chunks<T>(values: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += CHUNK) result.push(values.slice(i, i + CHUNK));
  return result;
}

/** Serializes the changes of the table until the transaction ends. */
export async function lockRedirects(tx: Executor): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax.redirects'))`);
}

/**
 * The entries a change of these paths can touch: those starting at one of them, and those
 * leading to one of them (which follow a new entry there).
 */
export async function relevantEntries(
  tx: Executor,
  paths: Iterable<string>,
): Promise<RedirectRule[]> {
  const keys = [...new Set(paths)];
  if (keys.length === 0) return [];
  const r = schema.redirects;
  const rows: RedirectRule[] = [];
  for (const part of chunks(keys)) {
    rows.push(
      ...(await tx
        .select({ from: r.fromPath, to: r.toPath, status: r.status })
        .from(r)
        .where(or(inArray(r.fromPath, part), inArray(r.toPath, part)))),
    );
  }
  const seen = new Set<string>();
  return rows.filter((row) => !seen.has(row.from) && seen.add(row.from));
}

/** Every entry, for imports. */
export async function allEntries(tx: Executor): Promise<RedirectRule[]> {
  const r = schema.redirects;
  return tx.select({ from: r.fromPath, to: r.toPath, status: r.status }).from(r);
}

/**
 * Whether content answers at a path, for the paths of one change: a query per path for a few,
 * every content address at once for many.
 */
export async function liveCheck(
  tx: Executor,
  setup: RoutingSetup,
  paths: readonly string[],
): Promise<(path: string) => boolean> {
  const unique = [...new Set(paths)];
  if (unique.length > 20) {
    const all = await contentPaths(tx, setup);
    return (path) => all.has(path);
  }
  const live = new Set<string>();
  for (const path of unique) if (await contentAt(tx, setup, path)) live.add(path);
  return (path) => live.has(path);
}

/** Sources whose answer changed, for `redirects.updated` and the audit log. */
export function changedSources(changes: PlanChanges<RedirectMeta>): string[] {
  return [
    ...new Set([
      ...changes.removed,
      ...changes.written.map((w) => w.rule.from),
      ...changes.followed.map((f) => f.from),
    ]),
  ].sort();
}

/** Writes what a plan changed; returns the changed sources. */
export async function applyPlan(
  tx: Executor,
  plan: RedirectPlan<RedirectMeta>,
  actor: RedirectActor,
): Promise<{ changes: PlanChanges<RedirectMeta>; sources: string[] }> {
  const changes = plan.changes();
  const r = schema.redirects;
  for (const part of chunks(changes.removed)) {
    await tx.delete(r).where(inArray(r.fromPath, part));
  }
  for (const part of chunks(changes.written)) {
    await tx
      .insert(r)
      .values(
        part.map(({ rule, meta }) => ({
          fromPath: rule.from,
          toPath: rule.to,
          status: rule.status,
          source: meta.source,
          contentType: meta.contentType,
          contentId: meta.contentId,
          locale: meta.locale,
          createdBy: actor.id,
          updatedBy: actor.id,
        })),
      )
      .onConflictDoUpdate({
        target: r.fromPath,
        set: {
          toPath: sql`excluded.to_path`,
          status: sql`excluded.status`,
          source: sql`excluded.source`,
          contentType: sql`excluded.content_type`,
          contentId: sql`excluded.content_id`,
          locale: sql`excluded.locale`,
          updatedBy: sql`excluded.updated_by`,
          updatedAt: sql`now()`,
        },
      });
  }
  // Entries that followed another one share its target: one statement per target.
  const byTarget = new Map<string, RedirectRule[]>();
  for (const rule of changes.followed) {
    const key = `${rule.status} ${rule.to ?? ''}`;
    const list = byTarget.get(key);
    if (list) list.push(rule);
    else byTarget.set(key, [rule]);
  }
  for (const rules of byTarget.values()) {
    const { to, status } = rules[0]!;
    for (const part of chunks(rules.map((rule) => rule.from))) {
      await tx
        .update(r)
        .set({ toPath: to, status, updatedBy: actor.id, updatedAt: sql`now()` })
        .where(inArray(r.fromPath, part));
    }
  }
  const sources = changedSources(changes);
  if (sources.length > 0) await emitRedirectsUpdated(tx, sources);
  return { changes, sources };
}

/** At most this many paths of an automatic change are listed in its audit entry. */
const AUDIT_PATHS = 50;

/**
 * Logs an automatic change of the table (`seo.redirects_auto`): why, for which content, and the
 * sources written, followed and removed. Removed entries are listed in full up to the limit:
 * content took their address (content first).
 */
export async function auditAuto(
  tx: Executor,
  actor: RedirectActor,
  reason: 'slug_change' | 'routes_change' | 'type_key_change' | 'delete' | 'publish' | 'replay',
  changes: PlanChanges<RedirectMeta>,
  content: { type: string; id: string } | null,
): Promise<void> {
  const { removed, written, followed } = changes;
  if (removed.length + written.length + followed.length === 0) return;
  await audit(tx, {
    action: 'seo.redirects_auto',
    actorId: actor.id,
    targetType: content?.type ?? 'redirects',
    ...(content && { targetId: content.id }),
    details: {
      reason,
      written: written.slice(0, AUDIT_PATHS).map(({ rule }) => ({
        from: rule.from,
        to: rule.to,
        status: rule.status,
      })),
      writtenCount: written.length,
      followed: followed.slice(0, AUDIT_PATHS).map((f) => f.from),
      followedCount: followed.length,
      removed: removed.slice(0, AUDIT_PATHS),
      removedCount: removed.length,
    },
    ip: actor.ip,
  });
}
