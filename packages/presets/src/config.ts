// Instance configuration (docs/spec/README.md chapter 3, "实例配置项"): the YAML file in a
// site's deployment repository and the admin settings are the same data. A config file can
// initialise an empty instance unattended, and an instance can export its settings back.
// Unknown keys are rejected so typos never pass silently.
import { isSlug, OPTIONAL_MODULES, type OptionalModuleId } from '@bluepax/core';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { BLOCK_KEYS } from './blocks.ts';
import { catalogConfigSchema, normalizeCatalog } from './catalog.ts';
import {
  inquiriesConfigSchema,
  inquiryRoutingConfigSchema,
  normalizeInquiries,
  normalizeInquiryRouting,
} from './inquiries.ts';
import {
  DEFAULT_ROUTE_TEMPLATES,
  ROUTE_TEMPLATE_MAX_LENGTH,
  routeFixedSegments,
  routeTemplateIssues,
  withListTemplates,
} from './routes.ts';
import { regionsConfigSchema, type RelationType } from './regions.ts';
import { aiConfigSchema, aiFactsConfigSchema, aiPromptsConfigSchema } from './ai.ts';
import { insightsConfigSchema } from './insights.ts';
import { trackingConfigSchema } from './tracking.ts';

export const CONFIG_VERSION = 1;
export const SITE_TYPES = ['corporate', 'blog'] as const;
export const ADMIN_LOCALES = ['zh', 'en'] as const;
/** Defaults of chapter 25: media cache 365 days; uploads 20 MB images, 50 MB documents, 200 MB videos. */
export const DEFAULT_CACHE_DAYS = 365;
export const DEFAULT_UPLOAD_LIMITS_MB = { image: 20, document: 50, video: 200 } as const;
/** Upper bound for the configurable upload limits; uploads are held in memory while processed. */
export const UPLOAD_LIMIT_MAX_MB = 1024;
/**
 * Defaults of chapter 25: switched on, one full backup a day at 03:00 UTC,
 * keeping the 7 latest daily backups and, besides them, the Sunday backups of the 4 weeks before
 * (at most 11).
 */
export const DEFAULT_BACKUPS = {
  enabled: true,
  time: '03:00',
  keepDaily: 7,
  keepWeekly: 4,
} as const;
/** Upper bounds for the retention counts: two months of daily and a year of weekly backups. */
export const BACKUP_KEEP_DAILY_MAX = 60;
export const BACKUP_KEEP_WEEKLY_MAX = 52;
/** Chapter 25: the 404 log is kept 90 days and the audit log 365 days. */
export const DEFAULT_LOG_RETENTION = { notFoundDays: 90, auditDays: 365 } as const;
/** Bounds of the retention days: at least a week of 404s and 90 days of audit entries. */
export const LOG_RETENTION_LIMITS = {
  notFoundDays: { min: 7, max: 3650 },
  auditDays: { min: 90, max: 3650 },
} as const;
/** Names the brand is known by (chapter 3, "站点"); the insights dashboards look for them. */
export const BRAND_TERMS_MAX = 20;
export const BRAND_TERM_MAX_LENGTH = 100;

/** JSON-LD publisher: Organization (corporate default) or Person (blog default). */
export const PUBLISHER_TYPES = ['organization', 'person'] as const;

export type SiteType = (typeof SITE_TYPES)[number];
export type AdminLocale = (typeof ADMIN_LOCALES)[number];
export type PublisherType = (typeof PUBLISHER_TYPES)[number];

/** Canonical BCP 47 form of a language tag (`zh-cn` → `zh-CN`), or null if it is not one. */
export function canonicalLocale(value: string): string | null {
  try {
    const [canonical] = Intl.getCanonicalLocales(value);
    return canonical ?? null;
  } catch {
    return null;
  }
}

/** Writing direction of a BCP 47 language, e.g. `rtl` for Arabic. */
export function textDirection(locale: string): 'ltr' | 'rtl' {
  const info = (
    new Intl.Locale(locale) as Intl.Locale & { getTextInfo?: () => { direction?: string } }
  ).getTextInfo?.();
  return info?.direction === 'rtl' ? 'rtl' : 'ltr';
}

