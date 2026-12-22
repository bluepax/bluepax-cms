// Slugs of pages (docs/spec/README.md chapters 3 and 16): lowercase Latin, unique per language,
// and never one of the reserved slugs — those of the instance configuration's frontend section,
// the fixed segments of the route templates (`blog`, `authors`, ...) and the keys of the catalog
// types, which are the first segment of every catalog address (docs/adr/0039).
import { isSlug } from '@bluepax/core';
import { schema, type Executor } from '@bluepax/db';
import { routeFixedSegments } from '@bluepax/presets';
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { catalogTypeKeys } from '../../content/routes.ts';
import { copiesUsingSlugs, copiesWithSlug } from '../../content/working-copies.ts';
import { instanceSettings } from '../../instance.ts';
import { PageError } from './errors.ts';

/**
 * Reserved slugs: the configured ones (frontend section), the route templates' segments and the
 * keys of the catalog types, enabled or not and whether the catalog module is on or off.
 */
export async function reservedSlugs(db: Executor): Promise<Set<string>> {
  const config = await instanceSettings(db);
  return new Set([
    ...config.frontend.reservedSlugs,
    ...routeFixedSegments(config.frontend.routes),
    ...(await catalogTypeKeys(db)),
  ]);
}

/**
 * Checks a slug for one language: lowercase Latin (`isSlug`), not reserved, not used by another
 * page in the same language (`slug_taken`, 409) — live, or (unless `copies` is false, as when
 * publishing) in another page's working copy (docs/adr/0020).
 */
export async function checkSlug(
  db: Executor,
  locale: string,
  slug: string,
  pageId?: string,
  { copies = true }: { copies?: boolean } = {},
): Promise<void> {
  if (!isSlug(slug)) throw new PageError('invalid', { fields: ['slug'] });
  if ((await reservedSlugs(db)).has(slug)) {
    throw new PageError('slug_reserved', { fields: ['slug'] });
  }
  const [taken] = await db
    .select({ title: schema.pagesTranslations.title })
    .from(schema.pagesTranslations)
    .where(
      and(
        eq(schema.pagesTranslations.locale, locale),
        eq(schema.pagesTranslations.slug, slug),
        pageId ? ne(schema.pagesTranslations.entityId, pageId) : undefined,
      ),
    );
  if (taken) throw new PageError('slug_taken', { fields: ['slug'], title: taken.title });
  if (!copies) return;
  const [copy] = await copiesWithSlug(db, 'page', locale, slug, pageId);
  if (copy) throw new PageError('slug_taken', { fields: ['slug'], title: copy.title });
}

/**
 * Page languages that use any of the given slugs, live or in a working copy, e.g. before they
 * become reserved.
 */
export async function pagesUsingSlugs(db: Executor, slugs: readonly string[]) {
  if (slugs.length === 0) return [];
  const live = await db
    .select({
      pageId: schema.pagesTranslations.entityId,
      locale: schema.pagesTranslations.locale,
      slug: schema.pagesTranslations.slug,
      title: schema.pagesTranslations.title,
    })
    .from(schema.pagesTranslations)
    .where(inArray(schema.pagesTranslations.slug, [...slugs]))
    .orderBy(asc(schema.pagesTranslations.slug), asc(schema.pagesTranslations.locale));
  const copies = (await copiesUsingSlugs(db, 'page', slugs)).filter(
    (c) => !live.some((l) => l.pageId === c.id && l.locale === c.locale && l.slug === c.slug),
  );
  return [...live, ...copies.map(({ id, ...rest }) => ({ pageId: id, ...rest }))];
}
