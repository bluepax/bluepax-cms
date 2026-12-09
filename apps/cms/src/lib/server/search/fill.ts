// The plain text of rows written before `body_text` existed (docs/adr/0024): filled at startup in
// batches, so their bodies become searchable without anyone saving them again. Rows another
// instance is filling are skipped; a row saved meanwhile already has its text. Nothing else of
// the row changes (no update time, no audit entry): the text is derived from what is stored.
import { schema, type Database } from '@bluepax/db';
import type { Block } from '@bluepax/cms-blocks';
import { asc, eq, inArray, isNull } from 'drizzle-orm';
import { readBlockData } from '../modules/pages/blocks.ts';
import { pageBodyText, postBodyText } from './text.ts';

const BATCH = 200;

/** The text of stored blocks; a block that no longer fits its schema adds nothing. */
function storedPageText(blocks: readonly Block[]): string {
  return blocks
    .map((block) => {
      try {
        return pageBodyText([block]);
      } catch {
        return '';
      }
    })
    .filter(Boolean)
    .join('\n');
}

async function fillPosts(db: Database): Promise<number> {
  const t = schema.postsTranslations;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: t.id, body: t.body })
      .from(t)
      .where(isNull(t.bodyText))
      .limit(BATCH)
      .for('update', { skipLocked: true });
    for (const row of rows) {
      const body = (row.body ?? { type: 'doc' }) as { type: 'doc'; content?: unknown[] };
      await tx
        .update(t)
        .set({ bodyText: postBodyText(body) })
        .where(eq(t.id, row.id));
    }
    return rows.length;
  });
}

async function fillPages(db: Database): Promise<number> {
  const t = schema.pagesTranslations;
  const b = schema.pageBlocks;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: t.id })
      .from(t)
      .where(isNull(t.bodyText))
      .limit(BATCH)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return 0;
    const blocks = await tx
      .select({ translationId: b.translationId, id: b.id, type: b.type, data: b.data })
      .from(b)
      .where(
        inArray(
          b.translationId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(asc(b.translationId), asc(b.sortOrder));
    const byRow = new Map<string, Block[]>();
    for (const block of blocks) {
      const list = byRow.get(block.translationId) ?? [];
      list.push({
        id: block.id,
        type: block.type,
        data: readBlockData(block.type, block.data),
      } as Block);
      byRow.set(block.translationId, list);
    }
    for (const row of rows) {
      await tx
        .update(t)
        .set({ bodyText: storedPageText(byRow.get(row.id) ?? []) })
        .where(eq(t.id, row.id));
    }
    return rows.length;
  });
}

/** Fills every row without body text; returns how many it filled. */
export async function fillBodyText(db: Database): Promise<number> {
  let filled = 0;
  for (const fill of [fillPages, fillPosts]) {
    for (;;) {
      const count = await fill(db);
      filled += count;
      if (count < BATCH) break;
    }
  }
  return filled;
}
