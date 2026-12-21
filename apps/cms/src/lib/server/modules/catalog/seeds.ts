// The `catalog` section of the instance configuration (chapter 2, "目录"; docs/adr/0037). An
// instance starts with the catalog types, categories, spec dictionary and brand dictionary of
// its config file; the export writes the current ones back in the same format, so a fresh
// instance gets the same definitions. Catalog items, covers, logos and the categories'
// descriptions and SEO fields are content and are not part of it.
// This file only uses the tables, so instance.ts can import it without a cycle.
import { schema, type Executor, type Localized } from '@bluepax/db';
import type {
  CatalogBrandSeed,
  CatalogCategorySeed,
  CatalogConfig,
  CatalogSpecSeed,
  CatalogTypeSeed,
} from '@bluepax/presets';
import { asc, eq } from 'drizzle-orm';
import { emptySeo } from '../../content/seo.ts';

/** Settings row of the module; holds the brand dictionary's switch. */
export const CATALOG_SETTINGS_KEY = 'catalog';

/** Creates the definitions of a configuration, in order (initialisation only). */
export async function seedCatalog(tx: Executor, config: CatalogConfig): Promise<void> {
  if (!config.brandsEnabled) {
    await tx
      .insert(schema.settings)
      .values({ key: CATALOG_SETTINGS_KEY, value: { brandsEnabled: false } });
  }

  const typeIds = new Map<string, string>();
  for (const [index, seed] of config.types.entries()) {
    const [row] = await tx
      .insert(schema.catalogTypes)
      .values({
        key: seed.key,
        name: seed.name,
        enabled: seed.enabled,
        defaultBusinessType: seed.defaultBusinessType,
        sortOrder: index * 10,
      })
      .returning({ id: schema.catalogTypes.id });
    typeIds.set(seed.key, row!.id);
  }

  // Categories are found again by their slug in a language (the spec scopes name them so).
  const categoryIds = new Map<string, string>();
  const perType = new Map<string, number>();
  for (const seed of config.categories) {
    const position = perType.get(seed.type) ?? 0;
    perType.set(seed.type, position + 1);
    const [row] = await tx
      .insert(schema.categories)
      .values({
        catalogTypeId: typeIds.get(seed.type)!,
        showFilters: seed.showFilters,
        sortOrder: position * 10,
      })
      .returning({ id: schema.categories.id });
    await tx.insert(schema.categoriesTranslations).values(
      Object.entries(seed.name).map(([locale, name]) => ({
        entityId: row!.id,
        locale,
        name,
        slug: seed.slug[locale]!,
        seo: emptySeo(),
      })),
    );
    for (const [locale, slug] of Object.entries(seed.slug)) {
      categoryIds.set(`${locale} ${slug}`, row!.id);
    }
  }

  for (const [index, seed] of config.specs.entries()) {
    const [row] = await tx
      .insert(schema.specDefinitions)
      .values({
        key: seed.key,
        name: seed.name,
        unit: seed.unit,
        type: seed.type,
        multiple: seed.multiple,
        filterable: seed.filterable,
        onCard: seed.onCard,
        sortOrder: index * 10,
      })
      .returning({ id: schema.specDefinitions.id });
    const specId = row!.id;
    const scoped = new Set(
      seed.categories.map((ref) => categoryIds.get(`${ref.locale} ${ref.slug}`)!),
    );
    const scopes = [
      ...seed.types.map((key) => ({ specId, catalogTypeId: typeIds.get(key)! })),
      ...[...scoped].map((categoryId) => ({ specId, categoryId })),
    ];
    if (scopes.length > 0) await tx.insert(schema.specScopes).values(scopes);
    if (seed.options.length > 0) {
      await tx.insert(schema.specOptions).values(
        seed.options.map((option, n) => ({
          specId,
          key: option.key,
          label: option.label,
          sortOrder: n * 10,
        })),
      );
    }
  }

  if (config.brands.length > 0) {
    await tx
      .insert(schema.brands)
      .values(
        config.brands.map((seed, n) => ({ key: seed.key, name: seed.name, sortOrder: n * 10 })),
      );
  }
}

/** Texts of the given content languages, in their order. */
function namesIn(value: Localized | null, codes: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const code of codes) {
    const text = value?.[code];
    if (text) result[code] = text;
  }
  return result;
}

/**
 * The current definitions in the configuration format, in their order. Names of languages that
 * are no longer content languages are left out, and so are categories without a name in any
 * content language (with the spec scopes that point at them): the result is always a valid
 * section for these languages.
 */
