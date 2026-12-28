// Chapter 3, "运营：看板" (docs/adr/0055): the dashboards' section of the instance configuration.
import { describe, expect, it } from 'vitest';
import {
  BRAND_TERMS_MAX,
  configFromPreset,
  instanceConfigSchema,
  parseConfigYaml,
  stringifyConfig,
} from './index.ts';
import {
  AI_SOURCES_MAX,
  aiSourceHost,
  COMPETITOR_MAX_LENGTH,
  COMPETITORS_MAX,
  COUNTRY_CODES,
  countryCode,
  DEFAULT_INSIGHTS_RANGE,
  INSIGHTS_RANGES,
  insightsConfigSchema,
  MONTHLY_LIMIT_MAX,
} from './insights.ts';

const answers = {
  type: 'corporate' as const,
  name: 'Example Corp',
  contentLanguages: ['en'],
  primaryLanguage: 'en',
  adminLocale: 'en' as const,
  frontendBaseUrl: 'https://www.example.com',
};

describe('insights configuration', () => {
  it('knows the ISO 3166-1 alpha-2 codes, sorted and without doubles', () => {
    expect(COUNTRY_CODES).toHaveLength(249);
    expect([...COUNTRY_CODES]).toEqual([...new Set(COUNTRY_CODES)].sort());
    const names = new Intl.DisplayNames('en', { type: 'region' });
    for (const code of COUNTRY_CODES) expect(names.of(code), code).not.toBe(code);
    expect(countryCode('de')).toBe('DE');
    expect(countryCode(' sg ')).toBe('SG');
    expect(countryCode('UK')).toBeNull();
    expect(countryCode('ZZ')).toBeNull();
    expect(countryCode('')).toBeNull();
  });

  it('offers 7, 28 and 90 days and starts with 28', () => {
    expect(INSIGHTS_RANGES).toEqual([7, 28, 90]);
    expect(DEFAULT_INSIGHTS_RANGE).toBe(28);
  });

  it('defaults to all countries, accepts a code in any case, refuses anything else', () => {
    expect(insightsConfigSchema.parse(undefined)).toEqual({
      defaultCountry: '',
      aiSources: [],
      competitors: [],
      monitoring: { frequency: 'weekly', monthlyLimit: null },
    });
    expect(insightsConfigSchema.parse({ defaultCountry: 'de' }).defaultCountry).toBe('DE');
    expect(insightsConfigSchema.safeParse({ defaultCountry: 'Germany' }).success).toBe(false);
    expect(insightsConfigSchema.safeParse({ defaultCountry: 'XX' }).success).toBe(false);
    expect(insightsConfigSchema.safeParse({ defaultCountry: 'DE', extra: 1 }).success).toBe(false);
  });

  it('is part of every preset and survives export and import', () => {
    const config = configFromPreset(answers);
    expect(config.insights).toEqual({
      defaultCountry: '',
      aiSources: [],
      competitors: [],
      monitoring: { frequency: 'weekly', monthlyLimit: null },
    });
    const insights = {
      defaultCountry: 'SG',
      aiSources: ['chat.example.com'],
      competitors: ['Globex'],
      monitoring: { frequency: 'monthly' as const, monthlyLimit: 12.5 },
    };
    const changed = { ...config, insights };
    expect(parseConfigYaml(stringifyConfig(changed)).insights).toEqual(insights);
    // A file from 1.0 has no such section.
    const old: Record<string, unknown> = { ...config };
    delete old.insights;
    expect(instanceConfigSchema.parse(old).insights).toEqual({
      defaultCountry: '',
      aiSources: [],
      competitors: [],
      monitoring: { frequency: 'weekly', monthlyLimit: null },
    });
  });

  it('keeps added AI sources as bare host names, at most 50, and refuses what is none', () => {
    const parse = (aiSources: string[]) => insightsConfigSchema.safeParse({ aiSources });
    expect(
      parse([' https://WWW.Chat.Example.com/path?q=1 ', 'chat.example.com', 'ai.example.org']).data
        ?.aiSources,
    ).toEqual(['chat.example.com', 'ai.example.org']);
    expect(aiSourceHost('assistant.example')).toBe('assistant.example');
    for (const bad of [
      '',
      'localhost',
      'not a host',
      'exa_mple.com',
      '-a.com',
      'a..com',
      '*.a.com',
    ]) {
      expect(aiSourceHost(bad), bad).toBeNull();
      expect(parse([bad]).success, bad).toBe(false);
    }
    expect(aiSourceHost('https://www.chat.example.com/path?q=1#top')).toBe('chat.example.com');
    expect(aiSourceHost('chat.example.com#a/b?c')).toBe('chat.example.com');
    // A long run of separators before a line break used to take quadratic time.
    const started = performance.now();
    expect(aiSourceHost(`${'#'.repeat(200_000)}\n`)).toBeNull();
    expect(aiSourceHost(`a.example.com${'/'.repeat(200_000)}\nx`)).toBe('a.example.com');
    expect(performance.now() - started).toBeLessThan(1000);
    const many = Array.from({ length: AI_SOURCES_MAX + 1 }, (_, i) => `a${i}.example.com`);
    expect(parse(many.slice(0, AI_SOURCES_MAX)).success).toBe(true);
    expect(parse(many).success).toBe(false);
  });

  it('caps the brand terms the dashboards read at 20', () => {
    const config = configFromPreset(answers);
    const terms = (count: number) => Array.from({ length: count }, (_, n) => `Brand ${n}`);
    const withTerms = (brandTerms: string[]) =>
      instanceConfigSchema.safeParse({ ...config, site: { ...config.site, brandTerms } });
    expect(BRAND_TERMS_MAX).toBe(20);
    expect(withTerms(terms(20)).success).toBe(true);
    expect(withTerms(terms(21)).success).toBe(false);
    expect(withTerms(['x'.repeat(100)]).success).toBe(true);
    expect(withTerms(['x'.repeat(101)]).success).toBe(false);
  });
  it('keeps competitor terms tidy and the monitoring settings within bounds', () => {
    const parse = (input: unknown) => insightsConfigSchema.safeParse(input);
    expect(
      insightsConfigSchema.parse({ competitors: [' Globex  Corp ', 'globex corp', '环球'] })
        .competitors,
    ).toEqual(['Globex Corp', '环球']);
    expect(parse({ competitors: [''] }).success).toBe(false);
    expect(parse({ competitors: ['x'.repeat(COMPETITOR_MAX_LENGTH + 1)] }).success).toBe(false);
    expect(
      parse({ competitors: Array.from({ length: COMPETITORS_MAX + 1 }, (_, i) => `c${i}`) })
        .success,
    ).toBe(false);
    expect(insightsConfigSchema.parse({ monitoring: { monthlyLimit: 19.999 } }).monitoring).toEqual(
      {
        frequency: 'weekly',
        monthlyLimit: 20,
      },
    );
    expect(parse({ monitoring: { frequency: 'daily' } }).success).toBe(false);
    expect(parse({ monitoring: { monthlyLimit: 0 } }).success).toBe(false);
    expect(parse({ monitoring: { monthlyLimit: 0.001 } }).success).toBe(false);
    expect(parse({ monitoring: { monthlyLimit: MONTHLY_LIMIT_MAX + 1 } }).success).toBe(false);
  });
});
