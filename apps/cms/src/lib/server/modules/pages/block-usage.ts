// How many page language versions use blocks that need an optional module (chapter 3, "模块
// 开关"; docs/adr/0035): asked before the module is switched off, since those blocks stay in the
// content but are no longer given out.
import type { ModuleId, ModuleRegistry } from '@bluepax/core';
import { BLOCK_FEATURES } from '@bluepax/cms-blocks';
import { schema, type Executor } from '@bluepax/db';
import { countDistinct, or, sql, type SQL } from 'drizzle-orm';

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
