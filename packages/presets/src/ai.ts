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