export async function catalogSeeds(db: Executor, codes: readonly string[]): Promise<CatalogConfig> {
  const types = await db
    .select()
    .from(schema.catalogTypes)
    .orderBy(asc(schema.catalogTypes.sortOrder), asc(schema.catalogTypes.createdAt));
  const [settings] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, CATALOG_SETTINGS_KEY));
  // The same reading as `brandsEnabled` in common.ts, which this file cannot import (cycle).
  const brandsEnabled =
    (settings?.value as { brandsEnabled?: unknown } | undefined)?.brandsEnabled !== false;
  const brands = await db
    .select()
    .from(schema.brands)
    .orderBy(asc(schema.brands.sortOrder), asc(schema.brands.createdAt));
  const brandSeeds = brands.map((brand): CatalogBrandSeed => ({
    key: brand.key,
    name: namesIn(brand.name, codes),
  }));
  // Without catalog types there are no categories, and specs have nothing to apply to; most
  // instances without a catalog stop here.
  const specs = await db
    .select()
    .from(schema.specDefinitions)
    .orderBy(asc(schema.specDefinitions.sortOrder), asc(schema.specDefinitions.createdAt));
  if (types.length === 0 && specs.length === 0) {
    return { types: [], categories: [], specs: [], brandsEnabled, brands: brandSeeds };
  }

  const typeKeys = new Map(types.map((type) => [type.id, type.key]));
  const typeSeeds = types.map((type): CatalogTypeSeed => ({
    key: type.key,
    name: namesIn(type.name, codes),
    enabled: type.enabled,
    defaultBusinessType: type.defaultBusinessType,
  }));

  const c = schema.categories;
  const ct = schema.categoriesTranslations;
  const rows = await db
    .select({
      id: c.id,
      typeId: c.catalogTypeId,
      showFilters: c.showFilters,
      locale: ct.locale,
      name: ct.name,
      slug: ct.slug,
    })
    .from(c)
    .innerJoin(ct, eq(ct.entityId, c.id))
    .orderBy(asc(c.sortOrder), asc(c.createdAt), asc(c.id));
  const byId = new Map<
    string,
    { typeId: string; showFilters: boolean; versions: Map<string, { name: string; slug: string }> }
  >();
  for (const row of rows) {
    const entry = byId.get(row.id) ?? {
      typeId: row.typeId,
      showFilters: row.showFilters,
      versions: new Map(),
    };
    entry.versions.set(row.locale, { name: row.name, slug: row.slug });
    byId.set(row.id, entry);
  }
  const categorySeeds: CatalogCategorySeed[] = [];
  /** How a spec scope names each exported category: its slug in its first content language. */
  const refs = new Map<string, { locale: string; slug: string }>();
  // In the order of their types, then their own.
  for (const type of types) {
    for (const [id, entry] of byId) {
      if (entry.typeId !== type.id) continue;
      const seed: CatalogCategorySeed = {
        type: type.key,
        name: {},
        slug: {},
        showFilters: entry.showFilters,
      };
      for (const code of codes) {
        const version = entry.versions.get(code);
        if (!version) continue;
        seed.name[code] = version.name;
        seed.slug[code] = version.slug;
      }
      const first = Object.keys(seed.slug)[0];
      if (first === undefined) continue;
      refs.set(id, { locale: first, slug: seed.slug[first]! });
      categorySeeds.push(seed);
    }
  }

  const scopes = specs.length > 0 ? await db.select().from(schema.specScopes) : [];
  const options =
    specs.length > 0
      ? await db
          .select()
          .from(schema.specOptions)
          .orderBy(asc(schema.specOptions.sortOrder), asc(schema.specOptions.createdAt))
      : [];
  const specSeeds = specs.map((spec): CatalogSpecSeed => {
    const own = scopes.filter((scope) => scope.specId === spec.id);
    return {
      key: spec.key,
      name: namesIn(spec.name, codes),
      unit: spec.unit,
      type: spec.type,
      multiple: spec.type === 'enum' && spec.multiple,
      filterable: spec.filterable,
      onCard: spec.onCard,
      // In the order of the types and categories, so exports are stable.
      types: types.flatMap((type) =>
        own.some((scope) => scope.catalogTypeId === type.id) ? [typeKeys.get(type.id)!] : [],
      ),
      categories: [...refs].flatMap(([id, ref]) =>
        own.some((scope) => scope.categoryId === id) ? [ref] : [],
      ),
      options:
        spec.type === 'enum'
          ? options
              .filter((option) => option.specId === spec.id)
              .map((option) => ({ key: option.key, label: namesIn(option.label, codes) }))
          : [],
    };
  });

  return {
    types: typeSeeds,
    categories: categorySeeds,
    specs: specSeeds,
    brandsEnabled,
    brands: brandSeeds,
  };
}
