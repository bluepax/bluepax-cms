// The `ai` section of the instance configuration (docs/spec/README.md chapter 3, "运营";
// chapter 14, "AI 供应商"; docs/adr/0074): what the ai module is set up with and a config file
// can rebuild. The providers, their keys and models are not configuration: they are entered
// in the admin, and the keys are stored encrypted.
import { z } from 'zod';
import { MONTHLY_LIMIT_MAX } from './insights.ts';

export const aiConfigSchema = z
  .strictObject({
    /**
     * What AI writing and translation may cost a UTC month, in US dollars and whole cents.
     * null: no limit — calls are only recorded.
     */
    monthlyLimit: z
      .number()
      .positive()
      .max(MONTHLY_LIMIT_MAX)
      .transform((value) => Math.round(value * 100) / 100)
      .refine((value) => value > 0, 'must be at least 0.01')
      .nullable()
      .default(null),
  })
  .prefault({});

export type AiConfig = z.output<typeof aiConfigSchema>;

// ---------------------------------------------------------------------------------------------
// The brand fact library and the prompt templates (chapter 14, "品牌事实库", "提示词模板";
// docs/adr/0075). Both are configuration: an export carries them and a config file brings them
// to a new instance. They are stored apart from the settings requests read all the time.
// ---------------------------------------------------------------------------------------------

/** The groups a hand-written fact belongs to, in the order they are shown and injected. */
export const AI_FACT_GROUPS = ['brand', 'services', 'products', 'standards', 'other'] as const;
export type AiFactGroup = (typeof AI_FACT_GROUPS)[number];

/** What the site already knows and the library brings along without retyping. */
export const AI_FACT_SOURCES = ['site', 'legal', 'regions', 'brands'] as const;
export type AiFactSource = (typeof AI_FACT_SOURCES)[number];

export const AI_FACT_LIMITS = {
  entries: 100,
  nameLength: 80,
  textLength: 500,
  /** All hand-written texts together: what every draft pays for. */
  totalLength: 20_000,
  keepTerms: 100,
  keepTermLength: 80,
} as const;

/** Lower case, so that `Acme` and `ACME` are one term. */
const sameTerm = (value: string) => value.normalize('NFKC').toLowerCase();

export const aiFactsConfigSchema = z
  .strictObject({
    /** Which kinds of site data are brought along; all of them unless switched off. */
    sources: z
      .strictObject({
        site: z.boolean().default(true),
        legal: z.boolean().default(true),
        regions: z.boolean().default(true),
        brands: z.boolean().default(true),
      })
      .prefault({}),
    /** The hand-written facts, in order; one text each, whatever the content language. */
    entries: z
      .array(
        z.strictObject({
          group: z.enum(AI_FACT_GROUPS),
          name: z.string().trim().min(1).max(AI_FACT_LIMITS.nameLength),
          text: z.string().trim().min(1).max(AI_FACT_LIMITS.textLength),
        }),
      )
      .max(AI_FACT_LIMITS.entries)
      .default([]),
    /** Words a translation leaves as they are. */
    keepTerms: z
      .strictObject({
        /** Also the site's brand terms and the names of the catalog's brands. */
        auto: z.boolean().default(true),
        terms: z
          .array(z.string().trim().min(1).max(AI_FACT_LIMITS.keepTermLength))
          .max(AI_FACT_LIMITS.keepTerms)
          .default([]),
      })
      .prefault({}),
  })
  .prefault({})
  .transform((facts, ctx) => {
    const total = facts.entries.reduce((sum, entry) => sum + entry.text.length, 0);
    if (total > AI_FACT_LIMITS.totalLength) {
      ctx.addIssue({
        code: 'custom',
        path: ['entries'],
        message: `the texts may have ${AI_FACT_LIMITS.totalLength} characters together`,
      });
    }
    const seen = new Set<string>();
    const terms = facts.keepTerms.terms.filter((term) => {
      const key = sameTerm(term);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ...facts, keepTerms: { ...facts.keepTerms, terms } };
  });

export type AiFactsConfig = z.output<typeof aiFactsConfigSchema>;

/** The steps of writing and translation that send a prompt (docs/adr/0075). */
export const AI_PROMPT_KEYS = ['outline', 'draft', 'translation'] as const;
export type AiPromptKey = (typeof AI_PROMPT_KEYS)[number];

/** The languages the built-in prompts are written in. */
export const AI_PROMPT_LANGUAGES = ['zh', 'en'] as const;
export type AiPromptLanguage = (typeof AI_PROMPT_LANGUAGES)[number];

export const AI_PROMPT_LIMITS = { templateLength: 20_000, styleLength: 2_000 } as const;

/**
 * What a template may name as `{{placeholder}}`: `required` ones must be there (the step does
 * not work without that material), `optional` ones may.
 */
export const AI_PROMPT_PLACEHOLDERS = {
  outline: {
    required: ['topic', 'language'],
    optional: ['keywords', 'intent', 'audience', 'facts', 'style', 'site_name'],
  },
  draft: {
    required: ['topic', 'outline', 'language', 'facts', 'catalog_items'],
    optional: ['keywords', 'intent', 'audience', 'links', 'style', 'site_name'],
  },
  translation: {
    required: ['source_language', 'target_language', 'fields', 'keep_terms'],
    optional: ['content_type', 'site_name'],
  },
} as const satisfies Record<
  AiPromptKey,
  { required: readonly string[]; optional: readonly string[] }
>;

export type AiPromptPlaceholder<K extends AiPromptKey = AiPromptKey> =
  | (typeof AI_PROMPT_PLACEHOLDERS)[K]['required'][number]
  | (typeof AI_PROMPT_PLACEHOLDERS)[K]['optional'][number];

/** `{{name}}`, with or without spaces inside the braces. */
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

/** The names between `{{` and `}}` in a text, in order, as written (trimmed). */
export function promptPlaceholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!.trim());
}

