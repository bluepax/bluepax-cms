// One version snapshot of a catalog item language (docs/adr/0020, 0037), read-only, with what
// differs from the version the editor edits now. Loading it into the working copy is the
// editor's `?/rollback` action.
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { CATALOG_EDIT } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { mediaContext } from '#lib/server/media-actions.ts';
import { listBrands } from '#lib/server/modules/catalog/brands.ts';
import { categoryOptions } from '#lib/server/modules/catalog/categories.ts';
import { catalogSetup } from '#lib/server/modules/catalog/common.ts';
import { CatalogError } from '#lib/server/modules/catalog/errors.ts';
import {
  getItem,
  getItemRevision,
  getItemTranslation,
  pickItems,
  specFields,
} from '#lib/server/modules/catalog/items.ts';
import { getMediaViews } from '#lib/server/modules/media/library.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  requirePermission(locals, CATALOG_EDIT);
  const { db, storage } = mediaContext();
  const locale = url.searchParams.get('locale') ?? '';
  try {
    const item = await getItem(db, params.id);
    const revision = await getItemRevision(db, item.id, locale, params.revisionId);
    const current = await getItemTranslation(db, item.id, locale);
    const setup = await catalogSetup(db);
    const { shared } = revision;
    const [media, categories, brands, related, specs] = await Promise.all([
      getMediaViews(db, storage, [...shared.gallery, ...shared.downloads.map((d) => d.mediaId)]),
      categoryOptions(db),
      shared.brandId ? listBrands(db) : [],
      pickItems(db, { locale, ids: shared.relatedIds }),
      specFields(db),
    ]);
    const text = (names: Record<string, string> | undefined, fallback: string) =>
      names?.[locale] ?? names?.[setup.primary] ?? Object.values(names ?? {})[0] ?? fallback;
    const mediaOf = (id: string) => {
      const view = media.find((v) => v.id === id);
      return { name: view?.name ?? id, thumbUrl: view?.thumbUrl ?? null };
    };
    return {
      item: { id: item.id },
      locale,
      dir: setup.languages.find((l) => l.code === locale)?.dir ?? 'ltr',
      revision,
      shared: {
        category: text(categories.find((c) => c.id === shared.categoryId)?.names, '—'),
        brand: shared.brandId ? text(brands.find((b) => b.id === shared.brandId)?.name, '—') : '—',
        gallery: shared.gallery.map(mediaOf),
        downloads: shared.downloads.map((d) => ({
          file: mediaOf(d.mediaId).name,
          title: text(d.title, ''),
        })),
        related: related.map((r) => r.name),
        // Every stored value of a spec that still exists, as text.
        specs: specs.flatMap((spec) => {
          const value = shared.specs[spec.id];
          if (!value) return [];
          const shown =
            'num' in value
              ? `${value.num}${spec.unit ? ` ${spec.unit}` : ''}`
              : 'text' in value
                ? (value.text[locale] ?? '')
                : spec.options
                    .filter((o) => value.options.includes(o.id))
                    .map((o) => text(o.label, o.key))
                    .join(m.list_separator());
          return shown ? [{ name: text(spec.name, spec.key), value: shown }] : [];
        }),
      },
      version: current.updatedAt.toISOString(),
      sharedVersion: item.updatedAt.toISOString(),
    };
  } catch (err) {
    if (
      err instanceof CatalogError &&
      (err.code === 'not_found' || err.code === 'revision_not_found')
    ) {
      error(404, m.error_not_found());
    }
    throw err;
  }
};
