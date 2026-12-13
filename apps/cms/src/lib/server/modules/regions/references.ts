// Where regions and legal entities are named by the service network block of pages (block 10),
// live or in a page's working copy. A named record cannot be deleted, and a block may only name
// records that exist (docs/adr/0036), like posts in the post blocks (docs/adr/0010).
import type { Block } from '@bluepax/cms-blocks';
import { schema, type Executor } from '@bluepax/db';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';

const BLOCK = 'service-network';

type Ref = { regionId: string } | { legalEntityId: string };

const fieldOf = (ref: Ref) => ('regionId' in ref ? 'regionIds' : 'legalEntityIds');
const idOf = (ref: Ref) => ('regionId' in ref ? ref.regionId : ref.legalEntityId);

/**
 * Page languages whose service network block names a region or a legal entity, in the live
 * version or in the working copy, as `locale: title`.
 */
export async function networkBlockUses(db: Executor, ref: Ref): Promise<string[]> {
  const b = schema.pageBlocks;
  const field = fieldOf(ref);
  const list = JSON.stringify([idOf(ref)]);
  const rows = await db
    .selectDistinct({
      locale: schema.pagesTranslations.locale,
      title: schema.pagesTranslations.title,
    })
    .from(b)
    .innerJoin(schema.pagesTranslations, eq(schema.pagesTranslations.id, b.translationId))
    .where(and(eq(b.type, BLOCK), sql`${b.data} -> ${field} @> ${list}::jsonb`));
  const d = schema.drafts;
  const copies = await db
    .select({ locale: d.locale, title: sql<string>`coalesce(${d.content} ->> 'title', '')` })
    .from(d)
    .where(
      and(
        eq(d.entityType, 'page'),
        sql`jsonb_typeof(${d.content} -> 'blocks') = 'array'`,
        sql`exists (select 1 from jsonb_array_elements(${d.content} -> 'blocks') as b where b ->> 'type' = ${BLOCK} and b -> 'data' -> ${field} @> ${list}::jsonb)`,
      ),
    );
  return [...new Set([...rows, ...copies].map((r) => `${r.locale}: ${r.title}`))];
}

/**
 * Form fields of service network blocks that name a region or legal entity that does not
 * exist, e.g. `blocks.2.data.regionIds.0`. Existing records are locked against deletion until
 * the transaction ends.
 */
export async function unknownNetworkReferences(
  db: Executor,
  blocks: readonly Block[],
): Promise<string[]> {
  const refs = blocks.flatMap((block, index) => {
    if (block.type !== BLOCK) return [];
    const at = `blocks.${index}.data`;
    return [
      ...block.data.regionIds.map((id, i) => ({
        kind: 'region' as const,
        id,
        field: `${at}.regionIds.${i}`,
      })),
      ...block.data.legalEntityIds.map((id, i) => ({
        kind: 'entity' as const,
        id,
        field: `${at}.legalEntityIds.${i}`,
      })),
    ];
  });
  if (refs.length === 0) return [];
  const idsOf = (kind: 'region' | 'entity') => [
    ...new Set(refs.filter((r) => r.kind === kind).map((r) => r.id)),
  ];
  const found = new Set<string>();
  const regionIds = idsOf('region');
  if (regionIds.length > 0) {
    const rows = await db
      .select({ id: schema.regions.id })
      .from(schema.regions)
      .where(inArray(schema.regions.id, regionIds))
      .for('key share');
    for (const row of rows) found.add(`region ${row.id}`);
  }
  const entityIds = idsOf('entity');
  if (entityIds.length > 0) {
    const rows = await db
      .select({ id: schema.legalEntities.id })
      .from(schema.legalEntities)
      .where(inArray(schema.legalEntities.id, entityIds))
      .for('key share');
    for (const row of rows) found.add(`entity ${row.id}`);
  }
  return refs.filter((r) => !found.has(`${r.kind} ${r.id}`)).map((r) => r.field);
}

export interface NetworkOptions {
  entities: { id: string; names: Record<string, string> }[];
  regions: { id: string; names: Record<string, string> }[];
}

/** The legal entities and regions a service network block can pick, in their order. */
export async function networkOptions(db: Executor): Promise<NetworkOptions> {
  const [entities, regions] = await Promise.all([
    db
      .select({ id: schema.legalEntities.id, names: schema.legalEntities.legalName })
      .from(schema.legalEntities)
      .orderBy(asc(schema.legalEntities.sortOrder), asc(schema.legalEntities.createdAt)),
    db
      .select({ id: schema.regions.id, names: schema.regions.name })
      .from(schema.regions)
      .orderBy(asc(schema.regions.sortOrder), asc(schema.regions.createdAt)),
  ]);
  return { entities, regions };
}
