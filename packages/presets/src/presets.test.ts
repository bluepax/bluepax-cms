import { describe, expect, it } from 'vitest';
import {
  BLOCK_KEYS,
  ConfigError,
  configFromPreset,
  DEFAULT_ROUTE_TEMPLATES,
  parseConfigYaml,
  stringifyConfig,
  textDirection,
  validateConfig,
} from './index.ts';

const answers = {
  name: 'Example Site',
  contentLanguages: ['zh-hans', 'en', 'ar'],
  primaryLanguage: 'zh-Hans',
  adminLocale: 'zh' as const,
  frontendBaseUrl: 'https://www.example.com/',
};

describe('presets', () => {
  it('turns on the corporate modules and all 13 blocks', () => {
    const config = configFromPreset({ ...answers, type: 'corporate' });
    expect(config.modules.enabled).toEqual([
      'ai',
      'catalog',
      'inquiries',
      'insights',
      'regions',
      'tracking',
    ]);
    expect(config.blocks.available).toEqual([...BLOCK_KEYS]);
    expect(config.site.publisher.type).toBe('organization');
  });

  it('gives a blog blocks 1–6, 9 and 11–13 and a person as publisher', () => {
    const config = configFromPreset({ ...answers, type: 'blog' });
    expect(config.modules.enabled).toEqual(['ai', 'insights', 'tracking']);
    expect(config.blocks.available).toEqual([
      'hero',
      'text-media',
      'cards',
      'steps',
      'stats',
      'logos',
      'featured-posts',
      'latest-posts',
      'contact-cta',
      'rich-text',
    ]);
    expect(config.site.publisher.type).toBe('person');
  });

  it('seeds one default post category for a blog, in the primary language', () => {
    expect(configFromPreset({ ...answers, type: 'blog' }).posts.categories).toEqual([
      { name: { 'zh-Hans': '综合' }, slug: { 'zh-Hans': 'general' } },
    ]);
    expect(
      configFromPreset({ ...answers, type: 'blog', primaryLanguage: 'en' }).posts.categories,
    ).toEqual([{ name: { en: 'General' }, slug: { en: 'general' } }]);
    expect(configFromPreset({ ...answers, type: 'corporate' }).posts.categories).toEqual([]);
  });

  it('normalises languages, directions and the base URL', () => {
    const config = configFromPreset({ ...answers, type: 'blog' });
    expect(config.languages.content).toEqual([
      { code: 'zh-Hans', dir: 'ltr' },
      { code: 'en', dir: 'ltr' },
      { code: 'ar', dir: 'rtl' },
    ]);
    expect(config.languages.primary).toBe('zh-Hans');
    expect(config.frontend.baseUrl).toBe('https://www.example.com');
    expect(textDirection('he')).toBe('rtl');
  });
});

