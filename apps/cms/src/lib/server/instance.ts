// Instance initialisation and configuration, see docs/spec/README.md chapter 3.
// An instance is initialised once, either by the setup wizard or unattended from a config
// file; the configuration can be exported back in the same format at any time.
import {
  OPTIONAL_MODULES,
  type ModuleId,
  type ModuleRegistry,
  type OptionalModuleId,
} from '@bluepax/core';
import { schema, type Database, type Executor } from '@bluepax/db';
import {
  BLOCK_KEYS,
  CONFIG_VERSION,
  validateConfig,
  type BlockKey,
  type InstanceConfig,
  type SiteType,
} from '@bluepax/presets';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { catalogSeeds, seedCatalog } from './modules/catalog/seeds.ts';
import { aiFactsSeeds, aiPromptsSeeds, seedAiLibrary } from './modules/ai/library-seeds.ts';
import { inquiryRoutingSeeds, seedInquiryRouting } from './modules/inquiries/routing-seeds.ts';
import { postCategorySeeds, seedPostCategories } from './modules/posts/seeds.ts';
import { createUser, seedDefaultRoles, type NewUser } from './modules/users/accounts.ts';
import { ADMIN_ROLE, EDITOR_ROLE } from './modules/users/auth.ts';

/**
 * Settings rows that hold the configuration sections (one row per section). The `posts`
 * section is not a row: it is read from the post categories and seeds them (docs/adr/0010).
 * Neither is the `catalog` section: it is read from the catalog's types, categories, spec and
 * brand dictionaries and seeds them (docs/adr/0037). Nor is `inquiryRouting`, the routing rules
 * of inquiries (docs/adr/0045).
 */
const SECTIONS = [
  'site',
  'languages',
  'frontend',
  'blocks',
  'storage',
  'backups',
  'logs',
  'tracking',
  'insights',
  'ai',
  'regions',
  'inquiries',
] as const;
const INSTANCE_KEY = 'instance';

export interface InstanceRecord {
  version: number;
  initializedAt: string;
  /** The preset the instance started from; the site type itself can change later. */
  preset: SiteType;
  source: 'wizard' | 'config-file';
}

export class AlreadyInitializedError extends Error {
  override name = 'AlreadyInitializedError';
}

export interface InstanceState {
  initialized: boolean;
  hasAdmin: boolean;
}

export async function instanceState(db: Database): Promise<InstanceState> {
  const [record] = await db
    .select({ key: schema.settings.key })
    .from(schema.settings)
    .where(eq(schema.settings.key, INSTANCE_KEY));
  const [admin] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
    .where(and(eq(schema.roles.key, ADMIN_ROLE), isNull(schema.users.disabledAt)))
    .limit(1);
  return { initialized: record !== undefined, hasAdmin: admin !== undefined };
}

/** Optional modules switched on in instance_modules. */
export async function enabledOptionalModules(db: Executor): Promise<OptionalModuleId[]> {
  const rows = await db
    .select({ id: schema.instanceModules.moduleId })
    .from(schema.instanceModules)
    .where(eq(schema.instanceModules.enabled, true));
  const known = new Set<string>(OPTIONAL_MODULES);
  return rows
    .map((r) => r.id)
    .filter((id): id is OptionalModuleId => known.has(id))
    .sort();
}

export interface InitializeOptions {
  registry: ModuleRegistry;
  source: InstanceRecord['source'];
  /** First admin, created in the same transaction (setup wizard). */
  admin?: Omit<NewUser, 'roleId'>;
  now?: Date;
}

/**
 * Writes the configuration, the module switches and the preset seeds (default roles),
 * and optionally the first admin, all in one transaction. Fails if already initialised.
 */
