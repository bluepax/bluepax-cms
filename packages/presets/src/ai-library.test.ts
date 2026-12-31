// Chapter 14, "品牌事实库", "提示词模板" (docs/adr/0075): the two sections of the instance
// configuration that carry the brand fact library and the prompt templates, and the rules a
// template's placeholders follow.
import { describe, expect, it } from 'vitest';
import {
  AI_FACT_LIMITS,
  AI_PROMPT_KEYS,
  AI_PROMPT_LIMITS,
  AI_PROMPT_PLACEHOLDERS,
  aiFactsConfigSchema,
  aiPromptsConfigSchema,
  fillPromptTemplate,
  promptPlaceholders,
  promptTemplateIssues,
} from './ai.ts';
import {
  configFromPreset,
  instanceConfigSchema,
  parseConfigYaml,
  stringifyConfig,
} from './index.ts';

const answers = {
  type: 'corporate' as const,
  name: 'Example Corp',
  contentLanguages: ['en', 'zh-Hans'],
  primaryLanguage: 'en',
  adminLocale: 'en' as const,
  frontendBaseUrl: 'https://www.example.com',
};

/** A text that names every required placeholder of a template. */
const minimal = (key: (typeof AI_PROMPT_KEYS)[number]) =>
  AI_PROMPT_PLACEHOLDERS[key].required.map((name) => `{{${name}}}`).join(' ');

describe('aiFacts section', () => {
  it('starts empty with every source on, also in a file written before it existed', () => {
    const empty = {
      sources: { site: true, legal: true, regions: true, brands: true },
      entries: [],
      keepTerms: { auto: true, terms: [] },
    };
    const config = configFromPreset(answers);
    expect(config.aiFacts).toEqual(empty);
    const older: Record<string, unknown> = { ...config };
    delete older.aiFacts;
    delete older.aiPrompts;
    expect(instanceConfigSchema.parse(older).aiFacts).toEqual(empty);
    expect(parseConfigYaml(stringifyConfig(config)).aiFacts).toEqual(empty);
  });

  it('carries facts, switches and words through a config file', () => {
    const aiFacts = {
      sources: { site: true, legal: false, regions: true, brands: false },
      entries: [
        { group: 'brand' as const, name: 'Founded', text: 'Founded in 2009 in Example City.' },
        { group: 'standards' as const, name: '质量体系', text: '通过 ISO 9001:2015 认证。' },
      ],
      keepTerms: { auto: false, terms: ['Examplo', 'X-Line'] },
    };
    const config = { ...configFromPreset(answers), aiFacts };
    expect(parseConfigYaml(stringifyConfig(config)).aiFacts).toEqual(aiFacts);
  });

  it('trims, refuses what is too long or too much, and drops repeated words', () => {
    const parse = (value: unknown) => aiFactsConfigSchema.safeParse(value);
    const fact = (more: object = {}) => ({ group: 'other', name: 'A', text: 'B', ...more });
    expect(
      aiFactsConfigSchema.parse({ entries: [fact({ name: '  A  ', text: ' B\n' })] }).entries,
    ).toEqual([{ group: 'other', name: 'A', text: 'B' }]);
    expect(parse({ entries: [fact({ group: 'prices' })] }).success).toBe(false);
    expect(parse({ entries: [fact({ name: '' })] }).success).toBe(false);
    expect(parse({ entries: [fact({ text: ' ' })] }).success).toBe(false);
    expect(
      parse({ entries: [fact({ name: 'n'.repeat(AI_FACT_LIMITS.nameLength + 1) })] }).success,
    ).toBe(false);
    expect(
      parse({ entries: [fact({ text: 't'.repeat(AI_FACT_LIMITS.textLength + 1) })] }).success,
    ).toBe(false);
    expect(parse({ entries: [fact({ more: 1 })] }).success).toBe(false);
    const many = (n: number, text = 'B') =>
      Array.from({ length: n }, (_, i) => fact({ name: `F${i}`, text }));
    expect(parse({ entries: many(AI_FACT_LIMITS.entries) }).success).toBe(true);
    expect(parse({ entries: many(AI_FACT_LIMITS.entries + 1) }).success).toBe(false);
    // 41 facts of 500 characters are more than 20,000 characters together.
    expect(parse({ entries: many(40, 't'.repeat(500)) }).success).toBe(true);
    expect(parse({ entries: many(41, 't'.repeat(500)) }).success).toBe(false);

    expect(
      aiFactsConfigSchema.parse({
        keepTerms: { terms: ['Examplo', ' examplo ', 'ＥＸＡＭＰＬＯ', 'X-Line'] },
      }).keepTerms,
    ).toEqual({ auto: true, terms: ['Examplo', 'X-Line'] });
    expect(
      parse({ keepTerms: { terms: ['w'.repeat(AI_FACT_LIMITS.keepTermLength + 1)] } }).success,
    ).toBe(false);
    expect(
      parse({
        keepTerms: {
          terms: Array.from({ length: AI_FACT_LIMITS.keepTerms + 1 }, (_, i) => `w${i}`),
        },
      }).success,
    ).toBe(false);
  });
});