const locale = z.string().transform((value, ctx) => {
  const canonical = canonicalLocale(value);
  if (!canonical) {
    ctx.addIssue({ code: 'custom', message: `"${value}" is not a BCP 47 language tag` });
    return z.NEVER;
  }
  return canonical;
});

export const httpUrl = z.url({ protocol: /^https?$/, message: 'must be an http(s) URL' });

/**
 * Removes trailing slashes. A loop instead of `/\/+$/`, which backtracks quadratically on long
 * runs of slashes that do not end the string (CodeQL js/polynomial-redos).
 */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
  return value.slice(0, end);
}

const baseUrl = httpUrl.transform(withoutTrailingSlashes);

/** A slug of routable content, see `isSlug`. */
export const slug = z
  .string()
  .trim()
  .refine(isSlug, 'must be lowercase a-z, 0-9 and single hyphens');

const routeTemplate = (fallback: string) =>
  z.string().trim().max(ROUTE_TEMPLATE_MAX_LENGTH).default(fallback);

const listTemplate = z.string().trim().max(ROUTE_TEMPLATE_MAX_LENGTH).optional();

/**
 * Route templates (chapter 16, "路由模板"); templates left out keep their default, so config files
 * from before the templates stay valid; those of the two list pages follow the post and category
 * templates instead (`withListTemplates`), and may be empty. Checked as a whole: no two may share
 * an address.
 */
export const routeTemplatesSchema = z
  .strictObject({
    home: routeTemplate(DEFAULT_ROUTE_TEMPLATES.home),
    page: routeTemplate(DEFAULT_ROUTE_TEMPLATES.page),
    post: routeTemplate(DEFAULT_ROUTE_TEMPLATES.post),
    postList: listTemplate,
    postCategory: routeTemplate(DEFAULT_ROUTE_TEMPLATES.postCategory),
    postCategoryList: listTemplate,
    tag: routeTemplate(DEFAULT_ROUTE_TEMPLATES.tag),
    author: routeTemplate(DEFAULT_ROUTE_TEMPLATES.author),
    catalogType: routeTemplate(DEFAULT_ROUTE_TEMPLATES.catalogType),
    catalogCategory: routeTemplate(DEFAULT_ROUTE_TEMPLATES.catalogCategory),
    catalogItem: routeTemplate(DEFAULT_ROUTE_TEMPLATES.catalogItem),
  })
  .prefault({})
  .transform(withListTemplates)
  .superRefine((routes, ctx) => {
    for (const issue of routeTemplateIssues(routes)) {
      ctx.addIssue({ code: 'custom', path: [issue.kind], message: issue.message });
    }
  });

/** The `frontend` section (chapter 3, "前台"). */
export const frontendConfigSchema = z.strictObject({
  baseUrl,
  routes: routeTemplatesSchema,
  /**
   * Paths taken by fixed sections of the frontend; page and post slugs may not use them. The
   * fixed segments of the route templates (`blog`, `authors`, ...) are reserved on top.
   */
  reservedSlugs: z
    .array(slug)
    .max(200)
    .default([])
    .transform((values) => unique(values).sort()),
});

export type FrontendConfig = z.output<typeof frontendConfigSchema>;

/**
 * Lowercase key of an instant messaging channel or social network, e.g. `whatsapp`.
 * Not a fixed list: the frontend maps the key to its link format and icon.
 */
export const serviceKey = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{1,31}$/, 'must be a lowercase key such as whatsapp');

/** Instant messaging (chapter 11): one channel, its number and a prefilled text per language. */
const instantMessaging = z.strictObject({
  channel: serviceKey,
  /** Phone number or account name, in the form the channel expects. */
  number: z.string().trim().min(1).max(64),
  /** Prefilled message per content language; languages without a text are left out. */
  text: z.record(z.string(), z.string().trim().max(500)).default({}),
});

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

