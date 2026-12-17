// Routing rules (docs/spec/README.md chapter 8, "归属"; docs/adr/0045): which legal entity an
// inquiry belongs to and who gets the mail. The rules are tried in their order and the first one
// that matches decides, else the default rule. They are not part of the form: changing them is
// audited but announces nothing.
import {
  ROUTING_CONDITIONS,
  schema,
  type Database,
  type Executor,
  type RoutingCondition,
} from '@bluepax/db';
import { ROUTING_RECIPIENTS_MAX, ROUTING_RULES_MAX } from '@bluepax/presets';
import { and, asc, count, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { defaultAdminLocale, holdInstanceConfig, instanceSettings } from '../../instance.ts';
import { mailAddress } from '../../mail/address.ts';
import { InvalidInputError } from '../site/values.ts';
import { ADMIN_ROLE, type AdminLocale } from '../users/auth.ts';
import type { Actor } from './definitions.ts';

const r = schema.inquiryRoutingRules;
const ru = schema.inquiryRoutingUsers;

export interface RuleRecipients {
  toAdmins: boolean;
  /** Plain addresses. */
  emails: string[];
  /** Accounts. */
  userIds: string[];
}

export interface DefaultRuleInput extends RuleRecipients {
  legalEntityId: string | null;
}

export interface RuleInput extends DefaultRuleInput {
  condition: string;
  /** Key of the field; only for the condition `field`. */
  fieldKey: string;
  /** Keys of business types or options, or IDs of catalog types. */
  values: string[];
}

export interface RoutingRule extends DefaultRuleInput {
  id: string;
  condition: RoutingCondition;
  fieldKey: string;
  values: string[];
}

export interface Routing {
  rules: RoutingRule[];
  /** Nobody and nothing while none was ever saved. */
  fallback: DefaultRuleInput;
}

const isId = (id: string) => z.uuid().safeParse(id).success;

export async function readRouting(db: Executor): Promise<Routing> {
  const rows = await db.select().from(r).orderBy(asc(r.sortOrder), asc(r.createdAt));
  const users = await db.select().from(ru).orderBy(asc(ru.userId));
  const common = (row: (typeof rows)[number]): DefaultRuleInput => ({
    legalEntityId: row.legalEntityId,
    toAdmins: row.toAdmins,
    emails: row.emails,
    userIds: users.filter((user) => user.ruleId === row.id).map((user) => user.userId),
  });
  const fallback = rows.find((row) => row.isDefault);
  return {
    rules: rows.flatMap((row) =>
      row.condition
        ? [
            {
              id: row.id,
              condition: row.condition,
              fieldKey: row.fieldKey,
              values: row.values,
              ...common(row),
            },
          ]
        : [],
    ),
    fallback: fallback
      ? common(fallback)
      : { legalEntityId: null, toAdmins: false, emails: [], userIds: [] },
  };
}

/** What the rule form offers. */
export async function routingOptions(db: Executor) {
  const { users, legalEntities, catalogTypes } = schema;
  const accounts = await db
    .select({
      id: users.id,
      name: users.displayName,
      email: users.email,
      disabled: sql<boolean>`${users.disabledAt} is not null`,
    })
    .from(users)
    .orderBy(asc(users.displayName), asc(users.id));
  const entities = await db
    .select({ id: legalEntities.id, names: legalEntities.legalName })
    .from(legalEntities)
    .orderBy(asc(legalEntities.sortOrder), asc(legalEntities.createdAt));
  const types = await db
    .select({ id: catalogTypes.id, key: catalogTypes.key, names: catalogTypes.name })
    .from(catalogTypes)
    .orderBy(asc(catalogTypes.sortOrder), asc(catalogTypes.createdAt));
  return { accounts, entities, types };
}

// ---------------------------------------------------------------------------------------------
// Changes

/** Rules are changed one at a time, so their order and number stay right. */
async function lockRules(tx: Executor): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:inquiry-routing'))`);
}

const invalid = (fields: string[], reason?: string, details?: Record<string, unknown>) =>
  new InvalidInputError(fields, 'invalid routing rule', reason, details);

