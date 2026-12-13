// The available blocks (`blocks.available`, docs/spec/README.md chapter 3, "模块开关";
// docs/adr/0037): the block types editors may add and the APIs give out. A module's blocks join
// the list when an admin first switches the module on (see `switchModule`); after that the list
// is the admin's, edited on the modules page of the settings. A block that leaves the list stays
// in the content but is no longer given out, so a change that takes blocks in use out of the
// output asks for a confirmation first.
import type { ModuleId, ModuleRegistry } from '@bluepax/core';
import type { Database, Executor } from '@bluepax/db';
import { BLOCK_KEYS, isBlockKey, type BlockKey } from '@bluepax/presets';
import { audit } from './audit.ts';
import { enabledOptionalModules, exportInstanceConfig, updateInstanceConfig } from './instance.ts';
import { blockTypeUsage } from './modules/pages/block-usage.ts';
import type { Actor } from './modules/site/settings.ts';
import { InvalidInputError } from './modules/site/values.ts';
import { emitSiteUpdated } from './webhooks/outbox.ts';

export interface AvailableBlock {
  key: BlockKey;
  /** In `blocks.available`. */
  available: boolean;
  /** The registered module that provides it; null while no version has its code. */
  module: ModuleId | null;
  /** Its module is active, so a ticked block is really offered. */
  moduleActive: boolean;
}

const provider = (registry: ModuleRegistry, key: BlockKey): ModuleId | null =>
  registry.all().find((manifest) => manifest.blocks?.includes(key))?.id ?? null;

/** Every block type in the order of the block list, with its tick and its module. */
export async function availableBlocks(
  db: Executor,
  registry: ModuleRegistry,
): Promise<AvailableBlock[]> {
  const config = await exportInstanceConfig(db);
  const active = registry.resolveEnabled(await enabledOptionalModules(db));
  return BLOCK_KEYS.map((key) => {
    const module = provider(registry, key);
    return {
      key,
      available: config.blocks.available.includes(key),
      module,
      moduleActive: module !== null && active.has(module),
    };
  });
}

export interface AvailableBlocksInput {
  blocks: readonly string[];
  /** The count of page language versions the first answer gave, to confirm the change. */
  confirm?: number | null;
}

export interface AvailableBlocksResult {
  changed: boolean;
  added: BlockKey[];
  removed: BlockKey[];
}

/**
 * Sets the available blocks. Refuses (InvalidInputError on `blocks`) a key that is no block
 * (`unknown_block`), an empty list (`empty`), and — until `confirm` carries the count — a change
 * that unticks blocks that are given out now and that content uses (`confirm_required`,
 * `details.count` page language versions, working copies included). Blocks of a module that is
 * off are not given out anyway, so they never need the confirmation. A real change is audited
 * and announced with `site.updated`.
 */
export async function setAvailableBlocks(
  db: Database,
  registry: ModuleRegistry,
  input: AvailableBlocksInput,
  actor: Actor,
): Promise<AvailableBlocksResult> {
  if (!input.blocks.every(isBlockKey)) {
    throw new InvalidInputError(['blocks'], 'unknown block', 'unknown_block');
  }
  const wanted = new Set<string>(input.blocks);
  if (wanted.size === 0) throw new InvalidInputError(['blocks'], 'no block left', 'empty');

  return db.transaction(async (tx) => {
    const { before, after, changed } = await updateInstanceConfig(tx, (config) => {
      config.blocks.available = BLOCK_KEYS.filter((key) => wanted.has(key));
      return config;
    });
    if (changed.length === 0) return { changed: false, added: [], removed: [] };
    const added = after.blocks.available.filter((key) => !before.blocks.available.includes(key));
    const removed = before.blocks.available.filter((key) => !after.blocks.available.includes(key));

    const active = registry.resolveEnabled(await enabledOptionalModules(tx));
    const givenOut = removed.filter((key) => {
      const module = provider(registry, key);
      return module !== null && active.has(module);
    });
    const usage = await blockTypeUsage(tx, givenOut);
    if (usage > 0 && input.confirm !== usage) {
      // Throwing rolls the change back.
      throw new InvalidInputError(['blocks'], 'blocks are in use', 'confirm_required', {
        count: usage,
      });
    }

    await audit(tx, {
      action: 'site.blocks_update',
      actorId: actor.id,
      targetType: 'settings',
      targetId: 'blocks',
      details: { added, removed, pagesUsingBlocks: usage },
      ip: actor.ip,
    });
    await emitSiteUpdated(tx);
    return { changed: true, added, removed };
  });
}