describe('instance config', () => {
  const valid = configFromPreset({ ...answers, type: 'corporate' });

  it('round-trips through YAML', () => {
    const yaml = stringifyConfig(valid);
    expect(yaml.startsWith('# BluePax CMS instance configuration')).toBe(true);
    expect(parseConfigYaml(yaml)).toEqual(valid);
  });

  it('takes a file of an older version that names the time zone of the site', () => {
    // The setting is gone since 1.4 (docs/adr/0084); the export of 1.3 still initialises.
    const yaml = stringifyConfig(valid).replace(/^site:\n/m, 'site:\n  timezone: Asia/Shanghai\n');
    expect(yaml).toContain('timezone: Asia/Shanghai');
    expect(parseConfigYaml(yaml)).toEqual(valid);
  });

  it('reports every problem with its path', () => {
    try {
      validateConfig({
        ...valid,
        site: { ...valid.site, type: 'shop' },
        languages: { ...valid.languages, primary: 'fr' },
        modules: { enabled: ['shop'] },
        frontend: { baseUrl: 'ftp://example.com' },
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issues = (error as ConfigError).issues.join('\n');
      expect(issues).toContain('site.type');
      expect(issues).toContain('modules.enabled.0');
      expect(issues).toContain('frontend.baseUrl');
    }
  });

  it('requires the primary language to be a content language', () => {
    expect(() =>
      validateConfig({ ...valid, languages: { ...valid.languages, primary: 'fr' } }),
    ).toThrow(/languages.primary/);
  });

  it('fills the site fields that older config files do not have', () => {
    const config = validateConfig({
      ...valid,
      site: { type: 'blog', name: 'Old File', publisher: { type: 'person' } },
    });
    expect(config.site).toEqual({
      type: 'blog',
      name: 'Old File',
      publisher: { type: 'person', name: '', sameAs: [] },
      brandTerms: [],
      im: null,
    });
  });

  it('keeps instant messaging texts for content languages only, in language order', () => {
    const site = {
      ...valid.site,
      brandTerms: ['Example', 'Example', 'Ex'],
      publisher: {
        type: 'organization' as const,
        name: 'Example Ltd',
        sameAs: ['https://social.example.com/a', 'https://social.example.com/a'],
      },
      im: {
        channel: 'whatsapp',
        number: ' +15550100 ',
        text: { ar: 'مرحبا', 'zh-hans': '你好', en: '' },
      },
    };
    const config = validateConfig({ ...valid, site });
    expect(config.site.im).toEqual({
      channel: 'whatsapp',
      number: '+15550100',
      text: { 'zh-Hans': '你好', ar: 'مرحبا' },
    });
    expect(config.site.brandTerms).toEqual(['Example', 'Ex']);
    expect(config.site.publisher.sameAs).toEqual(['https://social.example.com/a']);

    expect(() =>
      validateConfig({ ...valid, site: { ...site, im: { ...site.im, text: { fr: 'Bonjour' } } } }),
    ).toThrow(/site.im.text.fr/);
    expect(() =>
      validateConfig({ ...valid, site: { ...site, im: { ...site.im, channel: 'What App' } } }),
    ).toThrow(/site.im.channel/);
    expect(() =>
      validateConfig({
        ...valid,
        site: { ...site, publisher: { ...site.publisher, sameAs: ['javascript:alert(1)'] } },
      }),
    ).toThrow(/site.publisher.sameAs.0/);
  });

  it('fills in the storage defaults of chapter 25', () => {
    const config = configFromPreset({ ...answers, type: 'blog' });
    expect(config.storage).toEqual({
      mode: 'local',
      origin: 'local',
      cacheDays: 365,
      uploadLimitsMb: { image: 20, document: 50, video: 200 },
    });
    expect(() => validateConfig({ ...config, storage: { mode: 'local', cacheDays: 0 } })).toThrow(
      /storage.cacheDays/,
    );
    expect(() =>
      validateConfig({ ...config, storage: { mode: 'local', uploadLimitsMb: { video: 0 } } }),
    ).toThrow(/storage.uploadLimitsMb.video/);
    // An exported configuration of a mirrored instance reads back (docs/adr/0029).
    expect(validateConfig({ ...config, storage: { mode: 'mirror' } }).storage.mode).toBe('mirror');
    expect(() => validateConfig({ ...config, storage: { mode: 'r2' } })).toThrow(/storage.mode/);
    // R2 as the origin only with the mirror (docs/adr/0030).
    const mirrored = { ...config, storage: { mode: 'mirror', origin: 'r2' } };
    expect(validateConfig(mirrored).storage.origin).toBe('r2');
    expect(() => validateConfig({ ...config, storage: { mode: 'local', origin: 'r2' } })).toThrow(
      /storage.origin/,
    );
    expect(() => validateConfig({ ...config, storage: { mode: 'mirror', origin: 'cdn' } })).toThrow(
      /storage.origin/,
    );
  });

  it('trims trailing slashes of the frontend base URL quickly', () => {
    const config = configFromPreset({ ...answers, type: 'blog' });
    const parse = (baseUrl: string) =>
      validateConfig({ ...config, frontend: { baseUrl } }).frontend.baseUrl;
    expect(parse('https://www.example.com/site///')).toBe('https://www.example.com/site');
    // `/\/+$/` needs seconds for this; the loop needs microseconds.
    const started = performance.now();
    expect(parse(`https://www.example.com${'/'.repeat(200_000)}x`)).toHaveLength(200_024);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('checks, sorts and deduplicates reserved slugs', () => {
    const config = configFromPreset({ ...answers, type: 'blog' });
    expect(config.frontend.reservedSlugs).toEqual([]);
    const frontend = (reservedSlugs: string[]) =>
      validateConfig({ ...config, frontend: { ...config.frontend, reservedSlugs } }).frontend;
    expect(frontend(['shop', 'events', 'shop']).reservedSlugs).toEqual(['events', 'shop']);
    expect(() => frontend(['Shop'])).toThrow(/frontend.reservedSlugs.0/);
    expect(() => frontend(['a b'])).toThrow(/frontend.reservedSlugs.0/);
  });

  it('keeps the route templates, with defaults for those left out', () => {
    const config = configFromPreset({ ...answers, type: 'corporate' });
    expect(config.frontend.routes).toEqual(DEFAULT_ROUTE_TEMPLATES);
    expect(configFromPreset({ ...answers, type: 'blog' }).frontend.routes).toEqual(
      DEFAULT_ROUTE_TEMPLATES,
    );
    // A config file from before the route templates has no `routes`.
    const older = { baseUrl: config.frontend.baseUrl, reservedSlugs: [] };
    expect(validateConfig({ ...config, frontend: older }).frontend.routes).toEqual(
      DEFAULT_ROUTE_TEMPLATES,
    );
    const routes = (patch: Record<string, string>) =>
      validateConfig({ ...config, frontend: { ...older, routes: patch } }).frontend.routes;
    expect(routes({ post: ' /{locale}/news/{slug} ' })).toEqual({
      ...DEFAULT_ROUTE_TEMPLATES,
      post: '/{locale}/news/{slug}',
      // Follows the posts while the file has no template of its own.
      postList: '/{locale}/news',
    });
    expect(() => routes({ post: '/{locale}/{slug}' })).toThrow(
      /frontend\.routes\.page: can produce the same address as the post template/,
    );
    expect(() => routes({ author: '/authors/{slug}' })).toThrow(
      /frontend\.routes\.author: must start with \/\{locale\}/,
    );
    // The catalog's templates (docs/adr/0039) need their own placeholders.
    expect(routes({ catalogItem: '/{locale}/{type}/{category}/p/{slug}' }).catalogItem).toBe(
      '/{locale}/{type}/{category}/p/{slug}',
    );
    expect(() => routes({ catalogItem: '/{locale}/{type}/{slug}' })).toThrow(
      /frontend\.routes\.catalogItem: must contain/,
    );
  });

  it('checks the post categories against the content languages', () => {
    const config = validateConfig({
      ...valid,
      posts: {
        categories: [
          { name: { en: 'News', ar: 'أخبار', 'zh-hans': '' }, slug: 'news' },
          {
            name: { 'zh-hans': '产品', en: 'Products' },
            slug: { 'zh-hans': 'chanpin', en: 'products' },
          },
        ],
      },
    });
    expect(config.posts.categories).toEqual([
      { name: { en: 'News', ar: 'أخبار' }, slug: { en: 'news', ar: 'news' } },
      {
        name: { 'zh-Hans': '产品', en: 'Products' },
        slug: { 'zh-Hans': 'chanpin', en: 'products' },
      },
    ]);
    // Older config files have no posts section.
    expect(validateConfig({ ...valid, posts: undefined }).posts).toEqual({ categories: [] });

    const fails = (categories: unknown[], path: RegExp) =>
      expect(() => validateConfig({ ...valid, posts: { categories } })).toThrow(path);
    fails([{ name: { fr: 'Nouvelles' }, slug: 'news' }], /posts.categories.0.name.fr/);
    fails([{ name: { en: '' }, slug: 'news' }], /posts.categories.0.name/);
    fails([{ name: { en: 'News' }, slug: { ar: 'news' } }], /posts.categories.0.slug.ar/);
    fails(
      [{ name: { en: 'News', ar: 'أخبار' }, slug: { en: 'news' } }],
      /posts.categories.0.slug.ar/,
    );
    fails([{ name: { en: 'News' }, slug: 'News' }], /posts.categories.0.slug/);
    fails(
      [
        { name: { en: 'News' }, slug: 'news' },
        { name: { en: 'More news' }, slug: 'news' },
      ],
      /posts.categories.1.slug.en/,
    );
  });

  it('rejects unknown keys and broken YAML', () => {
    expect(() => validateConfig({ ...valid, extra: true })).toThrow(ConfigError);
    expect(() => parseConfigYaml('site: [')).toThrow(/YAML/);
  });
});

describe('inquiries section', () => {
  const base = configFromPreset({ ...answers, type: 'corporate' });
  const parse = (inquiries: Record<string, unknown>) =>
    validateConfig({ ...base, inquiries }).inquiries;
  const fails = (inquiries: Record<string, unknown>, message: RegExp) =>
    expect(() => parse(inquiries)).toThrow(message);
  const text = { key: 'po', type: 'text', label: { en: 'PO' } };

  it('has defaults, also in a file written before it existed', () => {
    expect(validateConfig({ ...base, inquiries: undefined }).inquiries).toEqual(base.inquiries);
    expect(base.inquiries).toMatchObject({
      businessTypes: [],
      fields: [],
      rateLimit: { max: 5, windowMinutes: 10 },
      turnstileSiteKey: '',
    });
  });

  it('takes texts in content languages only, whatever the spelling of the tag', () => {
    expect(
      parse({ fields: [{ ...text, label: { EN: 'PO', 'zh-hans': '单号' } }] }).fields[0]!.label,
    ).toEqual({ en: 'PO', 'zh-Hans': '单号' });
    fails({ fields: [{ ...text, label: { fr: 'x' } }] }, /inquiries.fields.0.label.fr/);
    fails({ businessTypes: [{ key: 'a', name: { fr: 'x' } }] }, /businessTypes.0.name.fr/);
  });

  it('refuses definitions that contradict themselves', () => {
    const types = [{ key: 'a' }, { key: 'b' }];
    fails({ businessTypes: [{ key: 'a' }, { key: 'a' }] }, /businessTypes.1.key/);
    fails({ fields: [text, text] }, /fields.1.key/);
    fails({ fields: [{ ...text, key: 'Upper' }] }, /fields.0.key/);
    fails({ fields: [{ ...text, type: 'file' }] }, /fields.0.type/);
    fails({ fields: [{ ...text, type: 'select' }] }, /fields.0.options/);
    fails({ fields: [{ ...text, options: [{ key: 'x' }] }] }, /fields.0.options/);
    fails({ fields: [{ ...text, min: 5, max: 4 }] }, /fields.0.max/);
    fails({ fields: [{ ...text, max: 501 }] }, /fields.0.max/);
    fails({ fields: [{ ...text, type: 'date', min: 1 }] }, /fields.0.min/);
    fails({ businessTypes: types, fields: [{ ...text, businessTypes: ['c'] }] }, /businessTypes.0/);
    fails(
      {
        businessTypes: types,
        builtIn: { businessType: { enabled: false } },
        fields: [{ ...text, businessTypes: ['a'] }],
      },
      /fields.0.businessTypes/,
    );
    fails({ builtIn: { email: { required: false } } }, /builtIn.email.required/);
    expect(
      parse({ builtIn: { email: { enabled: false }, phone: { required: true } } }).builtIn.phone,
    ).toEqual({ enabled: true, required: true });
    fails({ rateLimit: { max: 0 } }, /rateLimit.max/);
    fails({ turnstileSiteKey: '<script>' }, /turnstileSiteKey/);
  });
});

describe('example configs', () => {
  it('stay valid and match their presets', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const type of ['corporate', 'blog'] as const) {
      const file = new URL(`../../../examples/config/${type}.yaml`, import.meta.url);
      const config = parseConfigYaml(await readFile(file, 'utf8'));
      expect(config.site.type).toBe(type);
      expect(config.modules.enabled).toEqual(
        configFromPreset({ ...answers, type }).modules.enabled,
      );
      expect(config.blocks.available).toEqual(
        configFromPreset({ ...answers, type }).blocks.available,
      );
      expect(config.posts.categories.length).toBe(1);
      expect(config.frontend.routes).toEqual(DEFAULT_ROUTE_TEMPLATES);
      // The sections of the ai module are spelled out with their defaults.
      const defaults = configFromPreset({ ...answers, type });
      expect(config.ai).toEqual(defaults.ai);
      expect(config.aiFacts).toEqual(defaults.aiFacts);
      expect(config.aiPrompts).toEqual(defaults.aiPrompts);
      // The YAML written by an export reads back to the same configuration.
      expect(parseConfigYaml(stringifyConfig(config))).toEqual(config);
    }
  });
});

describe('inquiryRouting section', () => {
  const base = configFromPreset({ ...answers, type: 'corporate' });
  const inquiries = {
    businessTypes: [{ key: 'parts' }],
    fields: [
      { key: 'area', type: 'select', label: { en: 'Area' }, options: [{ key: 'north' }] },
      { key: 'po', type: 'text', label: { en: 'PO' } },
    ],
  };
  const parse = (inquiryRouting: unknown) =>
    validateConfig({ ...base, inquiries, inquiryRouting }).inquiryRouting;
  const to = { emails: ['desk@example.com'] };

  it('tells nobody until there is an address, whatever the preset', () => {
    const empty = { rules: [], default: { emails: [] } };
    expect(base.inquiryRouting).toEqual(empty);
    expect(configFromPreset({ ...answers, type: 'blog' }).inquiryRouting).toEqual(empty);
    expect(parse(undefined)).toEqual(empty);
    expect(parse({ default: {} })).toEqual(empty);
    expect(parse({ default: to }).default).toEqual(to);
    expect(() => parse({ default: { admins: true } })).toThrow(/inquiryRouting.default/);
  });

  it('takes rules about what the configuration has', () => {
    const rules = [
      { when: 'businessType', values: ['parts'], ...to },
      { when: 'field', field: 'area', values: ['north'], ...to },
    ];
    expect(parse({ rules }).rules).toEqual([
      { when: 'businessType', values: ['parts'], ...to },
      { when: 'field', field: 'area', values: ['north'], ...to },
    ]);
  });

  it.each([
    [{ when: 'businessType', values: ['nothing'], ...to }, /rules.0.values.0/],
    [{ when: 'catalogType', values: ['nothing'], ...to }, /rules.0.values.0/],
    [{ when: 'businessType', field: 'area', values: ['parts'], ...to }, /rules.0.field/],
    [{ when: 'field', field: 'po', values: ['x'], ...to }, /rules.0.field/],
    [{ when: 'field', values: ['x'], ...to }, /rules.0.field/],
    [{ when: 'businessType', values: [], ...to }, /rules.0.values/],
    [{ when: 'businessType', values: ['parts'] }, /rules.0.emails/],
    [{ when: 'businessType', values: ['parts'], emails: ['x'] }, /rules.0.emails.0/],
  ])('refuses %j', (rule, message) => {
    expect(() => parse({ rules: [rule] })).toThrow(message);
  });
});
