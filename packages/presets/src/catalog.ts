// The `catalog` section of the instance configuration (docs/spec/README.md chapter 3, "目录";
// chapter 8; docs/adr/0037): the catalog types, the categories an instance starts with, the spec
// dictionary with its options and scopes, and the brand dictionary with its switch. They are
// definitions of the instance, so a config file rebuilds them; catalog items, covers, logos and
// the categories' descriptions and SEO fields are content and are entered in the admin.
import { isSlug } from '@bluepax/core';
import { z } from 'zod';

/** Most catalog types, categories, specs, options per spec and brands of an instance. */
export const CATALOG_TYPES_MAX = 50;
export const CATALOG_CATEGORIES_MAX = 500;
export const CATALOG_SPECS_MAX = 300;
export const CATALOG_SPEC_OPTIONS_MAX = 200;
export const CATALOG_BRANDS_MAX = 500;
/** Longest name of a type, category, spec, option or brand. */
export const CATALOG_NAME_MAX_LENGTH = 200;
export const CATALOG_UNIT_MAX_LENGTH = 20;

export const CATALOG_SPEC_TYPES = ['number', 'text', 'enum'] as const;
export type CatalogSpecType = (typeof CATALOG_SPEC_TYPES)[number];

const CATALOG_KEY = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * A key of a catalog type, spec, option or brand: lowercase Latin letters, digits and hyphens,
 * starting with a letter, at most 40 characters.
 */
export function isCatalogKey(value: string): boolean {
  return CATALOG_KEY.test(value);
}

const key = z.string().regex(CATALOG_KEY, 'must be a lowercase key such as products');
const names = z.record(z.string(), z.string().trim().max(CATALOG_NAME_MAX_LENGTH)).default({});
const slug = z.string().trim().refine(isSlug, 'must be lowercase a-z, 0-9 and single hyphens');

const catalogType = z.strictObject({
  key,
  name: names,
  enabled: z.boolean().default(true),
  /** Key of a business type of the `inquiries` section; null for none. */
  defaultBusinessType: key.nullable().default(null),
});

const category = z.strictObject({
  /** Key of its catalog type. */
  type: key,
  name: names,
  /** One slug for every named language, or a slug per language. */
  slug: z.union([slug, z.record(z.string(), slug)]),
  showFilters: z.boolean().default(true),
});

const specOption = z.strictObject({ key, label: names });

const spec = z.strictObject({
  key,
  name: names,
  unit: z.string().trim().max(CATALOG_UNIT_MAX_LENGTH).default(''),
  type: z.enum(CATALOG_SPEC_TYPES),
  /** Enum specs: whether an item may have several options. */
  multiple: z.boolean().default(false),
  filterable: z.boolean().default(false),
  onCard: z.boolean().default(false),
  /** Keys of the catalog types the spec applies to as a whole. */
  types: z.array(key).default([]),
  /** Single categories the spec applies to, each named by its slug in one language. */
  categories: z.array(z.strictObject({ locale: z.string(), slug })).default([]),
  options: z.array(specOption).max(CATALOG_SPEC_OPTIONS_MAX).default([]),
});

const brand = z.strictObject({ key, name: names });

export const catalogConfigSchema = z
  .strictObject({
    types: z.array(catalogType).max(CATALOG_TYPES_MAX).default([]),
    categories: z.array(category).max(CATALOG_CATEGORIES_MAX).default([]),
    specs: z.array(spec).max(CATALOG_SPECS_MAX).default([]),
    /** Off: items show and give out no brand; the dictionary is kept. */
    brandsEnabled: z.boolean().default(true),
    brands: z.array(brand).max(CATALOG_BRANDS_MAX).default([]),
  })
  .prefault({});

/** Text per content language, in the order of the content languages; empty texts are left out. */
type Names = Record<string, string>;

export interface CatalogTypeSeed {
  key: string;
  name: Names;
  enabled: boolean;
  defaultBusinessType: string | null;
}

export interface CatalogCategorySeed {
  type: string;
  name: Names;
  /** Slug per language; the same languages as `name`. */
  slug: Record<string, string>;
  showFilters: boolean;
}

export interface CatalogSpecSeed {
  key: string;
  name: Names;
  unit: string;
  type: CatalogSpecType;
  multiple: boolean;
  filterable: boolean;
  onCard: boolean;
  types: string[];
  categories: { locale: string; slug: string }[];
  options: { key: string; label: Names }[];
}

export interface CatalogBrandSeed {
  key: string;
  name: Names;
}

export interface CatalogConfig {
  types: CatalogTypeSeed[];
  categories: CatalogCategorySeed[];
  specs: CatalogSpecSeed[];
  brandsEnabled: boolean;
  brands: CatalogBrandSeed[];
}

