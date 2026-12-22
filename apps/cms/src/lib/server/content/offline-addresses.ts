// The addresses of languages that were taken offline (docs/spec/README.md chapter 16; docs/adr/0041,
// 0042). Taking a language offline keeps its whole address, since any part of it can change before the
// language is published again or deleted: the slug, the route template, and for a catalog item
// its category, the category's slug and the type key. Authors have no publication: switching their
// public page off takes every language of it offline at once. The redirect table starts its 301 or 410
// there (`modules/seo/auto.ts`).
import { schema, type Executor } from '@bluepax/db';
import { and, eq, sql } from 'drizzle-orm';

/** Content published per language (as in `drafts` and `revisions`), and authors. */
type EntityType = 'page' | 'post' | 'catalog_item' | 'author';

const o = schema.offlineAddresses;

const of = (type: EntityType, id: string, locale?: string) =>
  and(
    eq(o.entityType, type),
    eq(o.entityId, id),
    locale === undefined ? undefined : eq(o.locale, locale),
  );

/** Keeps the address of a language that goes offline. */
export async function keepOfflineAddress(
  tx: Executor,
  type: EntityType,
  id: string,
  locale: string,
  path: string,
): Promise<void> {
  await tx
    .insert(o)
    .values({ entityType: type, entityId: id, locale, path })
    .onConflictDoUpdate({
      target: [o.entityType, o.entityId, o.locale],
      set: { path, createdAt: sql`now()` },
    });
}

/** The kept addresses of an item's offline languages. */
export async function offlineAddresses(
  db: Executor,
  type: EntityType,
  id: string,
): Promise<Map<string, string>> {
  const rows = await db.select({ locale: o.locale, path: o.path }).from(o).where(of(type, id));
  return new Map(rows.map((row) => [row.locale, row.path]));
}

/** Forgets the address of one language, or of every language of an item. */
export async function forgetOfflineAddresses(
  tx: Executor,
  type: EntityType,
  id: string,
  locale?: string,
): Promise<void> {
  await tx.delete(o).where(of(type, id, locale));
}
