// The `inquiryRouting` section of the instance configuration (chapter 2, "询盘"; docs/adr/0045).
// The rules live in tables because they point at accounts and legal entities. Neither exists on a
// fresh instance, so the export writes an account as its address and leaves the entity out.
// This file only uses the tables, so instance.ts can import it without a cycle.
import { schema, type Executor, type RoutingCondition } from '@bluepax/db';
import type { InquiryRoutingConfig, InquiryRoutingRule, RoutingWhen } from '@bluepax/presets';
import { asc, desc, eq, inArray } from 'drizzle-orm';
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
  await tx.insert(r).values([
    { isDefault: true, toAdmins: config.default.admins, emails: config.default.emails },
    ...config.rules.map((rule, index) => ({
      condition: CONDITION[rule.when],
      fieldKey: rule.field ?? '',
      values:
        rule.when === 'catalogType' ? rule.values.flatMap((v) => idOf.get(v) ?? []) : rule.values,
      toAdmins: rule.admins,
      emails: rule.emails,
      sortOrder: index,
    })),
  ]);
}

const isEmail = (value: string) => z.email().safeParse(value).success;

/** The current rules in the configuration format; always a valid section. */
export async function inquiryRoutingSeeds(db: Executor): Promise<InquiryRoutingConfig> {
  const rules = await db
    .select()
    .from(r)
    .orderBy(desc(r.isDefault), asc(r.sortOrder), asc(r.createdAt));
  const u = schema.inquiryRoutingUsers;
  const accounts =
    rules.length > 0
      ? await db
          .select({ ruleId: u.ruleId, email: schema.users.email })
          .from(u)
          .innerJoin(schema.users, eq(schema.users.id, u.userId))
          .where(
            inArray(
              u.ruleId,
              rules.map((rule) => rule.id),
            ),
          )
          .orderBy(asc(schema.users.email))
      : [];
  const types = rules.some((rule) => rule.condition === 'catalog_type')
    ? await db
        .select({ id: schema.catalogTypes.id, key: schema.catalogTypes.key })
        .from(schema.catalogTypes)
    : [];
  const recipients = (rule: (typeof rules)[number]) => ({
    admins: rule.toAdmins,
    emails: [
      ...new Set([
        ...rule.emails,
        ...accounts.filter((row) => row.ruleId === rule.id).map((row) => row.email),
      ]),
    ].filter(isEmail),
  });
  const fallback = rules.find((rule) => rule.isDefault);
  return {
    rules: rules.flatMap((rule): InquiryRoutingRule[] => {
      if (!rule.condition) return [];
      const values =
        rule.condition === 'catalog_type'
          ? rule.values.flatMap((id) => types.find((type) => type.id === id)?.key ?? [])
          : rule.values;
      if (values.length === 0) return [];
      const to = recipients(rule);
      return [
        {
          when: WHEN[rule.condition],
          ...(rule.condition === 'field' && { field: rule.fieldKey }),
          values,
          // Its accounts are gone: the mail goes to the admins, as it does here.
          admins: to.admins || to.emails.length === 0,
          emails: to.emails,
        },
      ];
    }),
    default: fallback ? recipients(fallback) : { admins: false, emails: [] },
  };
}