const contentLanguage = z.strictObject({
  code: locale,
  /** Defaults to the language's own direction. */
  dir: z.enum(['ltr', 'rtl']).optional(),
});

/** Storage modes (chapter 10, "模式"): local only, or local with an R2 mirror. */
export const STORAGE_MODES = ['local', 'mirror'] as const;
export type StorageMode = (typeof STORAGE_MODES)[number];

/** Where the APIs point media URLs (chapter 10, "分发源"): the CMS itself, or R2's public domain. */
export const MEDIA_ORIGINS = ['local', 'r2'] as const;
export type MediaOrigin = (typeof MEDIA_ORIGINS)[number];

/** The `storage` section (chapter 3, "存储"; chapter 10). */
export const storageConfigSchema = z
  .strictObject({
    /**
     * `local`, or `mirror` (local + R2, chapter 10): R2 is added and mirroring switched on in the
     * admin, so a new instance always starts `local` whatever the file says (chapter 3, step 5); the
     * export writes the current mode (docs/adr/0029).
     */
    mode: z.enum(STORAGE_MODES),
    /**
     * `local`, or `r2` while mirroring (chapter 10, "分发源"; docs/adr/0030). Like the mode, a new
     * instance always starts `local`.
     */
    origin: z.enum(MEDIA_ORIGINS).default('local'),
    /** Media cache lifetime in days: `Cache-Control: max-age=<days × 86400>` (chapter 10). */
    cacheDays: z.int().min(1).max(3650).default(DEFAULT_CACHE_DAYS),
    /** Upload limits per kind of file in MB (chapter 25). */
    uploadLimitsMb: z
      .strictObject({
        image: z.int().min(1).max(UPLOAD_LIMIT_MAX_MB).default(DEFAULT_UPLOAD_LIMITS_MB.image),
        document: z
          .int()
          .min(1)
          .max(UPLOAD_LIMIT_MAX_MB)
          .default(DEFAULT_UPLOAD_LIMITS_MB.document),
        video: z.int().min(1).max(UPLOAD_LIMIT_MAX_MB).default(DEFAULT_UPLOAD_LIMITS_MB.video),
      })
      .prefault({}),
  })
  .superRefine((storage, ctx) => {
    if (storage.origin === 'r2' && storage.mode !== 'mirror') {
      ctx.addIssue({
        code: 'custom',
        path: ['origin'],
        message: 'r2 needs the mode mirror',
      });
    }
  });

export type StorageConfig = z.output<typeof storageConfigSchema>;

/** `HH:MM`, 24-hour clock. */
const timeOfDay = z
  .string()
  .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'must be HH:MM (24-hour clock)');

/**
 * The `backups` section (chapter 23, "备份与可观测"; chapter 25 defaults): whether the daily full
 * backup runs at all (docs/adr/0032), when, in the site's time zone, and how many backups the
 * retention rules keep. Older configuration files without it, or without `enabled`, get the
 * defaults.
 */
export const backupsConfigSchema = z
  .strictObject({
    /** Off: no daily backup and no off-site sync; backups before migrations still run. */
    enabled: z.boolean().default(DEFAULT_BACKUPS.enabled),
    time: timeOfDay.default(DEFAULT_BACKUPS.time),
    /** Latest daily backups to keep, one per day. */
    keepDaily: z.int().min(1).max(BACKUP_KEEP_DAILY_MAX).default(DEFAULT_BACKUPS.keepDaily),
    /** Sunday backups to keep besides the daily ones, one per week. */
    keepWeekly: z.int().min(0).max(BACKUP_KEEP_WEEKLY_MAX).default(DEFAULT_BACKUPS.keepWeekly),
  })
  .prefault({});

export type BackupsConfig = z.output<typeof backupsConfigSchema>;

const retentionDays = (key: keyof typeof LOG_RETENTION_LIMITS) =>
  z
    .int()
    .min(LOG_RETENTION_LIMITS[key].min)
    .max(LOG_RETENTION_LIMITS[key].max)
    .default(DEFAULT_LOG_RETENTION[key]);

