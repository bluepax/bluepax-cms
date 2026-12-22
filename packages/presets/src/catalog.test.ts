import { describe, expect, it } from 'vitest';
import { configFromPreset, validateConfig } from './index.ts';

// The `catalog` section of the instance configuration (docs/spec/README.md chapter 3, "目录";
// docs/adr/0037): what a config file may say, what it means, and what is refused.
const answers = {
  name: 'Example Site',
  contentLanguages: ['zh-Hans', 'en'],
  primaryLanguage: 'zh-Hans',
  adminLocale: 'zh' as const,
  frontendBaseUrl: 'https://www.example.com',
};
const base = configFromPreset({ ...answers, type: 'corporate' });
const withCatalog = (catalog: unknown) => validateConfig({ ...base, catalog });
const problems = (catalog: unknown): string => {
  try {
    withCatalog(catalog);
  } catch (error) {
    return (error as Error).message;
  }
  return '';
};

describe('catalog section', () => {
  it('is empty in every preset, with the brand dictionary on', () => {
    for (const type of ['corporate', 'blog'] as const) {
      expect(configFromPreset({ ...answers, type }).catalog).toEqual({
        types: [],
        categories: [],
        specs: [],
        brandsEnabled: true,
        brands: [],
      });
    }
    // A config file written before the section existed.
    expect(validateConfig({ ...base, catalog: undefined }).catalog).toEqual(base.catalog);
  });

  it('fills in the defaults and orders names by content language', () => {
    const { catalog } = withCatalog({
      types: [{ key: 'products', name: { en: 'Products', 'zh-Hans': '产品' } }],
      categories: [
        { type: 'products', name: { en: 'Pumps', 'zh-Hans': '泵' }, slug: 'pumps' },
        { type: 'products', name: { en: 'Valves' }, slug: { en: 'valves' }, showFilters: false },
      ],
      specs: [
        { key: 'flow', name: { en: 'Flow' }, unit: 'm³/h', type: 'number', types: ['products'] },
        {
          key: 'material',
          type: 'enum',
          multiple: true,
          categories: [
            { locale: 'en', slug: 'pumps' },
            { locale: 'en', slug: 'pumps' },
          ],
          options: [{ key: 'steel', label: { en: 'Steel' } }],
        },
        // `multiple` only means something for enum specs.
        { key: 'note', type: 'text', multiple: true },
      ],
      brands: [{ key: 'acme', name: { en: 'Acme' } }],
    });
    expect(catalog.types).toEqual([
      {
        key: 'products',
        name: { 'zh-Hans': '产品', en: 'Products' },
        enabled: true,
        defaultBusinessType: null,
      },
    ]);
    expect(catalog.categories).toEqual([
      {
        type: 'products',
        name: { 'zh-Hans': '泵', en: 'Pumps' },
        slug: { 'zh-Hans': 'pumps', en: 'pumps' },
        showFilters: true,
      },
      { type: 'products', name: { en: 'Valves' }, slug: { en: 'valves' }, showFilters: false },
    ]);
    expect(catalog.specs).toEqual([
      {
        key: 'flow',
        name: { en: 'Flow' },
        unit: 'm³/h',
        type: 'number',
        multiple: false,
        filterable: false,
        onCard: false,
        types: ['products'],
        categories: [],
        options: [],
      },
      {
        key: 'material',
        name: {},
        unit: '',
        type: 'enum',
        multiple: true,
        filterable: false,
        onCard: false,
        types: [],
        categories: [{ locale: 'en', slug: 'pumps' }],
        options: [{ key: 'steel', label: { en: 'Steel' } }],
      },
      expect.objectContaining({ key: 'note', type: 'text', multiple: false }),
    ]);
    expect(catalog.brandsEnabled).toBe(true);
    expect(catalog.brands).toEqual([{ key: 'acme', name: { en: 'Acme' } }]);
  });

  it.each([
    ['a key twice', { types: [{ key: 'products' }, { key: 'products' }] }, 'catalog.types.1.key'],
    ['a key that is not one', { types: [{ key: 'Products' }] }, 'catalog.types.0.key'],
    [
      'a name in a language the site does not have',
      { types: [{ key: 'products', name: { fr: 'Produits' } }] },
      'catalog.types.0.name.fr',
    ],
    [
      'a category of an unknown type',
      { categories: [{ type: 'parts', name: { en: 'Pumps' }, slug: 'pumps' }] },
      'catalog.categories.0.type',
    ],
    [
      'a category without a name',
      { types: [{ key: 'products' }], categories: [{ type: 'products', slug: 'pumps' }] },
      'catalog.categories.0.name',
    ],
    [
      'a category without a slug for a named language',
      {
        types: [{ key: 'products' }],
        categories: [
          { type: 'products', name: { en: 'Pumps', 'zh-Hans': '泵' }, slug: { en: 'pumps' } },
        ],
      },
      'catalog.categories.0.slug.zh-Hans',
    ],
    [
      'two categories with one slug in a language',
      {
        types: [{ key: 'products' }, { key: 'services' }],
        categories: [
          { type: 'products', name: { en: 'Pumps' }, slug: 'pumps' },
          { type: 'services', name: { en: 'Pump care' }, slug: 'pumps' },
        ],
      },
      'catalog.categories.1.slug.en',
    ],
    [
      'a spec for an unknown type',
      { specs: [{ key: 'flow', type: 'number', types: ['products'] }] },
      'catalog.specs.0.types.0',
    ],
    [
      'a spec for an unknown category',
      { specs: [{ key: 'flow', type: 'number', categories: [{ locale: 'en', slug: 'pumps' }] }] },
      'catalog.specs.0.categories.0',
    ],
    [
      'options on a number spec',
      { specs: [{ key: 'flow', type: 'number', options: [{ key: 'a', label: {} }] }] },
      'catalog.specs.0.options',
    ],
    [
      'an option key twice',
      {
        specs: [
          {
            key: 'material',
            type: 'enum',
            options: [
              { key: 'steel', label: {} },
              { key: 'steel', label: {} },
            ],
          },
        ],
      },
      'catalog.specs.0.options.1.key',
    ],
    ['a brand key twice', { brands: [{ key: 'acme' }, { key: 'acme' }] }, 'catalog.brands.1.key'],
    ['an unknown field', { items: [] }, 'catalog'],
  ])('refuses %s', (_name, catalog, path) => {
    expect(problems(catalog)).toContain(path);
  });
});
