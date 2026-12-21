// Switching optional modules on and off from the admin (docs/spec/README.md chapter 3, "模块
// 开关"; docs/adr/0035). A switch only changes `instance_modules`: no table is dropped and no
// setting removed, so a module that comes back finds its data. What "off" means is decided
// where the registry is read — the menu, the permission checks, the API routers, the block
// offer, `GET /site` and the job handlers all ask for the active modules.
import {
  isCoreModule,
  OPTIONAL_MODULES,
  type ModuleId,
  type ModuleRegistry,
  type OptionalModuleId,
} from '@bluepax/core';
import { schema, type Database, type Executor } from '@bluepax/db';
import { sql } from 'drizzle-orm';
import { audit } from './audit.ts';
import { enabledOptionalModules, grantEditorPermissions, offerModuleBlocks } from './instance.ts';
import { blockUsage } from './modules/pages/block-usage.ts';
import { claimCatalog } from './modules/seo/auto.ts';
import { emitSiteUpdated } from './webhooks/outbox.ts';

export type ModuleSwitchCode =
  /** Not an optional module. */
  | 'unknown_module'
  /** In the module table, but this version has no code for it yet. */
  | 'module_unavailable'
  /** Modules it depends on are off (`details.modules`). */
  | 'module_dependencies'
  /** Active modules depend on it (`details.modules`). */
  | 'module_dependents'
  /** Content uses its blocks (`details.count`): send that count to confirm. */
  | 'confirm_required';

export class ModuleSwitchError extends Error {
  override name = 'ModuleSwitchError';
  readonly code: ModuleSwitchCode;
  readonly details: { modules?: ModuleId[]; count?: number };