/**
 * The `logs` section (chapter 3, "运营：日志保留天数"; chapter 25 defaults): how many days the
 * 404 log and the audit log are kept; the daily clean-up deletes older entries (docs/adr/0023).
 * Older configuration files without it get the defaults.
 */
export const logsConfigSchema = z
  .strictObject({
    /** Days of the 404 log (frontend reports through the Event API). */
    notFoundDays: retentionDays('notFoundDays'),
    /** Days of the audit log. */
    auditDays: retentionDays('auditDays'),
  })
  .prefault({});

export type LogsConfig = z.output<typeof logsConfigSchema>;

/** Longest name of a post category, as in the admin. */
export const CATEGORY_NAME_MAX_LENGTH = 200;

/**
 * A post category of the `posts` section: its name and slug per content language. `slug` may
 * be one slug for every named language. Descriptions and SEO fields are content, entered in
 * the admin, and not part of the configuration (docs/adr/0010).
 */
const postCategory = z.strictObject({
  name: z.record(z.string(), z.string().trim().max(CATEGORY_NAME_MAX_LENGTH)),
  slug: z.union([slug, z.record(z.string(), slug)]),
});

/**
 * The `posts` section (chapter 3, "文章：预置分类"): the post categories an instance starts with.
 * The export writes the current categories, so a fresh instance gets the same ones.
 */
export const postsConfigSchema = z
  .strictObject({ categories: z.array(postCategory).max(200).default([]) })
  .prefault({});

export interface PostCategorySeed {
  /** Name per content language, in the order of the content languages. */
  name: Record<string, string>;
  /** Slug per language; the same languages as `name`. */
  slug: Record<string, string>;
}

