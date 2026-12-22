// The form definition as admins edit it (docs/spec/README.md chapter 11; docs/adr/0044): business
// types, custom fields, the built-in fields, the limit and Turnstile. All but the Turnstile
// secret is the `inquiries` section of the instance configuration; every change is audited and
// announced as `site.updated`, since `GET /site` gives the form out.
//
// Keys cannot change once saved, nor can a field's type: inquiries hold values under them. What
// is in use can be switched off but not removed, so old inquiries keep their labels.
import { createHash } from 'node:crypto';
import { schema, type Database, type Executor } from '@bluepax/db';
import {
  hasOptions,
  INQUIRY_FIELDS_MAX,
  type BusinessType,
  type InquiriesConfig,
  type InquiryCustomField,
} from '@bluepax/presets';
import { count, eq, inArray, or, sql } from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { instanceSettings, updateInstanceConfig } from '../../instance.ts';
import { encrypt } from '../../security/crypto.ts';
import { emitSiteUpdated } from '../../webhooks/outbox.ts';
import { contentLanguages } from '../site/settings.ts';
import { configInputError, InvalidInputError } from '../site/values.ts';
import { fieldRouted, routedValues } from './routing.ts';
import { storedTurnstile, TURNSTILE_KEY, type StoredTurnstile } from './turnstile.ts';

export interface Actor {
  id: string;
  ip: string | null;
}

/**
 * Changes the section in the caller's transaction. Invalid values come back as form fields
 * below the section, e.g. `fields.2.options.0.key`.
 */
async function change(
  tx: Executor,
  edit: (current: InquiriesConfig) => unknown,
): Promise<{ before: InquiriesConfig; after: InquiriesConfig; changed: boolean }> {
  try {
    const result = await updateInstanceConfig(tx, (config) => ({
      ...config,
      inquiries: edit(config.inquiries),
    }));
    return {
      before: result.before.inquiries,
      after: result.after.inquiries,
      changed: result.changed.includes('inquiries'),
    };
  } catch (error) {
    configInputError(error, 'inquiries');
  }
}

async function record(
  tx: Executor,
  actor: Actor,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  await audit(tx, {
    action: `inquiries.${action}`,
    actorId: actor.id,
    targetType: 'settings',
    targetId: 'inquiries',
    details,
    ip: actor.ip,
  });
  await emitSiteUpdated(tx);
}

// ---------------------------------------------------------------------------------------------
// Business types

/** Which of these business types something uses: inquiries, the catalog, or inquiry forms on pages. */
async function businessTypesInUse(tx: Executor, keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const list = [...keys];
  const used = new Set<string | null>();
  const collect = (rows: { key: string | null }[]) => rows.forEach((row) => used.add(row.key));
  const { inquiries, catalogTypes, catalogItems, pageBlocks, drafts } = schema;
  collect(
    await tx
      .selectDistinct({ key: inquiries.businessType })
      .from(inquiries)
      .where(inArray(inquiries.businessType, list)),
  );
  collect(
    await tx
      .selectDistinct({ key: catalogTypes.defaultBusinessType })
      .from(catalogTypes)
      .where(inArray(catalogTypes.defaultBusinessType, list)),
  );
  collect(
    await tx
      .selectDistinct({ key: catalogItems.defaultBusinessType })
      .from(catalogItems)
      .where(inArray(catalogItems.defaultBusinessType, list)),
  );
  const named = sql<string>`${pageBlocks.data} ->> 'businessType'`;
  collect(
    await tx
      .selectDistinct({ key: named })
      .from(pageBlocks)
      .where(sql`${pageBlocks.type} = 'contact-cta' and ${inArray(named, list)}`),
  );
  const itemType = sql<string>`${drafts.content} ->> 'defaultBusinessType'`;
  collect(
    await tx
      .selectDistinct({ key: itemType })
      .from(drafts)
      .where(sql`${drafts.entityType} = 'catalog_item' and ${inArray(itemType, list)}`),
  );
  for (const key of list) {
    if (used.has(key)) continue;
    const [copy] = await tx
      .select({ n: count() })
      .from(drafts)
      .where(
        sql`${drafts.entityType} = 'page' and ${drafts.content} @? ${`$.blocks[*] ? (@.type == "contact-cta" && @.data.businessType == ${JSON.stringify(key)})`}::jsonpath`,
      );
    if ((copy?.n ?? 0) > 0) used.add(key);
  }
  return list.filter((key) => used.has(key));
}

export type BusinessTypeInput = Pick<BusinessType, 'key' | 'name' | 'enabled'>;

/** Stands for the list of business types as a page showed it. */
export function businessTypesStamp(types: readonly BusinessType[]): string {
  return createHash('sha256').update(JSON.stringify(types)).digest('hex').slice(0, 16);
}

/**
 * Replaces the list of business types; its order is the order of the form. `seen` is the stamp of
 * the list the admin worked on: when somebody saved another one since, nothing is written
 * (`changed_since`), or the type they added would be gone (docs/adr/0046).
 */
