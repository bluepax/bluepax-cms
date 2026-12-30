// Chapter 3, "运营：AI" (docs/adr/0074): the ai module's section of the instance configuration.
import { describe, expect, it } from 'vitest';
import { aiConfigSchema } from './ai.ts';
import {
  configFromPreset,
  instanceConfigSchema,
  parseConfigYaml,
  stringifyConfig,
} from './index.ts';
import { MONTHLY_LIMIT_MAX } from './insights.ts';

const answers = {
  type: 'corporate' as const,
  name: 'Example Corp',
  contentLanguages: ['en', 'zh-Hans'],
  primaryLanguage: 'en',
  adminLocale: 'en' as const,
  frontendBaseUrl: 'https://www.example.com',
};

describe('ai section', () => {
  it('starts without a limit, also in a file written before it existed', () => {
    const config = configFromPreset(answers);
    expect(config.ai).toEqual({ monthlyLimit: null });
    const older: Record<string, unknown> = { ...config };
    delete older.ai;
    expect(instanceConfigSchema.parse(older).ai).toEqual({ monthlyLimit: null });
    expect(parseConfigYaml(stringifyConfig(config)).ai).toEqual({ monthlyLimit: null });
  });

  it('takes a limit in dollars and whole cents, and nothing else', () => {
    const parse = (value: unknown) => aiConfigSchema.safeParse(value);
    expect(aiConfigSchema.parse({ monthlyLimit: 19.999 })).toEqual({ monthlyLimit: 20 });
    expect(aiConfigSchema.parse({ monthlyLimit: 0.01 })).toEqual({ monthlyLimit: 0.01 });
    expect(aiConfigSchema.parse({ monthlyLimit: MONTHLY_LIMIT_MAX })).toEqual({
      monthlyLimit: MONTHLY_LIMIT_MAX,
    });
    expect(parse({ monthlyLimit: 0 }).success).toBe(false);
    expect(parse({ monthlyLimit: 0.001 }).success).toBe(false);
    expect(parse({ monthlyLimit: -1 }).success).toBe(false);
    expect(parse({ monthlyLimit: MONTHLY_LIMIT_MAX + 1 }).success).toBe(false);
    expect(parse({ monthlyLimit: '20' }).success).toBe(false);
    // Providers and keys are not configuration: a file cannot carry them.
    expect(parse({ providers: [] }).success).toBe(false);
    expect(parse({ apiKey: 'sk-12345678' }).success).toBe(false);
    const config = configFromPreset(answers);
    expect(parseConfigYaml(stringifyConfig({ ...config, ai: { monthlyLimit: 12.5 } })).ai).toEqual({
      monthlyLimit: 12.5,
    });
  });
});