export const instanceConfigSchema = z
  .strictObject({
    version: z.literal(CONFIG_VERSION),
    site: z.strictObject({
      type: z.enum(SITE_TYPES),
      name: z.string().trim().min(1),
      publisher: z.strictObject({
        type: z.enum(PUBLISHER_TYPES),
        /** Empty means the site name. The logo or avatar is site data (docs/adr/0008). */
        name: z.string().trim().max(200).default(''),
        /** Profiles of the publisher elsewhere (JSON-LD `sameAs`). */
        sameAs: z.array(httpUrl).default([]),
      }),
      /** Names the brand is known by, e.g. for brand-mention checks. */
      brandTerms: z
        .array(z.string().trim().min(1).max(BRAND_TERM_MAX_LENGTH))
        .max(BRAND_TERMS_MAX)
        .default([]),
      im: instantMessaging.nullable().default(null),
    }),
    languages: z.strictObject({
      content: z.array(contentLanguage).min(1),
      primary: locale,
      /** Default admin UI language, e.g. for new accounts. */
      admin: z.enum(ADMIN_LOCALES),
    }),
    frontend: frontendConfigSchema,
    modules: z.strictObject({
      /** Optional modules that are switched on; core modules are always on. */
      enabled: z.array(z.enum(OPTIONAL_MODULES)),
    }),
    blocks: z.strictObject({ available: z.array(z.enum(BLOCK_KEYS)).min(1) }),
    storage: storageConfigSchema,
    posts: postsConfigSchema,
    backups: backupsConfigSchema,
    logs: logsConfigSchema,
    /** Chapter 3, "运营：追踪"; kept while the tracking module is off. */
    tracking: trackingConfigSchema,
    /** Chapter 3, "运营：看板"; kept while the insights module is off (docs/adr/0055). */
    insights: insightsConfigSchema,
    /** Chapter 3, "运营：AI"; kept while the ai module is off (docs/adr/0074). */
    ai: aiConfigSchema,
    /** Chapter 14, "品牌事实库": the hand-written facts and the words not to translate (docs/adr/0075). */
    aiFacts: aiFactsConfigSchema,
    /** Chapter 14, "提示词模板": the prompt language, the style note and changed templates. */
    aiPrompts: aiPromptsConfigSchema,
    /** Chapter 3, "区域"; kept while the regions module is off (docs/adr/0036). */
    regions: regionsConfigSchema,
    /** Chapter 3, "目录"; kept while the catalog module is off (docs/adr/0037). */
    catalog: catalogConfigSchema,
    /** Chapter 3, "询盘"; kept while the inquiries module is off (docs/adr/0044). */
    inquiries: inquiriesConfigSchema,
    /** Chapter 3, "询盘": the routing rules (docs/adr/0045). */
    inquiryRouting: inquiryRoutingConfigSchema,
  })
  .transform((config, ctx) => {
    const codes = config.languages.content.map((l) => l.code);
    if (new Set(codes).size !== codes.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['languages', 'content'],
        message: 'languages must be unique',
      });
    }
    if (!codes.includes(config.languages.primary)) {
      ctx.addIssue({
        code: 'custom',
        path: ['languages', 'primary'],
        message: 'the primary language must be one of the content languages',
      });
    }
    let im = config.site.im;
    if (im) {
      const given = new Map<string, string>();
      for (const [key, value] of Object.entries(im.text)) {
        const code = canonicalLocale(key);
        if (!code || !codes.includes(code)) {
          ctx.addIssue({
            code: 'custom',
            path: ['site', 'im', 'text', key],
            message: 'must be one of the content languages',
          });
        } else if (value) given.set(code, value);
      }
      // Keys follow the order of the content languages so exports are stable.
      const text: Record<string, string> = {};
      for (const code of codes) {
        const value = given.get(code);
        if (value) text[code] = value;
      }
      im = { ...im, text };
    }
    const categories = postCategories(config.posts.categories, codes, ctx);
    const relationTypes = relationTypeList(config.regions.relationTypes, codes, ctx);
    const catalog = normalizeCatalog(config.catalog, codes, ctx, canonicalLocale);
    const inquiries = normalizeInquiries(config.inquiries, codes, ctx, canonicalLocale);
    catalog.types.forEach((type, index) => {
      const wanted = type.defaultBusinessType;
      if (wanted !== null && !inquiries.businessTypes.some((entry) => entry.key === wanted)) {
        ctx.addIssue({
          code: 'custom',
          path: ['catalog', 'types', index, 'defaultBusinessType'],
          message: 'is not a business type of the inquiries section',
        });
      }
    });
    const inquiryRouting = normalizeInquiryRouting(
      config.inquiryRouting,
      inquiries,
      catalog.types.map((type) => type.key),
      ctx,
    );
    // A type key is the first segment of the catalog's addresses (docs/adr/0039).
    const taken = new Set([
      ...config.frontend.reservedSlugs,
      ...routeFixedSegments(config.frontend.routes),
    ]);
    catalog.types.forEach((type, index) => {
      if (taken.has(type.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['catalog', 'types', index, 'key'],
          message: 'is a reserved slug or a fixed segment of a route template',
        });
      }
    });
    return {
      ...config,
      site: {
        ...config.site,
        publisher: { ...config.site.publisher, sameAs: unique(config.site.publisher.sameAs) },
        brandTerms: unique(config.site.brandTerms),
        im,
      },
      languages: {
        ...config.languages,
        content: config.languages.content.map((l) => ({
          code: l.code,
          dir: l.dir ?? textDirection(l.code),
        })),
      },
      modules: { enabled: [...new Set(config.modules.enabled)].sort() as OptionalModuleId[] },
      blocks: { available: BLOCK_KEYS.filter((k) => config.blocks.available.includes(k)) },
      posts: { categories },
      regions: { relationTypes },
      catalog,
      inquiries,
      inquiryRouting,
    };
  });

/**
 * Checks the relation types against the content languages: keys are unique, names only in
 * content languages. A type may have no name in a language; the frontend then shows nothing.
 */