export async function saveBusinessTypes(
  db: Database,
  input: readonly BusinessTypeInput[],
  actor: Actor,
  seen?: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { primary } = await contentLanguages(tx);
    const missing = input.flatMap((type, index) =>
      (type.name[primary] ?? '').trim() === '' ? [`businessTypes.${index}.name.${primary}`] : [],
    );
    if (missing.length > 0) throw new InvalidInputError(missing);
    const kept = new Set(input.map((type) => type.key));
    let removed: string[] = [];
    const { before, after, changed } = await change(tx, (section) => {
      if (seen !== undefined && seen !== businessTypesStamp(section.businessTypes)) {
        throw new InvalidInputError(['businessTypes'], 'changed by someone else', 'changed_since');
      }
      removed = section.businessTypes.map((type) => type.key).filter((key) => !kept.has(key));
      const inFields = removed.filter((key) =>
        section.fields.some((field) => field.businessTypes.includes(key)),
      );
      if (inFields.length > 0) {
        throw new InvalidInputError(['businessTypes'], 'business types in use', 'type_in_field', {
          keys: inFields,
        });
      }
      return { ...section, businessTypes: input };
    });
    if (!changed) return;
    // After the configuration's lock, so nothing starts to use one in between unseen.
    const routed = await routedValues(tx, 'business_type', removed);
    if (routed.length > 0) {
      throw new InvalidInputError(['businessTypes'], 'business types in rules', 'in_rule', {
        keys: routed,
      });
    }
    const inUse = await businessTypesInUse(tx, removed);
    if (inUse.length > 0) {
      throw new InvalidInputError(['businessTypes'], 'business types in use', 'type_in_use', {
        keys: inUse,
      });
    }
    await record(tx, actor, 'business_types_update', {
      before: before.businessTypes.map((type) => type.key),
      after: after.businessTypes.map((type) => type.key),
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Custom fields

export type FieldInput = InquiryCustomField;

/** The texts a field needs in the primary language. */
function requireLabels(input: FieldInput, primary: string): void {
  const missing = (input.label[primary] ?? '').trim() === '' ? [`label.${primary}`] : [];
  if (hasOptions(input.type)) {
    input.options.forEach((option, index) => {
      if ((option.label[primary] ?? '').trim() === '') {
        missing.push(`options.${index}.label.${primary}`);
      }
    });
  }
  if (missing.length > 0) throw new InvalidInputError(missing);
}

/** Errors of the field at `index` as fields of its own form. */
function fieldErrors(error: unknown, index: number): never {
  if (!(error instanceof InvalidInputError) || error.reason) throw error;
  const prefix = `fields.${index}.`;
  throw new InvalidInputError(
    error.fields.map((field) => (field.startsWith(prefix) ? field.slice(prefix.length) : field)),
    error.message,
  );
}

const clean = (input: FieldInput): FieldInput => ({
  ...input,
  options: hasOptions(input.type) ? input.options : [],
});

/** Adds a custom field at the end of the form; its key must be new (`key_taken`). */
export async function createField(db: Database, input: FieldInput, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    requireLabels(input, (await contentLanguages(tx)).primary);
    let index = 0;
    try {
      await change(tx, (section) => {
        index = section.fields.length;
        if (section.fields.some((field) => field.key === input.key)) {
          throw new InvalidInputError(['key'], 'key taken', 'key_taken');
        }
        if (index >= INQUIRY_FIELDS_MAX) {
          throw new InvalidInputError(['key'], 'too many fields', 'too_many');
        }
        return { ...section, fields: [...section.fields, clean(input)] };
      });
    } catch (error) {
      fieldErrors(error, index);
    }
    await record(tx, actor, 'field_create', { key: input.key, type: input.type });
  });
}

/** How many inquiries have a value of a field, or one of these options in it. */
async function valuesInUse(
  tx: Executor,
  key: string,
  options?: readonly string[],
): Promise<string[]> {
  const { fields } = schema.inquiries;
  if (!options) {
    const [row] = await tx
      .select({ id: schema.inquiries.id })
      .from(schema.inquiries)
      .where(sql`${fields} ? ${key}`)
      .limit(1);
    return row ? [key] : [];
  }
  const used: string[] = [];
  for (const option of options) {
    const [row] = await tx
      .select({ id: schema.inquiries.id })
      .from(schema.inquiries)
      .where(
        or(
          sql`${fields} @> ${JSON.stringify({ [key]: option })}::jsonb`,
          sql`${fields} @> ${JSON.stringify({ [key]: [option] })}::jsonb`,
        ),
      )
      .limit(1);
    if (row) used.push(option);
  }
  return used;
}

/**
 * Changes a custom field. Key and type stay what they were; an option that inquiries have
 * chosen can be switched off but not removed (`option_in_use`).
 */
export async function updateField(
  db: Database,
  key: string,
  input: FieldInput,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { primary } = await contentLanguages(tx);
    let index = -1;
    let result: Awaited<ReturnType<typeof change>>;
    try {
      result = await change(tx, (section) => {
        index = section.fields.findIndex((field) => field.key === key);
        const stored = section.fields[index];
        if (!stored) throw new InvalidInputError(['not_found']);
        const value = clean({ ...input, key: stored.key, type: stored.type });
        requireLabels(value, primary);
        return { ...section, fields: section.fields.with(index, value) };
      });
    } catch (error) {
      fieldErrors(error, index);
    }
    if (!result.changed) return;
    const kept = new Set(result.after.fields[index]!.options.map((option) => option.key));
    const removed = result.before.fields[index]!.options.map((option) => option.key).filter(
      (option) => !kept.has(option),
    );
    const inUse = await valuesInUse(tx, key, removed);
    if (inUse.length > 0) {
      throw new InvalidInputError(['options'], 'options in use', 'option_in_use', { keys: inUse });
    }
    const routed = await routedValues(tx, 'field', removed, key);
    if (routed.length > 0) {
      throw new InvalidInputError(['options'], 'options in rules', 'in_rule', { keys: routed });
    }
    await record(tx, actor, 'field_update', {
      key,
      enabled: result.after.fields[index]!.enabled,
      required: result.after.fields[index]!.required,
    });
  });
}