export async function initializeInstance(
  db: Database,
  config: InstanceConfig,
  options: InitializeOptions,
): Promise<{ adminId: string | null }> {
  const record: InstanceRecord = {
    version: CONFIG_VERSION,
    initializedAt: (options.now ?? new Date()).toISOString(),
    preset: config.site.type,
    source: options.source,
  };
  return db.transaction(async (tx) => {
    // The instance row is the lock: a second initialisation inserts nothing and stops here.
    const claimed = await tx
      .insert(schema.settings)
      .values({ key: INSTANCE_KEY, value: record })
      .onConflictDoNothing()
      .returning({ key: schema.settings.key });
    if (claimed.length === 0)
      throw new AlreadyInitializedError('the instance is already initialised');

    // A new instance stores and serves its media locally; R2 is added and mirrored in the admin
    // later (chapter 3, step 5), so an exported `mirror` mode or `r2` origin does not carry over
    // (docs/adr/0029, 0030).
    const initial = {
      ...config,
      storage: { ...config.storage, mode: 'local' as const, origin: 'local' as const },
    };
    await tx.insert(schema.settings).values(SECTIONS.map((key) => ({ key, value: initial[key] })));
    const enabled = new Set<string>(config.modules.enabled);
    await tx
      .insert(schema.instanceModules)
      .values(OPTIONAL_MODULES.map((moduleId) => ({ moduleId, enabled: enabled.has(moduleId) })));

    const active = options.registry.resolveEnabled(config.modules.enabled);
    await seedDefaultRoles(tx, options.registry.editorPermissions(active));
    // The optional modules among them have their grant now; switching them later adds nothing.
    await grantEditorPermissions(tx, options.registry);
    // Their blocks are what the configuration lists: nothing is added to it later.
    await offerModuleBlocks(tx, options.registry, { add: false });
    // The post categories of the configuration; the blog preset brings a default one.
    await seedPostCategories(tx, config.posts.categories);
    // The catalog types, categories, specs and brands of the configuration (both presets: none).
    await seedCatalog(tx, config.catalog);
    // The routing rules of inquiries (both presets: a default one that names nobody yet).
    await seedInquiryRouting(tx, config.inquiryRouting);
    // The brand facts and the changed prompt templates of the configuration (presets: none).
    await seedAiLibrary(tx, config.aiFacts, config.aiPrompts);

    return { adminId: options.admin ? await createFirstAdmin(tx, options.admin) : null };
  });
}

export interface EditorGrant {
  module: OptionalModuleId;
  permissions: string[];
}

/**
 * Gives the built-in editor role the content permissions of every optional module that is
 * active and never had its grant (chapter 4, "模块开关"; docs/adr/0035): once per module, the
 * first time it is on with its code in place — at initialisation, when an admin switches it on,
 * or at the first start of a version that brings the module's code to an instance whose preset
 * had it on. Later switches change no role, so what an admin took away stays away. Returns
 * the grants made now, also those of modules without content permissions for editors.
 */
export async function grantEditorPermissions(
  db: Executor,
  registry: ModuleRegistry,
): Promise<EditorGrant[]> {
  const rows = await db
    .select({
      id: schema.instanceModules.moduleId,
      granted: schema.instanceModules.editorGrantedAt,
    })
    .from(schema.instanceModules)
    .where(eq(schema.instanceModules.enabled, true))
    .for('update');
  const known = new Set<string>(OPTIONAL_MODULES);
  const on = rows.map((r) => r.id).filter((id): id is OptionalModuleId => known.has(id));
  const active = registry.resolveEnabled(on);
  const due = rows
    .filter((r) => r.granted === null)
    .map((r) => r.id as OptionalModuleId)
    .filter((id) => active.has(id))
    .sort();
  if (due.length === 0) return [];
  const [editor] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(eq(schema.roles.key, EDITOR_ROLE));
  const grants: EditorGrant[] = [];
  for (const module of due) {
    const permissions = registry.editorPermissions([module]);
    if (editor && permissions.length > 0) {
      await db
        .insert(schema.rolePermissions)
        .values(permissions.map((permission) => ({ roleId: editor.id, permission })))
        .onConflictDoNothing();
    }
    grants.push({ module, permissions });
  }
  await db
    .update(schema.instanceModules)
    .set({ editorGrantedAt: sql`now()` })
    .where(inArray(schema.instanceModules.moduleId, due));
  return grants;
}

export interface BlockOfferOfModule {
  module: OptionalModuleId;
  /** Blocks that joined the available blocks now. */
  blocks: BlockKey[];
}

