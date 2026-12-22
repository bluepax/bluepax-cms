// Working copies and version snapshots of publishable content (docs/spec/README.md chapter 6,
// "工作副本与版本"; docs/adr/0020). Live data only changes when something is published: edits
// of a published language go into its working copy (`drafts`, one row per language and one for
// the shared fields), every publication stores a snapshot in `revisions` (the latest 50 per item
// and language are kept), and a rollback loads a snapshot back into the working copy. The tables
// are shared by every module with publishable content; the modules decide what a part holds.
import { schema, type DraftStatus, type Executor } from '@bluepax/db';
import { and, asc, desc, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import type { UsageRef } from '../modules/media/library.ts';
import { forgetOfflineAddresses } from './offline-addresses.ts';
import { removeSchedules } from './schedules.ts';
import { isUuid } from './status.ts';

/** Kinds of content with working copies. */
export type CopyType = 'page' | 'post' | 'catalog_item';

/** `locale` of the part that holds the fields shared by all languages. */
export const SHARED = '';

/** Snapshots kept per item and language (chapter 25, "版本历史"). */
export const REVISIONS_KEPT = 50;

export interface CopyRow {
  id: string;
  locale: string;
  content: unknown;
  status: DraftStatus;
  createdAt: Date;
  updatedAt: Date;
  updatedBy: string | null;
}

const d = schema.drafts;
const r = schema.revisions;

const copyColumns = {
  id: d.id,
  locale: d.locale,
  content: d.content,
  status: d.status,
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
  updatedBy: d.updatedBy,
};

/** The working copy of one part, locked for the rest of the transaction with `lock`. */
export async function findCopy(
  db: Executor,
  type: CopyType,
  id: string,
  locale: string,
  lock = false,
): Promise<CopyRow | undefined> {
  const query = db
    .select(copyColumns)
    .from(d)
    .where(and(eq(d.entityType, type), eq(d.entityId, id), eq(d.locale, locale)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/** Review state of the working copies of the items, by item and part (`''` = shared). */
export async function copyStates(
  db: Executor,
  type: CopyType,
  ids: readonly string[],
): Promise<Map<string, Map<string, DraftStatus>>> {
  const map = new Map<string, Map<string, DraftStatus>>();
  if (ids.length === 0) return map;
  const rows = await db
    .select({ id: d.entityId, locale: d.locale, status: d.status })
    .from(d)
    .where(and(eq(d.entityType, type), inArray(d.entityId, [...ids])));
  for (const row of rows) {
    const parts = map.get(row.id) ?? new Map<string, DraftStatus>();
    parts.set(row.locale, row.status);
    map.set(row.id, parts);
  }
  return map;
}

/**
 * Writes the working copy of one part. An existing copy keeps its review state unless `status`
 * says otherwise; a new one starts as `draft`.
 */
export async function writeCopy(
  tx: Executor,
  type: CopyType,
  id: string,
  locale: string,
  content: unknown,
  actor: { id: string },
  status?: DraftStatus,
): Promise<void> {
  await tx
    .insert(d)
    .values({
      entityType: type,
      entityId: id,
      locale,
      content,
      status: status ?? 'draft',
      createdBy: actor.id,
      updatedBy: actor.id,
    })
    .onConflictDoUpdate({
      target: [d.entityType, d.entityId, d.locale],
      set: {
        content,
        updatedBy: actor.id,
        updatedAt: sql`now()`,
        ...(status && { status }),
      },
    });
}

/** Changes the review state of working copies (submitting for review, withdrawing). */
export async function setCopyStatus(
  tx: Executor,
  copyIds: readonly string[],
  status: DraftStatus,
  actor: { id: string },
): Promise<void> {
  if (copyIds.length === 0) return;
  await tx
    .update(d)
    .set({ status, updatedBy: actor.id, updatedAt: sql`now()` })
    .where(inArray(d.id, [...copyIds]));
}

/** Removes the working copies of an item: one part, the given parts, or all. */
export async function removeCopies(
  tx: Executor,
  type: CopyType,
  id: string,
  locales?: readonly string[],
): Promise<void> {
  await tx
    .delete(d)
    .where(
      and(
        eq(d.entityType, type),
        eq(d.entityId, id),
        locales ? inArray(d.locale, [...locales]) : undefined,
      ),
    );
}

/**
 * Removes working copies, snapshots, scheduled publications and the kept address of an offline
 * language with the content they belong to: one language, or the whole item (every language and
 * the shared part).
 */
export async function removeHistory(
  tx: Executor,
  type: CopyType,
  id: string,
  locale?: string,
): Promise<void> {
  await removeCopies(tx, type, id, locale === undefined ? undefined : [locale]);
  await removeSchedules(tx, type, id, locale);
  await forgetOfflineAddresses(tx, type, id, locale);
  await tx
    .delete(r)
    .where(
      and(
        eq(r.entityType, type),
        eq(r.entityId, id),
        locale === undefined ? undefined : eq(r.locale, locale),
      ),
    );
}

// ---------------------------------------------------------------------------------------------
// Snapshots

/** What went live at one publication. Pages have no shared fields (`{}`). */
export interface Snapshot<C = unknown, S = unknown> {
  content: C;
  shared: S;
}

export interface RevisionSummary {
  id: string;
  publishedAt: Date;
  /** Display name of the account that published; null when unknown or deleted. */
  publishedBy: string | null;
  /** Title and slug of the language at the time. */
  title: string;
  slug: string;
}

// Pages and posts have a `title`, catalog items a `name`.
const titleOf = sql<string>`coalesce(${r.snapshot} -> 'content' ->> 'title', ${r.snapshot} -> 'content' ->> 'name', '')`;
const slugOf = sql<string>`coalesce(${r.snapshot} -> 'content' ->> 'slug', '')`;

/**
 * Stores a snapshot and keeps only the latest REVISIONS_KEPT of the item's language. `at`
 * defaults to now; the first snapshot of a version published before working copies existed
 * carries its original publication time.
 */
export async function addRevision(
  tx: Executor,
  type: CopyType,
  id: string,
  locale: string,
  snapshot: Snapshot,
  publishedBy: string | null,
  at?: Date,
): Promise<string> {
  const [row] = await tx
    .insert(r)
    .values({
      entityType: type,
      entityId: id,
      locale,
      snapshot,
      publishedBy,
      ...(at && { publishedAt: at }),
    })
    .returning({ id: r.id });
  const where = and(eq(r.entityType, type), eq(r.entityId, id), eq(r.locale, locale)) as SQL;
  const kept = tx
    .select({ id: r.id })
    .from(r)
    .where(where)
    .orderBy(desc(r.publishedAt), desc(r.id))
    .limit(REVISIONS_KEPT);
  await tx.delete(r).where(and(where, notInArray(r.id, kept)));
  return row!.id;
}

/** The latest snapshot of an item's language: its ID, time and slug. */
export async function latestRevision(
  db: Executor,
  type: CopyType,
  id: string,
  locale: string,
): Promise<{ id: string; publishedAt: Date; slug: string } | undefined> {
  const [row] = await db
    .select({ id: r.id, publishedAt: r.publishedAt, slug: slugOf })
    .from(r)
    .where(and(eq(r.entityType, type), eq(r.entityId, id), eq(r.locale, locale)))
    .orderBy(desc(r.publishedAt), desc(r.id))
    .limit(1);
  return row;
}

/** Snapshots of an item's language, newest first. */
export async function listRevisions(
  db: Executor,
  type: CopyType,
  id: string,
  locale: string,
): Promise<RevisionSummary[]> {
  return db
    .select({
      id: r.id,
      publishedAt: r.publishedAt,
      publishedBy: schema.users.displayName,
      title: titleOf,
      slug: slugOf,
    })
    .from(r)
    .leftJoin(schema.users, eq(schema.users.id, r.publishedBy))
    .where(and(eq(r.entityType, type), eq(r.entityId, id), eq(r.locale, locale)))
    .orderBy(desc(r.publishedAt), desc(r.id));
}

/** One snapshot of an item's language, or undefined. */
export async function findRevision(
  db: Executor,
  type: CopyType,
  id: string,
  locale: string,
  revisionId: string,
): Promise<(RevisionSummary & { snapshot: Snapshot }) | undefined> {
  if (!isUuid(revisionId)) return undefined;
  const [row] = await db
    .select({
      id: r.id,
      publishedAt: r.publishedAt,
      publishedBy: schema.users.displayName,
      title: titleOf,
      slug: slugOf,
      snapshot: r.snapshot,
    })
    .from(r)
    .leftJoin(schema.users, eq(schema.users.id, r.publishedBy))
    .where(
      and(eq(r.entityType, type), eq(r.entityId, id), eq(r.locale, locale), eq(r.id, revisionId)),
    );
  return row ? { ...row, snapshot: row.snapshot as Snapshot } : undefined;
}

/** Number of snapshots per language of an item, e.g. for tests and the editor. */
export async function revisionCounts(
  db: Executor,
  type: CopyType,
  id: string,
): Promise<Map<string, number>> {
  const rows = await db
    .select({ locale: r.locale, n: sql<number>`count(*)::int` })
    .from(r)
    .where(and(eq(r.entityType, type), eq(r.entityId, id)))
    .groupBy(r.locale)
    .orderBy(asc(r.locale));
  return new Map(rows.map((row) => [row.locale, row.n]));
}

// ---------------------------------------------------------------------------------------------
// Slugs held by working copies

/**
 * Working copies of another item of the same type that claim a slug in a language, with their
 * title. Saving a working copy refuses such a slug, like one that is live (docs/adr/0020).
 */
export async function copiesWithSlug(
  db: Executor,
  type: CopyType,
  locale: string,
  slug: string,
  exceptId?: string,
): Promise<{ id: string; title: string }[]> {
  return db
    .select({
      id: d.entityId,
      title: sql<string>`coalesce(${d.content} ->> 'title', ${d.content} ->> 'name', '')`,
    })
    .from(d)
    .where(
      and(
        eq(d.entityType, type),
        eq(d.locale, locale),
        sql`${d.content} ->> 'slug' = ${slug}`,
        exceptId ? sql`${d.entityId} <> ${exceptId}` : undefined,
      ),
    );
}

/** Working copies of the type that use any of the slugs, e.g. before they become reserved. */
export async function copiesUsingSlugs(
  db: Executor,
  type: CopyType,
  slugs: readonly string[],
): Promise<{ id: string; locale: string; slug: string; title: string }[]> {
  if (slugs.length === 0) return [];
  return db
    .select({
      id: d.entityId,
      locale: d.locale,
      slug: sql<string>`${d.content} ->> 'slug'`,
      title: sql<string>`coalesce(${d.content} ->> 'title', ${d.content} ->> 'name', '')`,
    })
    .from(d)
    .where(
      and(
        eq(d.entityType, type),
        sql`${d.locale} <> ''`,
        sql`${d.content} ->> 'slug' in (${sql.join(
          slugs.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      ),
    )
    .orderBy(asc(d.locale));
}

// ---------------------------------------------------------------------------------------------
// Media

/**
 * Media usages of two versions of a part together — the version itself and its working copy —
 * so a media item that either uses cannot be deleted (docs/adr/0008, 0020). A field that is the
 * OG image in one of them keeps the purpose `og`.
 */
export function unionUses<T extends { ref: UsageRef }>(...lists: readonly (readonly T[])[]): T[] {
  const byKey = new Map<string, T>();
  for (const use of lists.flat()) {
    const key = `${use.ref.mediaId} ${use.ref.field} ${use.ref.locale ?? ''}`;
    const seen = byKey.get(key);
    if (!seen || (use.ref.purpose === 'og' && seen.ref.purpose !== 'og')) byKey.set(key, use);
  }
  return [...byKey.values()];
}