/** Deletes a custom field no inquiry has a value of; the others are switched off instead. */
export async function deleteField(db: Database, key: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const { changed } = await change(tx, (section) => ({
      ...section,
      fields: section.fields.filter((field) => field.key !== key),
    }));
    if (!changed) throw new InvalidInputError(['not_found']);
    if ((await valuesInUse(tx, key)).length > 0) {
      throw new InvalidInputError(['key'], 'field in use', 'field_in_use');
    }
    if (await fieldRouted(tx, key)) {
      throw new InvalidInputError(['key'], 'field in rules', 'in_rule', { keys: [key] });
    }
    await record(tx, actor, 'field_delete', { key });
  });
}

/** Moves a custom field one place up or down in the form. */
export async function moveField(
  db: Database,
  key: string,
  direction: 'up' | 'down',
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { changed } = await change(tx, (section) => {
      const fields = [...section.fields];
      const from = fields.findIndex((field) => field.key === key);
      if (from < 0) throw new InvalidInputError(['not_found']);
      const to = from + (direction === 'up' ? -1 : 1);
      const [moved, other] = [fields[from], fields[to]];
      if (moved && other) [fields[from], fields[to]] = [other, moved];
      return { ...section, fields };
    });
    if (changed) await record(tx, actor, 'field_move', { key, direction });
  });
}

// ---------------------------------------------------------------------------------------------
// Built-in fields, limit, Turnstile

export type FormSettingsInput = Pick<InquiriesConfig, 'builtIn' | 'rateLimit'>;

export async function saveFormSettings(
  db: Database,
  input: FormSettingsInput,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = (await instanceSettings(tx)).inquiries;
    if (
      !input.builtIn.businessType.enabled &&
      current.fields.some((field) => field.enabled && field.businessTypes.length > 0)
    ) {
      throw new InvalidInputError(
        ['builtIn.businessType.enabled'],
        'fields depend on the business type',
        'fields_by_type',
      );
    }
    const { after, changed } = await change(tx, (section) => ({ ...section, ...input }));
    if (!changed) return;
    await record(tx, actor, 'form_update', {
      builtIn: after.builtIn,
      rateLimit: after.rateLimit,
    });
  });
}

export interface TurnstileView {
  siteKey: string;
  hasSecret: boolean;
}

export async function readTurnstile(db: Executor): Promise<TurnstileView> {
  const { inquiries } = await instanceSettings(db);
  return {
    siteKey: inquiries.turnstileSiteKey,
    hasSecret: (await storedTurnstile(db)) !== null,
  };
}

export interface TurnstileInput {
  /** Empty switches Turnstile off and forgets the secret. */
  siteKey: string;
  /** Empty keeps the stored one. */
  secret: string;
}

/** Turnstile needs both keys; without a secret yet, one has to come with the site key. */
export async function saveTurnstile(
  db: Database,
  input: TurnstileInput,
  encryptionKey: Buffer,
  actor: Actor,
): Promise<void> {
  if (input.secret.length > 200 || /\s/.test(input.secret)) {
    throw new InvalidInputError(['turnstileSecret']);
  }
  await db.transaction(async (tx) => {
    const { before, after } = await change(tx, (section) => ({
      ...section,
      turnstileSiteKey: input.siteKey,
    }));
    const stored = await storedTurnstile(tx);
    let secret: 'kept' | 'set' | 'cleared' = 'kept';
    if (after.turnstileSiteKey === '') {
      if (stored) {
        await tx.delete(schema.settings).where(eq(schema.settings.key, TURNSTILE_KEY));
        secret = 'cleared';
      }
    } else if (input.secret) {
      const value: StoredTurnstile = { secret: encrypt(input.secret, encryptionKey) };
      await tx
        .insert(schema.settings)
        .values({ key: TURNSTILE_KEY, value })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value, updatedAt: sql`now()` },
        });
      secret = 'set';
    } else if (!stored) throw new InvalidInputError(['turnstileSecret']);
    if (secret === 'kept' && before.turnstileSiteKey === after.turnstileSiteKey) return;
    await record(tx, actor, 'turnstile_update', {
      siteKey: after.turnstileSiteKey,
      secret,
    });
  });
}
