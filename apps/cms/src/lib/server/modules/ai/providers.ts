// The AI providers as an admin sets them up (docs/spec/README.md chapter 14, "AI 供应商";
// docs/adr/0074): up to ten providers, each with its interface, base address, API key and
// models; the connection test; the default provider and model for writing and for
// translation; and the import of a monitoring engine of citation monitoring. A key is stored
// encrypted with ENCRYPTION_KEY and never shown again: the pages know its last four
// characters only. An imported key is a copy — afterwards the provider and the engine know
// nothing of each other.
import { schema, type AiModel, type Database, type Executor } from '@bluepax/db';
import { asc, eq, sql } from 'drizzle-orm';
import {
  AI_IMPORTS,
  AI_LIMITS,
  AI_PROVIDER_KINDS,
  AI_TASKS,
  aiPricesOf,
  ANTHROPIC_BASE_URL,
  type AiError,
  type AiPrices,
  type AiProviderKind,
  type AiTask,
} from '#lib/ai.ts';
import { GEO_ENGINE_INFO, isGeoEngine, type GeoEngineKey } from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import { decrypt, encrypt } from '../../security/crypto.ts';
import { addressClass } from '../../webhooks/target.ts';
import { storedGeo } from '../insights/geo.ts';
import type { Actor } from '../site/settings.ts';
import { AI_ADAPTERS, isUnder, type AiTransport } from './adapters.ts';

const t = schema.aiProviders;

export const AI_DEFAULTS_KEY = 'ai.defaults';
/** The lock every change of the providers and the defaults takes. */
const AI_LOCK = 'ai.providers';

