// The `inquiryRouting` section of the instance configuration (chapter 2, "询盘"; docs/adr/0045).
// The rules live in tables because they point at legal entities, which do not exist on a fresh
// instance: the export leaves the entity out. The recipients are plain addresses (docs/adr/0047).
// This file only uses the tables, so instance.ts can import it without a cycle.
import { schema, type Executor, type RoutingCondition } from '@bluepax/db';
import type { InquiryRoutingConfig, InquiryRoutingRule, RoutingWhen } from '@bluepax/presets';
import { asc, desc } from 'drizzle-orm';
import { z } from 'zod';

const r = schema.inquiryRoutingRules;
const CONDITION: Record<RoutingWhen, RoutingCondition> = {
  businessType: 'business_type',
  catalogType: 'catalog_type',
  field: 'field',
};
const WHEN: Record<RoutingCondition, RoutingWhen> = {
  business_type: 'businessType',
  catalog_type: 'catalogType',
  field: 'field',
};

/** Creates the rules of a configuration (initialisation only), after its catalog types. */
export async function seedInquiryRouting(
  tx: Executor,
  config: InquiryRoutingConfig,
): Promise<void> {
  const types = await tx
    .select({ id: schema.catalogTypes.id, key: schema.catalogTypes.key })
    .from(schema.catalogTypes);
  const idOf = new Map(types.map((type) => [type.key, type.id]));
  const rows = [
    { isDefault: true, emails: config.default.emails },
    ...config.rules.map((rule, index) => ({
      condition: CONDITION[rule.when],
      fieldKey: rule.field ?? '',
      values:
        rule.when === 'catalogType' ? rule.values.flatMap((v) => idOf.get(v) ?? []) : rule.values,
      emails: rule.emails,
      sortOrder: index,
    })),
  ];
  await tx.insert(r).values(rows);
}

const isEmail = (value: string) => z.email().safeParse(value).success;

/** The current rules in the configuration format; always a valid section. */
export async function inquiryRoutingSeeds(db: Executor): Promise<InquiryRoutingConfig> {
  const rules = await db
    .select()
    .from(r)
    .orderBy(desc(r.isDefault), asc(r.sortOrder), asc(r.createdAt));
  const types = rules.some((rule) => rule.condition === 'catalog_type')
    ? await db
        .select({ id: schema.catalogTypes.id, key: schema.catalogTypes.key })
        .from(schema.catalogTypes)
    : [];
  const recipients = (rule: (typeof rules)[number]) => ({ emails: rule.emails.filter(isEmail) });
  const fallback = rules.find((rule) => rule.isDefault);
  return {
    rules: rules.flatMap((rule): InquiryRoutingRule[] => {
      if (!rule.condition) return [];
      const values =
        rule.condition === 'catalog_type'
          ? rule.values.flatMap((id) => types.find((type) => type.id === id)?.key ?? [])
          : rule.values;
      if (values.length === 0) return [];
      return [
        {
          when: WHEN[rule.condition],
          ...(rule.condition === 'field' && { field: rule.fieldKey }),
          values,
          ...recipients(rule),
        },
      ];
    }),
    default: fallback ? recipients(fallback) : { emails: [] },
  };
}
