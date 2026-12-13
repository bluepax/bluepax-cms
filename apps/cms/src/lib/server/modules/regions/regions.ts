// Regions and their offices (docs/spec/README.md chapter 4, "区域与分部"; docs/adr/0036). Site
// data of the regions module: entered by admins, live once saved, not part of the config file
// or a seed. The relation types offices choose from are the `regions` section of the instance
// configuration. Every change is audited and announced as `regions.updated`.
import {
  OFFICE_LINK_TYPES,
  schema,
  type Database,
  type Executor,
  type Localized,
} from '@bluepax/db';
import { canonicalLocale, type RelationType } from '@bluepax/presets';
import { asc, count, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { exportInstanceConfig, updateInstanceConfig } from '../../instance.ts';
import { emitRegionsUpdated } from '../../webhooks/outbox.ts';
import { MediaError } from '../media/errors.ts';
import {
  clearMediaUsages,
  prepareMediaUse,
  setMediaUsages,
  type MediaContext,
  type UsageRef,
} from '../media/library.ts';
import { contentLanguages, type Actor } from '../site/settings.ts';
import {
  configInputError,
  InvalidInputError,
  localized,
  mergeLocalized,
  optionalEmail,
  parseInput,
  phone,
  requireLanguage,
  sortOrder,
} from '../site/values.ts';
import { networkBlockUses } from './references.ts';

/** Most regions and offices of an instance; `GET /regions` returns them all at once. */
export const MAX_REGIONS = 100;
export const MAX_OFFICES = 1000;
/** Business tags of an office per language. */
export const MAX_OFFICE_TAGS = 20;
export const OFFICE_TAG_MAX_LENGTH = 50;

const regionSchema = z.strictObject({ name: localized(200), sortOrder });

/** Tags per content language: trimmed, without empty ones and repeats. */
const tags = z
  .record(z.string(), z.array(z.string().trim().max(OFFICE_TAG_MAX_LENGTH)))
  .transform((value, ctx) => {
    const result: Localized<string[]> = {};
    for (const [key, list] of Object.entries(value)) {
      const code = canonicalLocale(key);
      if (!code) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'not a BCP 47 language tag' });
        continue;
      }
      const unique = [...new Set(list.filter((tag) => tag !== ''))];
      if (unique.length > MAX_OFFICE_TAGS) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'too many tags' });
        continue;
      }
      if (unique.length > 0) result[code] = unique;
    }
    return result;
  });

const officeSchema = z
  .strictObject({
    regionId: z.uuid(),
    name: localized(200),
    company: localized(300),
    country: z.union([
      z.literal(''),
      z
        .string()
        .regex(/^[A-Za-z]{2}$/)
        .transform((v) => v.toUpperCase()),
    ]),
    city: localized(100),
    relationType: z.string().trim().max(40),
    tags,
    coverage: localized(1000),
    address: localized(500),
    phone,
    email: optionalEmail,
    logo: z.uuid().nullable(),
    linkType: z.enum(OFFICE_LINK_TYPES),
    linkUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(2000)]),
    sortOrder,
  })
  .transform((office, ctx) => {
    if (office.linkType === 'external' && office.linkUrl === '') {
      ctx.addIssue({ code: 'custom', path: ['linkUrl'], message: 'an external link needs a URL' });
    }
    // Only an external link has an address of its own.
    return office.linkType === 'external' ? office : { ...office, linkUrl: '' };
  });

export type RegionInput = z.input<typeof regionSchema>;
export type OfficeInput = z.input<typeof officeSchema>;
type OfficeValue = z.output<typeof officeSchema>;

export type RegionRow = typeof schema.regions.$inferSelect;
export type OfficeRow = typeof schema.regionalOffices.$inferSelect;

const OFFICE_TARGET = 'office';

function notFound(): never {
  throw new InvalidInputError(['not_found'], 'not found');
}

/** Ids come from URLs and forms; anything that is not a UUID cannot exist. */
function checkId(...ids: string[]): void {
  if (!ids.every((id) => z.uuid().safeParse(id).success)) notFound();
}

const regionOrder = [asc(schema.regions.sortOrder), asc(schema.regions.createdAt)] as const;
const officeOrder = [
  asc(schema.regionalOffices.sortOrder),
  asc(schema.regionalOffices.createdAt),
] as const;

/** Every region with its offices, in their order. */
export async function listRegions(db: Executor): Promise<(RegionRow & { offices: OfficeRow[] })[]> {
  const regions = await db
    .select()
    .from(schema.regions)
    .orderBy(...regionOrder);
  const offices = await db
    .select()
    .from(schema.regionalOffices)
    .orderBy(...officeOrder);
  return regions.map((region) => ({
    ...region,
    offices: offices.filter((office) => office.regionId === region.id),
  }));
}

export async function getRegion(db: Executor, id: string): Promise<RegionRow | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const [row] = await db.select().from(schema.regions).where(eq(schema.regions.id, id));
  return row ?? null;
}

export async function getOffice(db: Executor, id: string): Promise<OfficeRow | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const [row] = await db
    .select()
    .from(schema.regionalOffices)
    .where(eq(schema.regionalOffices.id, id));
  return row ?? null;
}