/**
 * Settles the blocks of every optional module that is active and never had that done (chapter
 * 3, "模块开关"; docs/adr/0037, 0040): once per module, the first time it is on with its code in
 * place. With `add` the module's blocks join the available blocks — when an admin switches it
 * on, and at the first start of the version that made blocks 7 and 8 editable, for an instance
 * that had the catalog on already (`grantedOnly`: modules that had their editor grant before).
 * Without `add` the modules only get their mark, and the list stays as it is: at
 * initialisation the configuration says which blocks are available, and a module whose code
 * arrives with a new version leaves the list to the admin. Later the list is the admin's
 * either way: a block they untick stays out. Returns the modules marked now, with the blocks
 * that were new to the list.
 */
export async function offerModuleBlocks(
  db: Executor,
  registry: ModuleRegistry,
  options: { add: boolean; grantedOnly?: boolean },
): Promise<BlockOfferOfModule[]> {
  const rows = await db
    .select({
      id: schema.instanceModules.moduleId,
      offered: schema.instanceModules.blocksOfferedAt,
      granted: schema.instanceModules.editorGrantedAt,
    })
    .from(schema.instanceModules)
    .where(eq(schema.instanceModules.enabled, true))
    .for('update');
  const known = new Set<string>(OPTIONAL_MODULES);
  const on = rows.map((r) => r.id).filter((id): id is OptionalModuleId => known.has(id));
  const active = registry.resolveEnabled(on);
  const due = rows
    .filter((r) => r.offered === null && (!options.grantedOnly || r.granted !== null))
    .map((r) => r.id as OptionalModuleId)
    .filter((id) => active.has(id))
    .sort();
  if (due.length === 0) return [];
  const offers: BlockOfferOfModule[] = [];
  for (const module of due) {
    const provided = registry.get(module)?.blocks ?? [];
    let blocks: BlockKey[] = [];
    if (options.add && provided.length > 0) {
      const { before, after } = await updateInstanceConfig(db, (config) => {
        config.blocks.available = BLOCK_KEYS.filter(
          (key) => config.blocks.available.includes(key) || provided.includes(key),
        );
        return config;
      });
      blocks = after.blocks.available.filter((key) => !before.blocks.available.includes(key));
    }
    offers.push({ module, blocks });
  }
  await db
    .update(schema.instanceModules)
    .set({ blocksOfferedAt: sql`now()` })
    .where(inArray(schema.instanceModules.moduleId, due));
  return offers;
}

async function createFirstAdmin(db: Executor, admin: Omit<NewUser, 'roleId'>): Promise<string> {
  const [role] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(eq(schema.roles.key, ADMIN_ROLE));
  if (!role) throw new Error('the admin role is missing');
  return createUser(db, { ...admin, roleId: role.id });
}

/** For an instance initialised from a config file: the wizard only creates the first admin. */
export async function createInitialAdmin(
  db: Database,
  admin: Omit<NewUser, 'roleId'>,
): Promise<string> {
  return db.transaction(async (tx) => {
    // Serialise concurrent wizard submissions; only the first may create the admin.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:first-admin'))`);
    const existing = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
      .where(eq(schema.roles.key, ADMIN_ROLE))
      .limit(1);
    if (existing.length > 0) throw new AlreadyInitializedError('an administrator already exists');
    return createFirstAdmin(tx, admin);
  });
}

/**
 * The configuration without the sections that live in tables of their own (`posts`: the post
 * categories, `catalog`: its types, categories and dictionaries, `inquiryRouting`: the routing
 * rules of inquiries) or in settings rows that requests do not need (`aiFacts`, `aiPrompts`: the
 * brand fact library and the prompt templates, docs/adr/0075).
 */
export type InstanceSettings = Omit<
  InstanceConfig,
  'posts' | 'catalog' | 'inquiryRouting' | 'aiFacts' | 'aiPrompts'
>;

/**
 * The stored configuration sections and the module switches: what requests need all the time
 * (languages, the frontend, the route templates, storage…). Two queries, whatever the instance
 * holds. The sections that live in tables are read by `exportInstanceConfig` only, for the configuration export (chapter 3).
 */
export async function instanceSettings(db: Executor): Promise<InstanceSettings> {
  const rows = await db
    .select()
    .from(schema.settings)
    .where(inArray(schema.settings.key, [...SECTIONS]));
  const sections = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const settings: Partial<InstanceConfig> = validateConfig({
    version: CONFIG_VERSION,
    ...sections,
    modules: { enabled: await enabledOptionalModules(db) },
  });
  // Validation fills these in as empty; nobody should read them as the real ones.
  delete settings.posts;
  delete settings.catalog;
  delete settings.inquiryRouting;
  delete settings.aiFacts;
  delete settings.aiPrompts;
  return settings as InstanceSettings;
}