const lock = (tx: Executor) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${AI_LOCK}))`);

export interface AiServices {
  encryptionKey: Buffer;
  transport: AiTransport;
  /**
   * BLUEPAX_AI_ENDPOINT (development and tests only): the one address below which a
   * provider's base address may be http or private, and what stands in for the official
   * addresses of imported engines.
   */
  localPrefix?: string;
}

export type AiProblem =
  | 'not_found'
  | 'too_many_providers'
  | 'invalid_name'
  | 'name_taken'
  | 'invalid_kind'
  | 'invalid_url'
  | 'key_required'
  | 'invalid_key'
  | 'models_required'
  | 'too_many_models'
  | 'invalid_model'
  | 'duplicate_model'
  | 'invalid_prices'
  | 'price_pair'
  | 'key_unreadable'
  | 'changed_meanwhile'
  | 'invalid_default'
  | 'not_importable'
  | 'already_imported'
  | 'not_imported';

/** A request the providers page turns into a message. */
export class AiSettingsError extends Error {
  override name = 'AiSettingsError';
  readonly code: AiProblem;
  constructor(code: AiProblem) {
    super(code);
    this.code = code;
  }
}

/**
 * A base address as it is stored: https, a public host, no credentials, query or fragment,
 * no trailing slash. Below `localPrefix` anything goes (the stand-in of development and
 * tests). Whether the host resolves to a public address is checked at every call.
 */
export function aiBaseUrl(value: string, localPrefix?: string): string {
  const typed = value.trim().replace(/\/+$/, '');
  if (typed === '' || typed.length > AI_LIMITS.urlLength) throw new AiSettingsError('invalid_url');
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    throw new AiSettingsError('invalid_url');
  }
  if (url.username || url.password || url.search || url.hash || !url.hostname) {
    throw new AiSettingsError('invalid_url');
  }
  if (isUnder(typed, localPrefix)) return typed;
  if (url.protocol !== 'https:') throw new AiSettingsError('invalid_url');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literal = /^[\d.]+$/.test(host) || host.includes(':');
  if (literal ? addressClass(host) !== 'public' : !host.includes('.') || host.endsWith('.')) {
    throw new AiSettingsError('invalid_url');
  }
  return typed;
}

function price(value: string): number | null {
  const typed = value.trim().replace(/^\$/, '');
  if (typed === '') return null;
  const number = /^\d+(\.\d+)?$/.test(typed) ? Number(typed) : Number.NaN;
  if (!Number.isFinite(number) || number > AI_LIMITS.priceMax) {
    throw new AiSettingsError('invalid_prices');
  }
  return Math.round(number * 10_000) / 10_000;
}

export interface AiModelInput {
  id: string;
  /** US dollars per million tokens; empty: the built-in price, or unpriced. */
  input: string;
  output: string;
}

function models(input: readonly AiModelInput[]): AiModel[] {
  const rows = input.filter((m) => m.id.trim() !== '');
  if (rows.length === 0) throw new AiSettingsError('models_required');
  if (rows.length > AI_LIMITS.models) throw new AiSettingsError('too_many_models');
  const seen = new Set<string>();
  return rows.map((row) => {
    const id = row.id.trim();
    if (id.length > AI_LIMITS.modelLength || !/^[\w.:@/-]+$/.test(id)) {
      throw new AiSettingsError('invalid_model');
    }
    if (seen.has(id)) throw new AiSettingsError('duplicate_model');
    seen.add(id);
    const input = price(row.input);
    const output = price(row.output);
    // One price alone would leave the model unpriced without anyone meaning it, and so
    // outside the monthly limit (docs/adr/0081): both, or neither.
    if ((input === null) !== (output === null)) throw new AiSettingsError('price_pair');
    return { id, input, output };
  });
}

function apiKeyOf(value: string): string {
  const apiKey = value.trim();
  if (apiKey !== '' && !/^[\x21-\x7e]{8,500}$/.test(apiKey)) {
    throw new AiSettingsError('invalid_key');
  }
  return apiKey;
}

export interface AiDefault {
  providerId: string;
  model: string;
}
export type AiDefaults = Record<AiTask, AiDefault | null>;

const NO_DEFAULTS: AiDefaults = { writing: null, translation: null };

export async function readAiDefaults(db: Executor): Promise<AiDefaults> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, AI_DEFAULTS_KEY));
  return { ...NO_DEFAULTS, ...(row?.value as Partial<AiDefaults> | undefined) };
}

async function writeDefaults(db: Executor, value: AiDefaults): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: AI_DEFAULTS_KEY, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

/**
 * Takes away every default that no longer names a provider and model that exist: the provider
 * is gone, or the model is no longer registered with it. Returns the tasks that lost theirs.
 */
async function dropBrokenDefaults(tx: Executor): Promise<AiTask[]> {
  const defaults = await readAiDefaults(tx);
  const rows = await tx.select({ id: t.id, models: t.models }).from(t);
  const dropped = AI_TASKS.filter((task) => {
    const chosen = defaults[task];
    if (!chosen) return false;
    const provider = rows.find((row) => row.id === chosen.providerId);
    return !provider?.models.some((m) => m.id === chosen.model);
  });
  if (dropped.length > 0) {
    await writeDefaults(tx, {
      ...defaults,
      ...Object.fromEntries(dropped.map((task) => [task, null])),
    });
  }
  return dropped;
}

export interface AiProviderInput {
  /** Empty: a new provider. */
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  /** Empty: keep the stored key (only while the address stays the same). */
  apiKey: string;
  models: readonly AiModelInput[];
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Saves a provider. A new key, another address or another interface has to pass the
 * connection test again before the provider can be a default or be called; other models,
 * prices or another name leave the test as it is. Another address needs the key typed
 * again: a stored key is never sent anywhere it was not entered for. An imported provider
 * that moves stops being one — from then on it was typed by hand, and "重新带入" no longer
 * applies to it (docs/adr/0081, A2). Audited without the key.
 */
export async function saveAiProvider(
  db: Database,
  input: AiProviderInput,
  actor: Actor,
  services: Pick<AiServices, 'encryptionKey' | 'localPrefix'>,
): Promise<{ id: string; created: boolean; defaultsDropped: AiTask[] }> {
  const name = input.name.trim().replace(/\s+/g, ' ');
  if (name === '' || name.length > AI_LIMITS.nameLength) throw new AiSettingsError('invalid_name');
  if (!(AI_PROVIDER_KINDS as readonly string[]).includes(input.kind)) {
    throw new AiSettingsError('invalid_kind');
  }
  const kind = input.kind as AiProviderKind;
  const baseUrl = aiBaseUrl(
    input.baseUrl.trim() === '' && kind === 'anthropic' ? ANTHROPIC_BASE_URL : input.baseUrl,
    services.localPrefix,
  );
  const apiKey = apiKeyOf(input.apiKey);
  const list = models(input.models);
  return db.transaction(async (tx) => {
    await lock(tx);
    const rows = await tx.select().from(t);
    const before = input.id === '' ? undefined : rows.find((row) => row.id === input.id);
    if (input.id !== '' && !before) throw new AiSettingsError('not_found');
    if (!before && rows.length >= AI_LIMITS.providers) {
      throw new AiSettingsError('too_many_providers');
    }
    if (rows.some((row) => row.id !== before?.id && sameName(row.name, name))) {
      throw new AiSettingsError('name_taken');
    }
    const moved = !before || before.baseUrl !== baseUrl || before.kind !== kind;
    if (moved && apiKey === '') throw new AiSettingsError('key_required');
    const retest = moved || apiKey !== '';
    const values = {
      name,
      kind,
      baseUrl,
      models: list,
      ...(apiKey !== '' && {
        secret: encrypt(apiKey, services.encryptionKey),
        keyTail: apiKey.slice(-4),
      }),
      ...(retest && { testedAt: null, testError: null, testUnlisted: [] }),
      ...(before && moved && { source: null }),
      updatedAt: sql`now()`,
    };
    let id: string;
    if (before) {
      id = before.id;
      await tx.update(t).set(values).where(eq(t.id, id));
    } else {
      const [row] = await tx
        .insert(t)
        .values({
          ...values,
          secret: encrypt(apiKey, services.encryptionKey),
          keyTail: apiKey.slice(-4),
        })
        .returning({ id: t.id });
      id = row!.id;
    }
    // A default whose model was taken off the provider goes. One whose provider has to be
    // tested again stays: nothing is called until the test passed, and the system status says so.
    const defaultsDropped = await dropBrokenDefaults(tx);
    await audit(tx, {
      action: before ? 'ai.provider_update' : 'ai.provider_create',
      actorId: actor.id,
      targetType: 'ai_provider',
      targetId: id,
      details: {
        name,
        kind,
        baseUrl,
        models: list,
        keyChanged: apiKey !== '',
        ...(defaultsDropped.length > 0 && { defaultsDropped }),
      },
      ip: actor.ip,
    });
    return { id, created: !before, defaultsDropped };
  });
}

/** Deletes a provider; a default that named it is cleared. Its call records stay. */
export async function removeAiProvider(
  db: Database,
  id: string,
  actor: Actor,
): Promise<{ defaultsDropped: AiTask[] }> {
  return db.transaction(async (tx) => {
    await lock(tx);
    const [row] = await tx
      .delete(t)
      .where(eq(t.id, id))
      .returning({ name: t.name, source: t.source });
    if (!row) throw new AiSettingsError('not_found');
    const defaultsDropped = await dropBrokenDefaults(tx);
    await audit(tx, {
      action: 'ai.provider_delete',
      actorId: actor.id,
      targetType: 'ai_provider',
      targetId: id,
      details: { name: row.name, ...(defaultsDropped.length > 0 && { defaultsDropped }) },
      ip: actor.ip,
    });
    return { defaultsDropped };
  });
}

export interface AiDefaultsInput {
  /** `<providerId>:<model>` per task, or empty for none. */
  writing: string;
  translation: string;
}

/** Saves the default provider and model of each task: only a provider that passed its test. */
export async function saveAiDefaults(
  db: Database,
  input: AiDefaultsInput,
  actor: Actor,
): Promise<AiDefaults> {
  return db.transaction(async (tx) => {
    await lock(tx);
    const rows = await tx.select().from(t);
    const chosen = (value: string): AiDefault | null => {
      if (value === '') return null;
      const at = value.indexOf(':');
      const providerId = value.slice(0, at);
      const model = value.slice(at + 1);
      const provider = rows.find((row) => row.id === providerId);
      if (!provider || provider.testedAt === null || !provider.models.some((m) => m.id === model)) {
        throw new AiSettingsError('invalid_default');
      }
      return { providerId, model };
    };
    const before = await readAiDefaults(tx);
    const after: AiDefaults = {
      writing: chosen(input.writing),
      translation: chosen(input.translation),
    };
    const same = (x: AiDefault | null, y: AiDefault | null) =>
      x?.providerId === y?.providerId && x?.model === y?.model;
    if (AI_TASKS.every((task) => same(before[task], after[task]))) return after;
    await writeDefaults(tx, after);
    await audit(tx, {
      action: 'ai.defaults',
      actorId: actor.id,
      targetType: 'settings',
      targetId: AI_DEFAULTS_KEY,
      details: { ...after },
      ip: actor.ip,
    });
    return after;
  });
}

/** A provider as a call needs it: with its key. Never leaves the server. */
export interface AiProviderSecrets {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  apiKey: string;
  models: AiModel[];
  testedAt: Date | null;
}

export async function aiProviderWithKey(
  db: Executor,
  id: string,
  encryptionKey: Buffer,
): Promise<AiProviderSecrets | 'not_found' | 'key_unreadable'> {
  const [row] = await db.select().from(t).where(eq(t.id, id));
  if (!row) return 'not_found';
  try {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      baseUrl: row.baseUrl,
      apiKey: decrypt(row.secret, encryptionKey),
      models: row.models,
      testedAt: row.testedAt,
    };
  } catch {
    return 'key_unreadable';
  }
}

export type AiTestResult =
  /** `unlisted`: registered models the provider's own list does not name. */
  { ok: true; unlisted: string[] } | { ok: false; error: AiError };

/**
 * "Test connection": asks the provider for its list of models, which costs nothing and proves
 * the key; registered models the list does not name are reported, not counted as a failure.
 * A provider without such a list is sent one very short message instead, through `ping`
 * (the call entry, so that it is recorded and counted like any call).
 */
export async function testAiProvider(
  db: Database,
  id: string,
  services: AiServices,
  ping: (provider: AiProviderSecrets) => Promise<{ ok: true } | { ok: false; error: AiError }>,
): Promise<AiTestResult> {
  const provider = await aiProviderWithKey(db, id, services.encryptionKey);
  if (provider === 'not_found') throw new AiSettingsError('not_found');
  if (provider === 'key_unreadable') throw new AiSettingsError('key_unreadable');
  const [before] = await db.select({ secret: t.secret }).from(t).where(eq(t.id, id));
  const listed = await AI_ADAPTERS[provider.kind].models({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    transport: services.transport,
  });
  let result: AiTestResult;
  if (listed.ok) {
    const known = new Set(listed.models);
    result = {
      ok: true,
      unlisted: listed.complete
        ? provider.models.map((m) => m.id).filter((model) => !known.has(model))
        : [],
    };
  } else if (listed.noList) {
    const answer = await ping(provider);
    result = answer.ok ? { ok: true, unlisted: [] } : answer;
  } else {
    result = { ok: false, error: listed.error };
  }
  return db.transaction(async (tx) => {
    await lock(tx);
    const [now] = await tx.select().from(t).where(eq(t.id, id));
    // Another key or address was saved while the provider was asked: this is not about it.
    if (
      !now ||
      now.secret !== before?.secret ||
      now.baseUrl !== provider.baseUrl ||
      now.kind !== provider.kind
    ) {
      throw new AiSettingsError('changed_meanwhile');
    }
    await tx
      .update(t)
      .set(
        result.ok
          ? { testedAt: sql`now()`, testError: null, testUnlisted: result.unlisted }
          : { testedAt: null, testError: result.error, testUnlisted: [] },
      )
      .where(eq(t.id, id));
    return result;
  });
}

/** What the pages may show of a provider: no secret. */
export interface AiProviderView {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  keyTail: string;
  models: (AiModel & { prices: AiPrices | null })[];
  /** The monitoring engine it was imported from, if any. */
  importedFrom: GeoEngineKey | null;
  testedAt: string | null;
  testError: string | null;
  testUnlisted: string[];
}

export async function listAiProviders(db: Executor): Promise<AiProviderView[]> {
  const rows = await db.select().from(t).orderBy(asc(t.createdAt), asc(t.id));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.baseUrl,
    keyTail: row.keyTail,
    models: row.models.map((m) => ({ ...m, prices: aiPricesOf(m) })),
    importedFrom: row.source && isGeoEngine(row.source.engine) ? row.source.engine : null,
    testedAt: row.testedAt?.toISOString() ?? null,
    testError: row.testError,
    testUnlisted: row.testUnlisted,
  }));
}

/** A monitoring engine that can be brought over, as the page lists it. */
export interface AiImportable {
  engine: GeoEngineKey;
  name: string;
  keyTail: string;
  /** The model the new provider starts with. */
  model: string;
  /** The provider that was imported from it already; null: it can be imported. */
  providerId: string | null;
}

/**
 * The monitoring engines of citation monitoring that can be imported: the insights module is
 * on, the engine has a chat interface (not Perplexity) and its key passed its test.
 */
export async function aiImportable(db: Executor, insightsActive: boolean): Promise<AiImportable[]> {
  if (!insightsActive) return [];
  const [geo, rows] = await Promise.all([
    storedGeo(db),
    db.select({ id: t.id, source: t.source }).from(t),
  ]);
  return (Object.keys(AI_IMPORTS) as GeoEngineKey[]).flatMap((engine) => {
    const stored = geo.engines[engine];
    if (!stored || stored.testedAt === null) return [];
    return [
      {
        engine,
        name: GEO_ENGINE_INFO[engine].name,
        keyTail: stored.keyTail,
        model: AI_IMPORTS[engine]!.model,
        providerId: rows.find((row) => row.source?.engine === engine)?.id ?? null,
      },
    ];
  });
}

/** Where an imported engine is called: the official address, or its stand-in. */
function importAddress(engine: GeoEngineKey, localPrefix?: string): string {
  const official = AI_IMPORTS[engine]!.baseUrl;
  if (!localPrefix) return official;
  return `${localPrefix.replace(/\/+$/, '')}/${engine}${new URL(official).pathname.replace(/\/+$/, '')}`;
}

/** The engine's key, decrypted; throws when the engine cannot be imported. */
async function engineKey(
  tx: Executor,
  engine: string,
  insightsActive: boolean,
  encryptionKey: Buffer,
): Promise<{ engine: GeoEngineKey; apiKey: string }> {
  if (!insightsActive || !isGeoEngine(engine) || !AI_IMPORTS[engine]) {
    throw new AiSettingsError('not_importable');
  }
  const stored = (await storedGeo(tx)).engines[engine];
  if (!stored || stored.testedAt === null) throw new AiSettingsError('not_importable');
  try {
    return { engine, apiKey: decrypt(stored.secret, encryptionKey) };
  } catch {
    throw new AiSettingsError('key_unreadable');
  }
}

/**
 * "从引用监测带入": makes a provider out of a monitoring engine without the key being typed
 * again. The key is copied — decrypted and encrypted anew — so the provider keeps working
 * whatever happens to the engine afterwards. One provider per engine. The caller tests it
 * right away. Audited without the key.
 */
export async function importAiProvider(
  db: Database,
  engine: string,
  insightsActive: boolean,
  actor: Actor,
  services: Pick<AiServices, 'encryptionKey' | 'localPrefix'>,
): Promise<{ id: string }> {
  return db.transaction(async (tx) => {
    await lock(tx);
    const from = await engineKey(tx, engine, insightsActive, services.encryptionKey);
    const rows = await tx.select({ name: t.name, source: t.source }).from(t);
    if (rows.some((row) => row.source?.engine === from.engine)) {
      throw new AiSettingsError('already_imported');
    }
    if (rows.length >= AI_LIMITS.providers) throw new AiSettingsError('too_many_providers');
    const info = AI_IMPORTS[from.engine]!;
    let name = GEO_ENGINE_INFO[from.engine].name;
    for (let n = 2; rows.some((row) => sameName(row.name, name)); n++) {
      name = `${GEO_ENGINE_INFO[from.engine].name} (${n})`;
    }
    const [row] = await tx
      .insert(t)
      .values({
        name,
        kind: info.kind,
        baseUrl: importAddress(from.engine, services.localPrefix),
        secret: encrypt(from.apiKey, services.encryptionKey),
        keyTail: from.apiKey.slice(-4),
        // No prices of its own: the built-in list has this model.
        models: [{ id: info.model, input: null, output: null }],
        source: { engine: from.engine, importedAt: new Date().toISOString() },
      })
      .returning({ id: t.id });
    await audit(tx, {
      action: 'ai.provider_import',
      actorId: actor.id,
      targetType: 'ai_provider',
      targetId: row!.id,
      details: { name, engine: from.engine, model: info.model },
      ip: actor.ip,
    });
    return { id: row!.id };
  });
}

/**
 * "重新带入": copies the engine's current key over the provider's — for when the key was
 * changed in citation monitoring. Nothing else of the provider changes; it has to pass its
 * test again, which the caller runs right away. Only a provider that still is where the import
 * put it: the engine's key goes to the engine's own address and nowhere else
 * (docs/adr/0081, A2).
 */
export async function reimportAiProvider(
  db: Database,
  id: string,
  insightsActive: boolean,
  actor: Actor,
  services: Pick<AiServices, 'encryptionKey' | 'localPrefix'>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    const [row] = await tx.select().from(t).where(eq(t.id, id));
    if (!row) throw new AiSettingsError('not_found');
    if (!row.source) throw new AiSettingsError('not_imported');
    const from = await engineKey(tx, row.source.engine, insightsActive, services.encryptionKey);
    if (
      row.baseUrl !== importAddress(from.engine, services.localPrefix) ||
      row.kind !== AI_IMPORTS[from.engine]!.kind
    ) {
      throw new AiSettingsError('not_imported');
    }
    await tx
      .update(t)
      .set({
        secret: encrypt(from.apiKey, services.encryptionKey),
        keyTail: from.apiKey.slice(-4),
        source: { engine: from.engine, importedAt: new Date().toISOString() },
        testedAt: null,
        testError: null,
        testUnlisted: [],
        updatedAt: sql`now()`,
      })
      .where(eq(t.id, id));
    await audit(tx, {
      action: 'ai.provider_reimport',
      actorId: actor.id,
      targetType: 'ai_provider',
      targetId: id,
      details: { name: row.name, engine: from.engine },
      ip: actor.ip,
    });
  });
}