/** Serialises creations so the limits hold. */
async function lockRegions(tx: Executor): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:regions'))`);
}

export async function createRegion(
  db: Database,
  input: RegionInput,
  actor: Actor,
): Promise<string> {
  const value = parseInput(regionSchema, input);
  return db.transaction(async (tx) => {
    requireLanguage('name', value.name, (await contentLanguages(tx)).primary);
    await lockRegions(tx);
    const [total] = await tx.select({ n: count() }).from(schema.regions);
    if ((total?.n ?? 0) >= MAX_REGIONS) {
      throw new InvalidInputError(['form'], 'too many regions', 'too_many', { max: MAX_REGIONS });
    }
    const [row] = await tx
      .insert(schema.regions)
      .values(value)
      .returning({ id: schema.regions.id });
    await audit(tx, {
      action: 'regions.region_create',
      actorId: actor.id,
      targetType: 'region',
      targetId: row!.id,
      details: { name: value.name },
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
    return row!.id;
  });
}

export async function updateRegion(
  db: Database,
  id: string,
  input: RegionInput,
  actor: Actor,
): Promise<void> {
  checkId(id);
  const value = parseInput(regionSchema, input);
  await db.transaction(async (tx) => {
    const { codes, primary } = await contentLanguages(tx);
    requireLanguage('name', value.name, primary);
    const [before] = await tx
      .select()
      .from(schema.regions)
      .where(eq(schema.regions.id, id))
      .for('update');
    if (!before) notFound();
    await tx
      .update(schema.regions)
      .set({
        sortOrder: value.sortOrder,
        name: mergeLocalized(before.name, value.name, codes),
        updatedAt: sql`now()`,
      })
      .where(eq(schema.regions.id, id));
    await audit(tx, {
      action: 'regions.region_update',
      actorId: actor.id,
      targetType: 'region',
      targetId: id,
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
  });
}

/**
 * Deletes a region. Refused while it has offices (move or delete them first) and while a
 * service network block names it.
 */
export async function deleteRegion(db: Database, id: string, actor: Actor): Promise<void> {
  checkId(id);
  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(schema.regions)
      .where(eq(schema.regions.id, id))
      .for('update');
    if (!before) notFound();
    const [offices] = await tx
      .select({ n: count() })
      .from(schema.regionalOffices)
      .where(eq(schema.regionalOffices.regionId, id));
    if ((offices?.n ?? 0) > 0) {
      throw new InvalidInputError(['form'], 'the region has offices', 'has_offices', {
        offices: offices!.n,
      });
    }
    const pages = await networkBlockUses(tx, { regionId: id });
    if (pages.length > 0) {
      throw new InvalidInputError(['form'], 'a block names the region', 'in_blocks', { pages });
    }
    await tx.delete(schema.regions).where(eq(schema.regions.id, id));
    await audit(tx, {
      action: 'regions.region_delete',
      actorId: actor.id,
      targetType: 'region',
      targetId: id,
      details: { name: before.name },
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
  });
}

function logoRefs(value: Pick<OfficeValue, 'logo'>): UsageRef[] {
  return value.logo ? [{ mediaId: value.logo, field: 'logo', kind: 'image' }] : [];
}

/** Checks the logo before the transaction: it must exist and be an image. */
async function prepareLogo(media: MediaContext, value: OfficeValue): Promise<UsageRef[]> {
  const refs = logoRefs(value);
  try {
    await prepareMediaUse(media, refs);
  } catch (error) {
    if (!(error instanceof MediaError)) throw error;
    throw new InvalidInputError(['logo'], `invalid logo: ${error.code}`, error.code);
  }
  return refs;
}

async function writeLogoUsage(tx: Executor, officeId: string, refs: UsageRef[]): Promise<void> {
  try {
    await setMediaUsages(
      tx,
      { module: 'regions', targetType: OFFICE_TARGET, targetId: officeId },
      refs,
    );
  } catch (error) {
    // Deleted between the check and the save.
    if (error instanceof MediaError) throw new InvalidInputError(['logo']);
    throw error;
  }
}

/** What an office's fields must agree with: its region and its relation type exist. */
async function checkOffice(tx: Executor, value: OfficeValue, primary: string): Promise<void> {
  requireLanguage('name', value.name, primary);
  const [region] = await tx
    .select({ id: schema.regions.id })
    .from(schema.regions)
    .where(eq(schema.regions.id, value.regionId))
    .for('key share');
  if (!region) throw new InvalidInputError(['regionId']);
  if (value.relationType !== '') {
    const types = await readRelationTypes(tx);
    if (!types.some((type) => type.key === value.relationType)) {
      throw new InvalidInputError(['relationType']);
    }
  }
}

export async function createOffice(
  media: MediaContext,
  input: OfficeInput,
  actor: Actor,
): Promise<string> {
  const value = parseInput(officeSchema, input);
  const refs = await prepareLogo(media, value);
  return media.db.transaction(async (tx) => {
    await checkOffice(tx, value, (await contentLanguages(tx)).primary);
    await lockRegions(tx);
    const [total] = await tx.select({ n: count() }).from(schema.regionalOffices);
    if ((total?.n ?? 0) >= MAX_OFFICES) {
      throw new InvalidInputError(['form'], 'too many offices', 'too_many', { max: MAX_OFFICES });
    }
    const [row] = await tx
      .insert(schema.regionalOffices)
      .values(value)
      .returning({ id: schema.regionalOffices.id });
    await writeLogoUsage(tx, row!.id, refs);
    await audit(tx, {
      action: 'regions.office_create',
      actorId: actor.id,
      targetType: 'regional_office',
      targetId: row!.id,
      details: { name: value.name, regionId: value.regionId },
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
    return row!.id;
  });
}

export async function updateOffice(
  media: MediaContext,
  id: string,
  input: OfficeInput,
  actor: Actor,
): Promise<void> {
  checkId(id);
  const value = parseInput(officeSchema, input);
  const refs = await prepareLogo(media, value);
  await media.db.transaction(async (tx) => {
    const { codes, primary } = await contentLanguages(tx);
    await checkOffice(tx, value, primary);
    const [before] = await tx
      .select()
      .from(schema.regionalOffices)
      .where(eq(schema.regionalOffices.id, id))
      .for('update');
    if (!before) notFound();
    await tx
      .update(schema.regionalOffices)
      .set({
        ...value,
        name: mergeLocalized(before.name, value.name, codes),
        company: mergeLocalized(before.company, value.company, codes),
        city: mergeLocalized(before.city, value.city, codes),
        tags: mergeLocalized<string[]>(before.tags, value.tags, codes),
        coverage: mergeLocalized(before.coverage, value.coverage, codes),
        address: mergeLocalized(before.address, value.address, codes),
        updatedAt: sql`now()`,
      })
      .where(eq(schema.regionalOffices.id, id));
    await writeLogoUsage(tx, id, refs);
    await audit(tx, {
      action: 'regions.office_update',
      actorId: actor.id,
      targetType: 'regional_office',
      targetId: id,
      details: { regionId: value.regionId },
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
  });
}

export async function deleteOffice(db: Database, id: string, actor: Actor): Promise<void> {
  checkId(id);
  await db.transaction(async (tx) => {
    const removed = await tx
      .delete(schema.regionalOffices)
      .where(eq(schema.regionalOffices.id, id))
      .returning({
        name: schema.regionalOffices.name,
        regionId: schema.regionalOffices.regionId,
      });
    if (removed.length === 0) notFound();
    await clearMediaUsages(tx, { module: 'regions', targetType: OFFICE_TARGET, targetId: id });
    await audit(tx, {
      action: 'regions.office_delete',
      actorId: actor.id,
      targetType: 'regional_office',
      targetId: id,
      details: { name: removed[0]!.name, regionId: removed[0]!.regionId },
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
  });
}

// ---------------------------------------------------------------------------------------------
// Relation types (the `regions` section of the instance configuration)

export async function readRelationTypes(db: Executor): Promise<RelationType[]> {
  return (await exportInstanceConfig(db)).regions.relationTypes;
}

export interface RelationTypeInput {
  key: string;
  label: Localized;
}

/**
 * Replaces the relation types. Each needs a name in the primary language; a type that offices
 * still use cannot go (its key cannot change either, which is the same thing). Invalid input
 * throws an InvalidInputError naming fields such as `relationTypes.1.key`.
 */
export async function saveRelationTypes(
  db: Database,
  input: readonly RelationTypeInput[],
  actor: Actor,
): Promise<RelationType[]> {
  return db.transaction(async (tx) => {
    const { primary } = await contentLanguages(tx);
    const missing = input.flatMap((type, index) =>
      (type.label[primary] ?? '').trim() === '' ? [`relationTypes.${index}.label.${primary}`] : [],
    );
    if (missing.length > 0) throw new InvalidInputError(missing);
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (config) => ({
        ...config,
        regions: { ...config.regions, relationTypes: input },
      }));
    } catch (error) {
      configInputError(error, 'regions');
    }
    const { before, after } = result;
    if (!result.changed.includes('regions')) return after.regions.relationTypes;
    const kept = new Set(after.regions.relationTypes.map((type) => type.key));
    const removed = before.regions.relationTypes
      .map((type) => type.key)
      .filter((key) => !kept.has(key));
    if (removed.length > 0) {
      const used = await tx
        .selectDistinct({ key: schema.regionalOffices.relationType })
        .from(schema.regionalOffices);
      const inUse = removed.filter((key) => used.some((row) => row.key === key));
      if (inUse.length > 0) {
        throw new InvalidInputError(['relationTypes'], 'relation types in use', 'in_use', {
          keys: inUse,
        });
      }
    }
    await audit(tx, {
      action: 'regions.relation_types_update',
      actorId: actor.id,
      targetType: 'settings',
      targetId: 'regions',
      details: {
        before: before.regions.relationTypes.map((type) => type.key),
        after: after.regions.relationTypes.map((type) => type.key),
      },
      ip: actor.ip,
    });
    await emitRegionsUpdated(tx);
    return after.regions.relationTypes;
  });
}