/** Checks the recipients and the entity; `needed`: somebody has to get the mail. */
async function checkTarget(
  tx: Executor,
  input: DefaultRuleInput,
  needed: boolean,
): Promise<DefaultRuleInput> {
  const failed: string[] = [];
  const emails: string[] = [];
  for (const value of input.emails.map((text) => text.trim()).filter(Boolean)) {
    const address = mailAddress(value);
    // The configuration file takes what Zod calls an address; the export must stay valid.
    if (!address || !z.email().safeParse(address).success) {
      throw invalid(['emails'], 'bad_address', { address: value.slice(0, 254) });
    }
    if (!emails.some((known) => known.toLowerCase() === address.toLowerCase())) {
      emails.push(address);
    }
  }
  const userIds = [...new Set(input.userIds)];
  if (emails.length > ROUTING_RECIPIENTS_MAX) failed.push('emails');
  if (userIds.length > ROUTING_RECIPIENTS_MAX || !userIds.every(isId)) failed.push('userIds');
  else if (userIds.length > 0) {
    const found = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(schema.users.id, userIds))
      .for('key share');
    if (found.length !== userIds.length) failed.push('userIds');
  }
  const { legalEntityId } = input;
  if (legalEntityId !== null) {
    const [entity] = isId(legalEntityId)
      ? await tx
          .select({ id: schema.legalEntities.id })
          .from(schema.legalEntities)
          .where(eq(schema.legalEntities.id, legalEntityId))
          .for('key share')
      : [];
    if (!entity) failed.push('legalEntityId');
  }
  if (failed.length > 0) throw invalid(failed);
  if (needed && !input.toAdmins && emails.length === 0 && userIds.length === 0) {
    throw invalid(['recipients'], 'no_recipient');
  }
  return { legalEntityId, toAdmins: input.toAdmins, emails, userIds };
}

/** Checks what a rule looks at against what exists now. */
async function checkCondition(tx: Executor, input: RuleInput) {
  const condition = ROUTING_CONDITIONS.find((known) => known === input.condition);
  if (!condition) throw invalid(['condition']);
  const values = [...new Set(input.values)];
  if (values.length === 0) throw invalid(['values']);
  let fieldKey = '';
  let known: string[];
  if (condition === 'catalog_type') {
    if (!values.every(isId)) throw invalid(['values']);
    const types = await tx
      .select({ id: schema.catalogTypes.id })
      .from(schema.catalogTypes)
      .where(inArray(schema.catalogTypes.id, values))
      .for('key share');
    known = types.map((type) => type.id);
  } else {
    const { inquiries } = await instanceSettings(tx);
    if (condition === 'field') {
      fieldKey = input.fieldKey;
      const field = inquiries.fields.find((entry) => entry.key === fieldKey);
      if (field?.type !== 'select') throw invalid(['fieldKey']);
      known = field.options.map((option) => option.key);
    } else known = inquiries.businessTypes.map((type) => type.key);
  }
  if (!values.every((value) => known.includes(value))) throw invalid(['values']);
  return { condition, fieldKey, values };
}

async function writeUsers(tx: Executor, ruleId: string, userIds: readonly string[]) {
  await tx.delete(ru).where(eq(ru.ruleId, ruleId));
  if (userIds.length > 0) {
    await tx.insert(ru).values(userIds.map((userId) => ({ ruleId, userId })));
  }
}

async function record(
  tx: Executor,
  actor: Actor,
  action: string,
  targetId: string,
  details: Record<string, unknown> = {},
) {
  await audit(tx, {
    action: `inquiries.${action}`,
    actorId: actor.id,
    targetType: 'inquiry_routing_rule',
    targetId,
    details,
    ip: actor.ip,
  });
}