describe('prompt placeholders', () => {
  it('finds the names between double braces, with or without spaces', () => {
    expect(promptPlaceholders('a {{topic}} b {{ language }} c {single} {{}}')).toEqual([
      'topic',
      'language',
      '',
    ]);
  });

  it('accepts a template that names what it must and nothing it does not have', () => {
    for (const key of AI_PROMPT_KEYS) {
      expect(promptTemplateIssues(key, minimal(key)), key).toBeNull();
      const { optional } = AI_PROMPT_PLACEHOLDERS[key];
      expect(promptTemplateIssues(key, `${minimal(key)} {{${optional[0]}}}`), key).toBeNull();
    }
  });

  it('says which required placeholders are missing and which are unknown', () => {
    expect(promptTemplateIssues('outline', 'Write about {{topic}}.')).toEqual({
      missing: ['language'],
      unknown: [],
      empty: false,
      tooLong: false,
    });
    // `outline` is a placeholder of the draft, not of the outline; a typo is unknown too.
    expect(
      promptTemplateIssues('outline', '{{topic}} {{language}} {{outline}} {{Topic}}'),
    ).toMatchObject({
      missing: [],
      unknown: ['outline', 'Topic'],
    });
    expect(promptTemplateIssues('translation', '{{fields}}')).toMatchObject({
      missing: ['source_language', 'target_language', 'keep_terms'],
    });
    expect(promptTemplateIssues('draft', '   ')).toMatchObject({ empty: true });
    expect(
      promptTemplateIssues(
        'outline',
        `${minimal('outline')}${'x'.repeat(AI_PROMPT_LIMITS.templateLength)}`,
      ),
    ).toMatchObject({ tooLong: true, missing: [], unknown: [] });
  });

  it('fills every placeholder once and never fills what a value brings', () => {
    expect(
      fillPromptTemplate('{{topic}} / {{ language }} / {{topic}} / {{missing}}', {
        topic: 'Pumps {{language}} {{facts}}',
        language: 'English',
        facts: 'SECRET',
      }),
    ).toBe('Pumps {{language}} {{facts}} / English / Pumps {{language}} {{facts}} / ');
    // `$&` and friends mean something to String.replace; in a value they are plain text.
    expect(fillPromptTemplate('{{topic}}', { topic: 'cost $& $1 $$' })).toBe('cost $& $1 $$');
  });
});

describe('aiPrompts section', () => {
  it('starts with no language chosen, no style and no changed template', () => {
    const empty = { language: null, style: '', templates: {} };
    const config = configFromPreset(answers);
    expect(config.aiPrompts).toEqual(empty);
    expect(parseConfigYaml(stringifyConfig(config)).aiPrompts).toEqual(empty);
  });

  it('carries the language, the style and changed templates through a config file', () => {
    const aiPrompts = {
      language: 'zh' as const,
      style: '称读者为“您”。\n不用感叹号。',
      templates: { outline: `用{{language}}为“{{topic}}”写大纲。\n\n{{facts}}` },
    };
    const config = { ...configFromPreset(answers), aiPrompts };
    expect(parseConfigYaml(stringifyConfig(config)).aiPrompts).toEqual(aiPrompts);
  });

  it('holds a template of a config file to the same rules as the page', () => {
    const parse = (value: unknown) => aiPromptsConfigSchema.safeParse(value);
    expect(parse({ templates: { draft: minimal('draft') } }).success).toBe(true);
    expect(parse({ templates: { draft: '{{topic}}' } }).success).toBe(false);
    expect(parse({ templates: { outline: `${minimal('outline')} {{nope}}` } }).success).toBe(false);
    expect(parse({ templates: { outline: '' } }).success).toBe(false);
    expect(parse({ templates: { summary: 'x' } }).success).toBe(false);
    expect(parse({ language: 'fr' }).success).toBe(false);
    expect(parse({ style: 's'.repeat(AI_PROMPT_LIMITS.styleLength + 1) }).success).toBe(false);
  });
});