export interface AiPromptIssues {
  /** Required placeholders the text does not name. */
  missing: string[];
  /** Placeholders the template does not have. */
  unknown: string[];
  empty: boolean;
  tooLong: boolean;
}

/** What is wrong with a template's text; null when it can be saved. */
export function promptTemplateIssues(key: AiPromptKey, text: string): AiPromptIssues | null {
  const { required, optional } = AI_PROMPT_PLACEHOLDERS[key];
  const known = new Set<string>([...required, ...optional]);
  const used = new Set(promptPlaceholders(text));
  const issues: AiPromptIssues = {
    missing: required.filter((name) => !used.has(name)),
    unknown: [...used].filter((name) => !known.has(name)),
    empty: text.trim() === '',
    tooLong: text.length > AI_PROMPT_LIMITS.templateLength,
  };
  return issues.empty || issues.tooLong || issues.missing.length || issues.unknown.length
    ? issues
    : null;
}

/**
 * Puts the values in place of the placeholders, in one pass: a `{{name}}` inside a value stays
 * as it is, so what an article or a fact says can never pull other material in. Placeholders
 * without a value become empty.
 */
export function fillPromptTemplate(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(PLACEHOLDER, (_, name: string) => values[name.trim()] ?? '');
}

const template = (key: AiPromptKey) =>
  z
    .string()
    .max(AI_PROMPT_LIMITS.templateLength)
    .superRefine((text, ctx) => {
      const issues = promptTemplateIssues(key, text);
      if (!issues) return;
      if (issues.empty) ctx.addIssue({ code: 'custom', message: 'must not be empty' });
      for (const name of issues.missing) {
        ctx.addIssue({ code: 'custom', message: `must name {{${name}}}` });
      }
      for (const name of issues.unknown) {
        ctx.addIssue({ code: 'custom', message: `has no placeholder {{${name}}}` });
      }
    })
    .optional();

export const aiPromptsConfigSchema = z
  .strictObject({
    /**
     * The language of the built-in prompts an instance uses for templates nobody changed;
     * null: the default language of the admin interface. Not the language of what is written.
     */
    language: z.enum(AI_PROMPT_LANGUAGES).nullable().default(null),
    /** The optional note on tone and style the outline and the draft can name as `{{style}}`. */
    style: z.string().trim().max(AI_PROMPT_LIMITS.styleLength).default(''),
    /** Only the templates an admin changed; the others follow the built-in ones. */
    templates: z
      .strictObject({
        outline: template('outline'),
        draft: template('draft'),
        translation: template('translation'),
      })
      .prefault({}),
  })
  .prefault({});

export type AiPromptsConfig = z.output<typeof aiPromptsConfigSchema>;