/** Creates a rule (`id` null) at the end of the order, or changes one. */
export async function saveRule(
  db: Database,
  id: string | null,
  input: RuleInput,
  actor: Actor,
): Promise<string> {
  if (id !== null && !isId(id)) throw invalid(['not_found']);
  return db.transaction(async (tx) => {
    await holdInstanceConfig(tx);
    await lockRules(tx);
    const what = await checkCondition(tx, input);
    const { userIds, ...target } = await checkTarget(tx, input, true);
    let ruleId = id;
    if (ruleId === null) {
      const [existing] = await tx
        .select({ n: count(), last: sql<number>`coalesce(max(${r.sortOrder}), -1)` })
        .from(r)
        .where(eq(r.isDefault, false));
      if ((existing?.n ?? 0) >= ROUTING_RULES_MAX) throw invalid(['condition'], 'too_many_rules');
      const [row] = await tx
        .insert(r)
        .values({ ...what, ...target, sortOrder: Number(existing?.last ?? -1) + 1 })
        .returning({ id: r.id });
      ruleId = row!.id;
    } else {
      const rows = await tx
        .update(r)
        .set({ ...what, ...target, updatedAt: sql`now()` })
        .where(and(eq(r.id, ruleId), eq(r.isDefault, false)))
        .returning({ id: r.id });
      if (rows.length === 0) throw invalid(['not_found']);
    }
    await writeUsers(tx, ruleId, userIds);
    await record(tx, actor, id === null ? 'routing_create' : 'routing_update', ruleId, {
      ...what,
      ...target,
      userIds,
    });
    return ruleId;
  });
}

/** The rule for everything no other rule matches; it may name nobody. */
export async function saveDefaultRule(
  db: Database,
  input: DefaultRuleInput,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRules(tx);
    const { userIds, ...target } = await checkTarget(tx, input, false);
    const [found] = await tx.select({ id: r.id }).from(r).where(eq(r.isDefault, true));
    let id = found?.id;
    if (id) {
      await tx
        .update(r)
        .set({ ...target, updatedAt: sql`now()` })
        .where(eq(r.id, id));
    } else {
      const [row] = await tx
        .insert(r)
        .values({ isDefault: true, ...target })
        .returning({ id: r.id });
      id = row!.id;
    }
    await writeUsers(tx, id, userIds);
    await record(tx, actor, 'routing_default', id, { ...target, userIds });
  });
}

export async function deleteRule(db: Database, id: string, actor: Actor): Promise<void> {
  if (!isId(id)) throw invalid(['not_found']);
  await db.transaction(async (tx) => {
    await lockRules(tx);
    const rows = await tx
      .delete(r)
      .where(and(eq(r.id, id), eq(r.isDefault, false)))
      .returning({ id: r.id });
    if (rows.length === 0) throw invalid(['not_found']);
    await record(tx, actor, 'routing_delete', id);
  });
}

/** Moves a rule one place up or down; the order is the order they are tried in. */
export async function moveRule(
  db: Database,
  id: string,
  direction: 'up' | 'down',
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRules(tx);
    const rows = await tx
      .select({ id: r.id })
      .from(r)
      .where(eq(r.isDefault, false))
      .orderBy(asc(r.sortOrder), asc(r.createdAt));
    const ids = rows.map((row) => row.id);
    const from = ids.indexOf(id);
    if (from < 0) throw invalid(['not_found']);
    const to = from + (direction === 'up' ? -1 : 1);
    if (to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to]!, ids[from]!];
    for (const [sortOrder, ruleId] of ids.entries()) {
      await tx.update(r).set({ sortOrder }).where(eq(r.id, ruleId));
    }
    await record(tx, actor, 'routing_move', id, { direction });
  });
}

// ---------------------------------------------------------------------------------------------
// What the rules use: none of it can be removed

/** Which of these values rules of a kind name (`fieldKey` for the condition `field`). */
export async function routedValues(
  db: Executor,
  condition: RoutingCondition,
  values: readonly string[],
  fieldKey = '',
): Promise<string[]> {
  if (values.length === 0) return [];
  const rows = await db
    .select({ values: r.values })
    .from(r)
    .where(and(eq(r.condition, condition), eq(r.fieldKey, fieldKey)));
  const used = new Set(rows.flatMap((row) => row.values));
  return values.filter((value) => used.has(value));
}

