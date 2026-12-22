// How many page language versions use blocks that need an optional module (chapter 4, "模块
// 开关"; docs/adr/0035): asked before the module is switched off, since those blocks stay in the
// content but are no longer given out.
import type { ModuleId, ModuleRegistry } from '@bluepax/core';
import { BLOCK_FEATURES } from '@bluepax/cms-blocks';
import { schema, type Executor } from '@bluepax/db';
import { countDistinct, or, sql, type SQL } from 'drizzle-orm';
import { SHARED } from '../../content/working-copies.ts';

/**
 * Stored language versions of pages (any status) with a block the module provides, or with a
 * block feature of the module switched on (Hero's selector bar, the contact form). Working
 * copies are not counted: they are checked again when they are saved or published.
 */
export async function blockUsage(
  db: Executor,
  registry: ModuleRegistry,
  module: ModuleId,
): Promise<number> {
  const conditions: SQL[] = [];
  const blocks = registry.get(module)?.blocks ?? [];
  if (blocks.length > 0) {
    conditions.push(
      sql`${schema.pageBlocks.type} in (${sql.join(
        blocks.map((key) => sql`${key}`),
        sql`, `,
      )})`,
    );
  }
  for (const [type, features] of Object.entries(BLOCK_FEATURES)) {
    for (const [field, feature] of Object.entries(features ?? {})) {
      if (feature.module !== module) continue;
      const off = JSON.stringify(feature.off);
      conditions.push(
        sql`(${schema.pageBlocks.type} = ${type} and coalesce(${schema.pageBlocks.data} -> ${field}, 'null'::jsonb) <> ${off}::jsonb)`,
      );
    }
  }
  if (conditions.length === 0) return 0;
  const [row] = await db
    .select({ count: countDistinct(schema.pageBlocks.translationId) })
    .from(schema.pageBlocks)
    .where(or(...conditions));
  return row?.count ?? 0;
}

/**
 * Language versions of pages that hold a block of one of the given types, in the stored content
 * or in a working copy: asked before those types leave the available blocks (chapter 4, "模块
 * 开关"; docs/adr/0037). A language with the block in both counts once.
 */
export async function blockTypeUsage(db: Executor, types: readonly string[]): Promise<number> {
  if (types.length === 0) return 0;
  const list = sql.join(
    types.map((type) => sql`${type}`),
    sql`, `,
  );
  const b = schema.pageBlocks;
  const t = schema.pagesTranslations;
  const d = schema.drafts;
  const result = await db.execute<{ count: number }>(sql`
    select count(*)::int as count from (
      select ${t.entityId} as page, ${t.locale} as locale
        from ${b} join ${t} on ${t.id} = ${b.translationId}
       where ${b.type} in (${list})
      union
      select ${d.entityId}, ${d.locale}
        from ${d}
       where ${d.entityType} = 'page' and ${d.locale} <> ${SHARED}
         and jsonb_typeof(${d.content} -> 'blocks') = 'array'
         and exists (
           select 1 from jsonb_array_elements(${d.content} -> 'blocks') as block
            where block ->> 'type' in (${list})
         )
    ) as used
  `);
  return result.rows[0]?.count ?? 0;
}