/**
 * Checks the section against the content languages and against itself: names only in content
 * languages, unique keys, categories of known types with a slug per named language (unique per
 * language), spec scopes that name known types and categories, options only on enum specs.
 * `canonical` turns a language tag into its canonical form (null when it is not one).
 */
export function normalizeCatalog(
  input: z.output<typeof catalogConfigSchema>,
  codes: readonly string[],
  ctx: z.RefinementCtx,
  canonical: (value: string) => string | null,
): CatalogConfig {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path: ['catalog', ...path], message });

  const namesOf = (value: Record<string, string>, path: (string | number)[]): Names => {
    const given = new Map<string, string>();
    for (const [tag, text] of Object.entries(value)) {
      const code = canonical(tag);
      if (!code || !codes.includes(code))
        issue([...path, tag], 'must be one of the content languages');
      else if (text) given.set(code, text);
    }
    // Keys follow the order of the content languages so exports are stable.
    const result: Names = {};
    for (const code of codes) {
      const text = given.get(code);
      if (text) result[code] = text;
    }
    return result;
  };

  const uniqueKey = (seen: Set<string>, value: string, path: (string | number)[]) => {
    if (seen.has(value)) issue(path, 'is used twice');
    seen.add(value);
  };

  const typeKeys = new Set<string>();
  const types = input.types.map((type, index): CatalogTypeSeed => {
    uniqueKey(typeKeys, type.key, ['types', index, 'key']);
    return { ...type, name: namesOf(type.name, ['types', index, 'name']) };
  });

  const taken = new Map<string, Set<string>>();
  const categories = input.categories.map((entry, index): CatalogCategorySeed => {
    const path = ['categories', index];
    if (!typeKeys.has(entry.type)) issue([...path, 'type'], 'is not a catalog type');
    const name = namesOf(entry.name, [...path, 'name']);
    if (Object.keys(name).length === 0) {
      issue([...path, 'name'], 'needs a name in at least one content language');
    }
    const slugs = new Map<string, string>();
    if (typeof entry.slug === 'string') {
      for (const code of Object.keys(name)) slugs.set(code, entry.slug);
    } else {
      for (const [tag, value] of Object.entries(entry.slug)) {
        const code = canonical(tag);
        if (!code || !(code in name)) {
          issue([...path, 'slug', tag], 'must be a language the category has a name in');
        } else slugs.set(code, value);
      }
    }
    const slug: Record<string, string> = {};
    for (const code of Object.keys(name)) {
      const value = slugs.get(code);
      if (!value) {
        issue([...path, 'slug', code], 'is missing');
        continue;
      }
      const used = taken.get(code) ?? new Set<string>();
      if (used.has(value)) {
        issue([...path, 'slug', code], `"${value}" is used by another category in this language`);
      }
      used.add(value);
      taken.set(code, used);
      slug[code] = value;
    }
    return { type: entry.type, name, slug, showFilters: entry.showFilters };
  });

  const specKeys = new Set<string>();
  const specs = input.specs.map((entry, index): CatalogSpecSeed => {
    const path = ['specs', index];
    uniqueKey(specKeys, entry.key, [...path, 'key']);
    for (const [i, type] of entry.types.entries()) {
      if (!typeKeys.has(type)) issue([...path, 'types', i], 'is not a catalog type');
    }
    const scoped = entry.categories.map((ref, i) => {
      const code = canonical(ref.locale);
      if (!code || !taken.get(code)?.has(ref.slug)) {
        issue([...path, 'categories', i], 'is not a category of this configuration');
      }
      return { locale: code ?? ref.locale, slug: ref.slug };
    });
    if (entry.type !== 'enum' && entry.options.length > 0) {
      issue([...path, 'options'], 'only enum specs have options');
    }
    const optionKeys = new Set<string>();
    const options = entry.options.map((option, i) => {
      uniqueKey(optionKeys, option.key, [...path, 'options', i, 'key']);
      return { key: option.key, label: namesOf(option.label, [...path, 'options', i, 'label']) };
    });
    return {
      key: entry.key,
      name: namesOf(entry.name, [...path, 'name']),
      unit: entry.unit,
      type: entry.type,
      multiple: entry.type === 'enum' && entry.multiple,
      filterable: entry.filterable,
      onCard: entry.onCard,
      types: [...new Set(entry.types)],
      categories: scoped.filter(
        (ref, i) => scoped.findIndex((r) => r.locale === ref.locale && r.slug === ref.slug) === i,
      ),
      options,
    };
  });

  const brandKeys = new Set<string>();
  const brands = input.brands.map((entry, index): CatalogBrandSeed => {
    uniqueKey(brandKeys, entry.key, ['brands', index, 'key']);
    return { key: entry.key, name: namesOf(entry.name, ['brands', index, 'name']) };
  });

  return { types, categories, specs, brandsEnabled: input.brandsEnabled, brands };
}