/** Whether a rule looks at this custom field. */
export async function fieldRouted(db: Executor, fieldKey: string): Promise<boolean> {
  const rows = await db
    .select({ id: r.id })
    .from(r)
    .where(and(eq(r.condition, 'field'), eq(r.fieldKey, fieldKey)))
    .limit(1);
  return rows.length > 0;
}

/** Whether a rule gives inquiries to this legal entity. */
export async function entityRouted(db: Executor, legalEntityId: string): Promise<boolean> {
  const rows = await db
    .select({ id: r.id })
    .from(r)
    .where(eq(r.legalEntityId, legalEntityId))
    .limit(1);
  return rows.length > 0;
}

// ---------------------------------------------------------------------------------------------
// Routing an inquiry

export interface RoutingFacts {
  businessType: string;
  /** ID of the catalog type of the item it is about. */
  catalogTypeId: string | null;
  fields: Record<string, unknown>;
}

export interface Recipient {
  to: string;
  locale: AdminLocale;
}

export interface RoutingResult {
  entity: { id: string; name: string } | null;
  recipients: Recipient[];
}

function matches(rule: RoutingRule, facts: RoutingFacts): boolean {
  switch (rule.condition) {
    case 'business_type':
      return rule.values.includes(facts.businessType);
    case 'catalog_type':
      return facts.catalogTypeId !== null && rule.values.includes(facts.catalogTypeId);
    case 'field': {
      const value = facts.fields[rule.fieldKey];
      return typeof value === 'string' && rule.values.includes(value);
    }
  }
}

const adminLocale = (value: string): AdminLocale => (value === 'zh' ? 'zh' : 'en');

/**
 * The accounts in use among `userIds`, with every admin when `admins` is set. Disabled accounts
 * get nothing.
 */
async function accountRecipients(
  db: Executor,
  userIds: readonly string[],
  admins: boolean,
): Promise<Recipient[]> {
  if (userIds.length === 0 && !admins) return [];
  const { users, roles } = schema;
  const rows = await db
    .select({ email: users.email, locale: users.locale })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(
      and(
        isNull(users.disabledAt),
        or(
          userIds.length > 0 ? inArray(users.id, [...userIds]) : undefined,
          admins ? eq(roles.key, ADMIN_ROLE) : undefined,
        ),
      ),
    )
    .orderBy(asc(users.createdAt), desc(users.id));
  return rows.map((row) => ({ to: row.email, locale: adminLocale(row.locale) }));
}

/** Finds the rule of an inquiry: the entity it belongs to and who is mailed, each once. */
export async function routeInquiry(
  db: Executor,
  facts: RoutingFacts,
  primary: string,
): Promise<RoutingResult> {
  const { rules, fallback } = await readRouting(db);
  const rule = rules.find((entry) => matches(entry, facts));
  const target = rule ?? fallback;

  const recipients = await accountRecipients(db, target.userIds, target.toAdmins);
  if (target.emails.length > 0) {
    const locale = await defaultAdminLocale(db);
    recipients.push(...target.emails.map((to) => ({ to, locale })));
  }
  const wanted = target.toAdmins || target.emails.length > 0 || target.userIds.length > 0;
  // The accounts it names were disabled or deleted since: somebody has to hear of it. Only a
  // default rule that was left empty on purpose tells nobody.
  if (recipients.length === 0 && (rule || wanted)) {
    recipients.push(...(await accountRecipients(db, [], true)));
  }
  const seen = new Set<string>();

  let entity: RoutingResult['entity'] = null;
  if (target.legalEntityId) {
    const [row] = await db
      .select({ id: schema.legalEntities.id, names: schema.legalEntities.legalName })
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.id, target.legalEntityId));
    if (row) {
      entity = { id: row.id, name: row.names[primary] ?? Object.values(row.names)[0] ?? '' };
    }
  }
  return {
    entity,
    recipients: recipients.filter(({ to }) => {
      const address = to.toLowerCase();
      if (seen.has(address)) return false;
      seen.add(address);
      return true;
    }),
  };
}