/**
 * The whole current configuration in the config-file format (no secrets): the settings and the
 * definitions kept in tables. It reads every post category and the whole catalog dictionary, so
 * it is for the export and for changes of the configuration, not for requests.
 */
export async function exportInstanceConfig(db: Executor): Promise<InstanceConfig> {
  const settings = await instanceSettings(db);
  // Built from the categories of the current content languages, so it is always valid.
  const codes = settings.languages.content.map((l) => l.code);
  return {
    ...settings,
    posts: { categories: await postCategorySeeds(db, codes) },
    catalog: await catalogSeeds(db, codes),
    inquiryRouting: await inquiryRoutingSeeds(db),
    aiFacts: await aiFactsSeeds(db),
    aiPrompts: await aiPromptsSeeds(db),
  };
}

/**
 * Holds back changes of the configuration until the transaction ends, for what refers to one of
 * its definitions (a routing rule or a catalog type to a business type): taken first, before any
 * row, so the definition cannot go away between the check and the commit.
 */
export async function holdInstanceConfig(tx: Executor): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext('bluepax:instance-config'))`);
}

export type ConfigSection = (typeof SECTIONS)[number];

/**
 * Changes configuration sections from the admin (chapter 3: the config file and the settings
 * are the same data). The whole configuration is validated again, so a change can never
 * produce a configuration that a config file could not express. Returns the configuration
 * before and after; only the sections that changed are written. The `posts` section is
 * edited on the post categories pages, not here; a change that drops content languages must
 * drop their category names too, so the configuration stays valid. The `catalog` section is
 * edited on the catalog pages and never through `change`: it is read from its tables again for
 * the content languages of the result. The same goes for `inquiryRouting`, edited on the inquiries
 * pages: whoever removes what a rule names checks the rules first.
 */
export async function updateInstanceConfig(
  db: Executor,
  change: (current: InstanceConfig) => unknown,
): Promise<{ before: InstanceConfig; after: InstanceConfig; changed: ConfigSection[] }> {
  // Serialise concurrent changes so one never validates against a stale configuration.
  await db.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:instance-config'))`);
  const before = await exportInstanceConfig(db);
  const wanted = change(structuredClone(before));
  const checked = validateConfig(
    typeof wanted === 'object' && wanted !== null
      ? {
          ...wanted,
          catalog: undefined,
          inquiryRouting: undefined,
          aiFacts: undefined,
          aiPrompts: undefined,
        }
      : wanted,
  );
  const after = {
    ...checked,
    catalog: await catalogSeeds(
      db,
      checked.languages.content.map((l) => l.code),
    ),
    inquiryRouting: before.inquiryRouting,
    // Edited on the AI pages, never through `change`.
    aiFacts: before.aiFacts,
    aiPrompts: before.aiPrompts,
  };
  if (after.modules.enabled.join() !== before.modules.enabled.join()) {
    throw new Error('module switches are not changed through updateInstanceConfig');
  }
  const changed = SECTIONS.filter(
    (key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]),
  );
  for (const key of changed) {
    await db
      .insert(schema.settings)
      .values({ key, value: after[key] })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: { value: after[key], updatedAt: sql`now()` },
      });
  }
  return { before, after, changed };
}

/** The site's time zone (`site.timezone`, chapter 3) for times shown in the admin; UTC before setup. */
export async function siteTimeZone(db: Executor): Promise<string> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, 'site'));
  const zone = (row?.value as { timezone?: unknown } | undefined)?.timezone;
  return typeof zone === 'string' ? zone : 'UTC';
}

/** Admin UI language that new accounts start with. */
export async function defaultAdminLocale(db: Executor): Promise<'zh' | 'en'> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, 'languages'));
  return (row?.value as { admin?: string } | undefined)?.admin === 'en' ? 'en' : 'zh';
}

/** Modules that are active: core modules plus enabled optional modules with active dependencies. */
export async function activeModules(
  db: Database,
  registry: ModuleRegistry,
): Promise<Set<ModuleId>> {
  return registry.resolveEnabled(await enabledOptionalModules(db));
}