function relationTypeList(
  input: readonly { key: string; label: Record<string, string> }[],
  codes: readonly string[],
  ctx: z.RefinementCtx,
): RelationType[] {
  const keys = new Set<string>();
  return input.map((type, index) => {
    const path = ['regions', 'relationTypes', index];
    if (keys.has(type.key)) {
      ctx.addIssue({ code: 'custom', path: [...path, 'key'], message: 'is used twice' });
    }
    keys.add(type.key);
    const given = new Map<string, string>();
    for (const [key, value] of Object.entries(type.label)) {
      const code = canonicalLocale(key);
      if (!code || !codes.includes(code)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'label', key],
          message: 'must be one of the content languages',
        });
      } else if (value) given.set(code, value);
    }
    // Keys follow the order of the content languages so exports are stable.
    const label: Record<string, string> = {};
    for (const code of codes) {
      const value = given.get(code);
      if (value) label[code] = value;
    }
    return { key: type.key, label };
  });
}

/**
 * Checks the post categories against the content languages: every named language needs a
 * slug, slugs are unique per language, and each category has a name in at least one language.
 */
function postCategories(
  input: readonly z.output<typeof postCategory>[],
  codes: readonly string[],
  ctx: z.RefinementCtx,
): PostCategorySeed[] {
  const taken = new Map<string, Set<string>>();
  return input.map((category, index) => {
    const path = ['posts', 'categories', index];
    const names = new Map<string, string>();
    for (const [key, value] of Object.entries(category.name)) {
      const code = canonicalLocale(key);
      if (!code || !codes.includes(code)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'name', key],
          message: 'must be one of the content languages',
        });
      } else if (value) names.set(code, value);
    }
    if (names.size === 0) {
      ctx.addIssue({
        code: 'custom',
        path: [...path, 'name'],
        message: 'needs a name in at least one content language',
      });
    }
    const slugs = new Map<string, string>();
    if (typeof category.slug === 'string') {
      for (const code of names.keys()) slugs.set(code, category.slug);
    } else {
      for (const [key, value] of Object.entries(category.slug)) {
        const code = canonicalLocale(key);
        if (!code || !names.has(code)) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, 'slug', key],
            message: 'must be a language the category has a name in',
          });
        } else slugs.set(code, value);
      }
    }
    const result: PostCategorySeed = { name: {}, slug: {} };
    for (const code of codes) {
      const name = names.get(code);
      if (!name) continue;
      const value = slugs.get(code);
      if (!value) {
        ctx.addIssue({ code: 'custom', path: [...path, 'slug', code], message: 'is missing' });
        continue;
      }
      const used = taken.get(code) ?? new Set<string>();
      if (used.has(value)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'slug', code],
          message: `"${value}" is used by another category in this language`,
        });
      }
      used.add(value);
      taken.set(code, used);
      result.name[code] = name;
      result.slug[code] = value;
    }
    return result;
  });
}

export type InstanceConfigInput = z.input<typeof instanceConfigSchema>;
export type InstanceConfig = z.output<typeof instanceConfigSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`invalid instance configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.issues = issues;
  }
}

export function validateConfig(input: unknown): InstanceConfig {
  const result = instanceConfigSchema.safeParse(input);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map(
        (i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`,
      ),
    );
  }
  return result.data;
}

export function parseConfigYaml(text: string): InstanceConfig {
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    throw new ConfigError([`YAML: ${error instanceof Error ? error.message : String(error)}`]);
  }
  return validateConfig(withoutSiteTimeZone(data));
}

/**
 * Files written before 1.4 name the site's time zone, a setting that is gone (docs/adr/0084).
 * They still initialise an instance: the entry is left out. The backup time in them is UTC now.
 */
function withoutSiteTimeZone(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  const { site } = data as { site?: unknown };
  if (typeof site !== 'object' || site === null || !Object.hasOwn(site, 'timezone')) return data;
  const kept: Record<string, unknown> = { ...site };
  delete kept.timezone;
  return { ...data, site: kept };
}

/** Same format as the config file; never contains secrets. */
export function stringifyConfig(config: InstanceConfig): string {
  const header =
    '# BluePax CMS instance configuration, see docs/spec/README.md chapter 3.\n' +
    "# Keep it in the site's deployment repository; it initialises an empty instance unattended.\n";
  return header + stringify(config, { lineWidth: 0 });
}