  constructor(code: ModuleSwitchCode, details: { modules?: ModuleId[]; count?: number } = {}) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export interface ModuleSwitch {
  id: OptionalModuleId;
  /** This version has the module's code; the others are listed but cannot be switched. */
  available: boolean;
  /** The stored switch. A module without code keeps the state its preset gave it. */
  enabled: boolean;
  /** Switched on, available, and everything it depends on is active. */
  active: boolean;
  /** Optional modules it needs. */
  dependsOn: OptionalModuleId[];
  /** Active modules that need it; it cannot be switched off while there are any. */
  requiredBy: ModuleId[];
}

function isOptionalModule(id: string): id is OptionalModuleId {
  return (OPTIONAL_MODULES as readonly string[]).includes(id);
}

function describe(
  registry: ModuleRegistry,
  switchedOn: readonly OptionalModuleId[],
): ModuleSwitch[] {
  const active = registry.resolveEnabled(switchedOn);
  return OPTIONAL_MODULES.map((id) => {
    const manifest = registry.get(id);
    return {
      id,
      available: manifest !== undefined,
      enabled: switchedOn.includes(id),
      active: active.has(id),
      dependsOn: (manifest?.dependsOn ?? []).filter(isOptionalModule),
      requiredBy: registry.dependents(id).filter((dependent) => active.has(dependent)),
    };
  });
}

/** Every optional module of the module table with its switch, in the table's order. */
export async function moduleSwitches(db: Executor, registry: ModuleRegistry) {
  return describe(registry, await enabledOptionalModules(db));
}

export interface SwitchInput {
  id: string;
  enabled: boolean;
  /** The number of language versions the admin was shown, to switch off a module in use. */
  confirm?: number | null;
}

export interface SwitchResult {
  changed: boolean;
  /** Content permissions the editor role got with this switch (first time on only). */
  granted: string[];
  /** Blocks that joined the available blocks with this switch (first time on only). */
  blocksAdded: string[];
}

/**
 * Switches one optional module. Refuses a module without code, switching on while a module it
 * needs is off, and switching off while an active module needs it. Switching off a module whose
 * blocks are in use asks for a confirmation of the count first; the blocks stay in the content.
 * Writes the audit entry and announces `site.updated` (its `modules` and module fields change).
 */
export async function switchModule(
  db: Database,
  registry: ModuleRegistry,
  input: SwitchInput,
  actor: { id: string; ip: string | null },
): Promise<SwitchResult> {
  const { id, enabled } = input;
  if (!isOptionalModule(id)) throw new ModuleSwitchError('unknown_module');
  const manifest = registry.get(id);
  if (!manifest) throw new ModuleSwitchError('module_unavailable');

  return db.transaction(async (tx) => {
    // The lock of the configuration: an export or a settings change never sees half a switch.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:instance-config'))`);
    const switchedOn = await enabledOptionalModules(tx);
    if (switchedOn.includes(id) === enabled) {
      return { changed: false, granted: [], blocksAdded: [] };
    }
    const active = registry.resolveEnabled(switchedOn);

    let usage = 0;
    if (enabled) {
      const missing = (manifest.dependsOn ?? []).filter(
        (dependency) => !isCoreModule(dependency) && !active.has(dependency),
      );
      if (missing.length > 0) {
        throw new ModuleSwitchError('module_dependencies', { modules: [...missing].sort() });
      }
    } else {
      const dependents = registry.dependents(id).filter((dependent) => active.has(dependent));
      if (dependents.length > 0) {
        throw new ModuleSwitchError('module_dependents', { modules: dependents });
      }
      usage = await blockUsage(tx, registry, id);
      if (usage > 0 && input.confirm !== usage) {
        throw new ModuleSwitchError('confirm_required', { count: usage });
      }
    }

    await tx
      .insert(schema.instanceModules)
      .values({ moduleId: id, enabled })
      .onConflictDoUpdate({
        target: schema.instanceModules.moduleId,
        set: { enabled, updatedAt: sql`now()` },
      });
    // Modules that are active for the first time through this switch: the editor role gets
    // their content permissions and their blocks join the available blocks. Both happen once;
    // later switches leave the role and the list to the admin (docs/adr/0037, 0040).
    const grants = enabled ? await grantEditorPermissions(tx, registry) : [];
    const granted = grants.flatMap((grant) => grant.permissions);
    const offers = enabled ? await offerModuleBlocks(tx, registry, { add: true }) : [];
    const blocksAdded = offers.flatMap((offer) => offer.blocks);
    await audit(tx, {
      action: enabled ? 'site.module_enable' : 'site.module_disable',
      actorId: actor.id,
      targetType: 'module',
      targetId: id,
      details: enabled ? { editorPermissions: granted, blocksAdded } : { pagesUsingBlocks: usage },
      ip: actor.ip,
    });
    // The catalog's addresses are live again: redirects entered at them meanwhile go.
    if (enabled && id === 'catalog') await claimCatalog(tx, actor);
    await emitSiteUpdated(tx);
    return { changed: true, granted, blocksAdded };
  });
}

/**
 * At startup: optional modules that are on and whose code arrived with this version (a preset
 * had switched them on before they existed) get their editor grant now, like a module an admin
 * switches on for the first time. Their blocks do not join the available blocks: that list
 * stays the admin's (docs/adr/0037). Nothing happens on later starts.
 */
export async function grantArrivedModules(db: Database, registry: ModuleRegistry) {
  return db.transaction(async (tx) => {
    const grants = await grantEditorPermissions(tx, registry);
    await offerModuleBlocks(tx, registry, { add: false });
    for (const grant of grants) {
      if (grant.permissions.length === 0) continue;
      await audit(tx, {
        action: 'site.module_editor_grant',
        targetType: 'module',
        targetId: grant.module,
        details: { editorPermissions: grant.permissions },
      });
    }
    return grants;
  });
}

/**
 * At startup, before `grantArrivedModules`: a module that was on and in use before its blocks
 * could be edited gets them into the available blocks now (docs/adr/0040) — the catalog of an
 * instance from before blocks 7 and 8, which would otherwise have to find the ticks itself.
 * The migration that added the mark left it open for the catalog only, and modules whose code
 * arrives with this version (no editor grant yet) are not touched here. Audited per module
 * that added blocks, announced with `site.updated`; nothing happens on later starts, and a
 * block the admin unticks afterwards stays out.
 */
export async function offerArrivedBlocks(db: Database, registry: ModuleRegistry) {
  return db.transaction(async (tx) => {
    const offers = (await offerModuleBlocks(tx, registry, { add: true, grantedOnly: true })).filter(
      (offer) => offer.blocks.length > 0,
    );
    for (const offer of offers) {
      await audit(tx, {
        action: 'site.module_blocks_offer',
        targetType: 'module',
        targetId: offer.module,
        details: { blocksAdded: offer.blocks },
      });
    }
    if (offers.length > 0) await emitSiteUpdated(tx);
    return offers;
  });
}

/**
 * Optional modules with code that are not active now. Their permission points do not count
 * and their admin pages answer 404 (see `can` and `requirePermission`).
 */
export async function inactiveModules(
  db: Executor,
  registry: ModuleRegistry,
): Promise<Set<ModuleId>> {
  const active = registry.resolveEnabled(await enabledOptionalModules(db));
  return new Set(
    registry
      .all()
      .map((manifest) => manifest.id)
      .filter((id) => !active.has(id)),
  );
}

/**
 * Wraps the handler of a background job that belongs to an optional module: while the module
 * is off the job is taken and does nothing ("任务停用", chapter 3), so nothing piles up and
 * nothing of the module runs. Asked for each job, so a switch needs no restart.
 */
export function whileModuleActive<A extends unknown[]>(
  db: Executor,
  registry: ModuleRegistry,
  module: OptionalModuleId,
  handler: (...args: A) => Promise<void>,
): (...args: A) => Promise<void> {
  return async (...args) => {
    if ((await inactiveModules(db, registry)).has(module)) return;
    await handler(...args);
  };
}
