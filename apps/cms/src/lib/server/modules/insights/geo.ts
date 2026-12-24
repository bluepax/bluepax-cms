// Citation monitoring as an admin sets it up (docs/spec/README.md chapter 14, "引用监测引擎";
// docs/adr/0060): the API key, model and prices of each of the four monitoring engines, the
// connection test, and the frequency, the monthly cost limit and the competitor terms. The
// keys are stored encrypted with ENCRYPTION_KEY in the `settings` row `insights.geo` and never
// shown again: the page knows their last four characters only. Frequency, limit and
// competitors are instance configuration. The question library is in geo-prompts.ts, a run in
// geo-run.ts, the cost in geo-spend.ts.
import { schema, type Database, type Executor } from '@bluepax/db';
import {
  MONITORING_FREQUENCIES,
  type InsightsConfig,
  type MonitoringFrequency,
} from '@bluepax/presets';
import { eq, sql } from 'drizzle-orm';
import {
  GEO_ENGINE_INFO,
  GEO_ENGINES,
  geoCeilingMicros,
  isGeoEngine,
  type GeoEngineKey,
  type GeoPrices,
} from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import { instanceSettings, updateInstanceConfig } from '../../instance.ts';
import { decrypt, encrypt } from '../../security/crypto.ts';
import type { Actor } from '../site/settings.ts';
import { configInputError, InvalidInputError } from '../site/values.ts';
import {
  GEO_ENGINE_ADAPTERS,
  type GeoEndpoints,
  type GeoEngine,
  type GeoError,
} from './geo-engines.ts';

export const GEO_KEY = 'insights.geo';
/** The lock every change of the engines takes. */
const GEO_SETTINGS_LOCK = 'insights.geo';

export interface StoredGeoEngine {
  /** AES-256-GCM ciphertext of the API key. */
  secret: string;
  /** The last four characters of the key. */
  keyTail: string;
  model: string;
  prices: GeoPrices;
  savedAt: string;
  /** When the current key last passed the connection test; null after the key changed. */
  testedAt: string | null;
  /** Why the latest test failed; null when it worked or none ran. */
  testError: GeoError | null;
}

export interface StoredGeo {
  engines: Partial<Record<GeoEngineKey, StoredGeoEngine>>;
  /** When an engine first passed its test: lateness in the system status counts from here. */
  configuredAt: string | null;
  /**
   * The month (`YYYY-MM`, UTC) in which a run last stopped at the cost limit, and the limit
   * it stopped at: no run starts on the schedule in that month unless the limit is higher now.
   */
  capped?: { month: string; limitMicros: number } | null;
}

const EMPTY: StoredGeo = { engines: {}, configuredAt: null, capped: null };

export async function storedGeo(db: Executor): Promise<StoredGeo> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, GEO_KEY));
  const value = row?.value as Partial<StoredGeo> | undefined;
  return { ...EMPTY, ...value, engines: { ...value?.engines } };
}

async function writeGeo(db: Executor, value: StoredGeo): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: GEO_KEY, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

const lock = (tx: Executor) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${GEO_SETTINGS_LOCK}))`);

export type GeoProblem =
  | 'unknown_engine'
  | 'key_required'
  | 'invalid_key'
  | 'invalid_model'
  | 'invalid_prices'
  | 'no_key'
  | 'key_unreadable';

/** A request the settings page turns into a message. */
export class GeoSettingsError extends Error {
  override name = 'GeoSettingsError';
  readonly code: GeoProblem;
  constructor(code: GeoProblem) {
    super(code);
    this.code = code;
  }
}

function engineKey(value: string): GeoEngineKey {
  if (!isGeoEngine(value)) throw new GeoSettingsError('unknown_engine');
  return value;
}

/** The highest price one can enter: far above any real one, low enough to catch a slip. */
const PRICE_MAX = 10_000;

function price(value: string, fallback: number): number {
  if (value.trim() === '') return fallback;
  const number = Number(value.trim());
  if (!Number.isFinite(number) || number < 0 || number > PRICE_MAX) {
    throw new GeoSettingsError('invalid_prices');
  }
  return Math.round(number * 10_000) / 10_000;
}

export interface GeoEngineInput {
  engine: string;
  /** Empty: keep the stored key. */
  apiKey: string;
  /** Empty: the built-in model. */
  model: string;
  /** Empty fields: the built-in prices. */
  input: string;
  output: string;
  search: string;
}

/**
 * Saves an engine: its key, model and prices. A new key has to pass the connection test
 * before the engine is asked; another model or other prices alone leave the test as it is.
 * Audited without the key.
 */
export async function saveGeoEngine(
  db: Database,
  input: GeoEngineInput,
  actor: Actor,
  encryptionKey: Buffer,
): Promise<void> {
  const key = engineKey(input.engine);
  const info = GEO_ENGINE_INFO[key];
  const apiKey = input.apiKey.trim();
  if (apiKey !== '' && !/^[\x21-\x7e]{8,500}$/.test(apiKey)) {
    throw new GeoSettingsError('invalid_key');
  }
  const model = input.model.trim() || info.model;
  if (!/^[\w.:@/-]{1,100}$/.test(model)) throw new GeoSettingsError('invalid_model');
  const prices: GeoPrices = {
    input: price(input.input, info.prices.input),
    output: price(input.output, info.prices.output),
    search: price(input.search, info.prices.search),
  };
  await db.transaction(async (tx) => {
    await lock(tx);
    const stored = await storedGeo(tx);
    const before = stored.engines[key];
    if (!before && apiKey === '') throw new GeoSettingsError('key_required');
    const now = new Date().toISOString();
    const engine: StoredGeoEngine =
      apiKey === ''
        ? { ...before!, model, prices }
        : {
            secret: encrypt(apiKey, encryptionKey),
            keyTail: apiKey.slice(-4),
            model,
            prices,
            savedAt: now,
            testedAt: null,
            testError: null,
          };
    await writeGeo(tx, { ...stored, engines: { ...stored.engines, [key]: engine } });
    await audit(tx, {
      action: 'insights.geo_engine',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GEO_KEY,
      details: { engine: key, model, prices, keyChanged: apiKey !== '' },
      ip: actor.ip,
    });
  });
}

/** Takes an engine out: it is not asked any more; its results stay. */
export async function removeGeoEngine(db: Database, engine: string, actor: Actor): Promise<void> {
  const key = engineKey(engine);
  await db.transaction(async (tx) => {
    await lock(tx);
    const stored = await storedGeo(tx);
    if (!stored.engines[key]) return;
    const engines = { ...stored.engines };
    delete engines[key];
    await writeGeo(tx, { ...stored, engines });
    await audit(tx, {
      action: 'insights.geo_engine_remove',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GEO_KEY,
      details: { engine: key },
      ip: actor.ip,
    });
  });
}

export interface GeoServices {
  encryptionKey: Buffer;
  endpoints: GeoEndpoints;
  fetch?: typeof fetch;
  /** The adapters; tests put their own in. */
  adapters?: Record<GeoEngineKey, GeoEngine>;
}

/**
 * "Test connection": asks the engine for its list of models, which costs nothing. It proves
 * the key, not the credit and not the model's name: those show with the first question.
 */
export async function testGeoEngine(
  db: Database,
  engine: string,
  services: GeoServices,
): Promise<{ ok: true } | { ok: false; error: GeoError }> {
  const key = engineKey(engine);
  const before = (await storedGeo(db)).engines[key];
  if (!before) throw new GeoSettingsError('no_key');
  let apiKey: string;
  try {
    apiKey = decrypt(before.secret, services.encryptionKey);
  } catch {
    throw new GeoSettingsError('key_unreadable');
  }
  const answer = await (services.adapters ?? GEO_ENGINE_ADAPTERS)[key].test({
    apiKey,
    endpoint: services.endpoints[key],
    fetch: services.fetch,
  });
  return db.transaction(async (tx) => {
    await lock(tx);
    const stored = await storedGeo(tx);
    const now = stored.engines[key];
    // Another key was saved while the engine was asked: this answer is not about it.
    if (!now || now.secret !== before.secret) throw new GeoSettingsError('no_key');
    const tested = new Date().toISOString();
    await writeGeo(tx, {
      ...stored,
      configuredAt: answer.ok ? (stored.configuredAt ?? tested) : stored.configuredAt,
      engines: {
        ...stored.engines,
        [key]: answer.ok
          ? { ...now, testedAt: tested, testError: null }
          : { ...now, testError: answer.error },
      },
    });
    return answer;
  });
}

export interface ActiveEngine {
  key: GeoEngineKey;
  apiKey: string;
  model: string;
  prices: GeoPrices;
  /** What one question reserves against the monthly limit. */
  ceilingMicros: number;
}

/** The engines that are asked: a key that passed its test and can be decrypted. */
export async function activeEngines(db: Executor, encryptionKey: Buffer): Promise<ActiveEngine[]> {
  const stored = await storedGeo(db);
  return GEO_ENGINES.flatMap((key) => {
    const engine = stored.engines[key];
    if (!engine || engine.testedAt === null) return [];
    try {
      return [
        {
          key,
          apiKey: decrypt(engine.secret, encryptionKey),
          model: engine.model,
          prices: engine.prices,
          ceilingMicros: geoCeilingMicros(engine.prices),
        },
      ];
    } catch {
      return [];
    }
  });
}

/**
 * Notes that a run stopped at the monthly cost limit (chapter 14): the schedule starts no
 * further run that month, unless an admin raises the limit.
 */
export async function noteCapped(db: Database, month: string, limit: number): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx);
    await writeGeo(tx, { ...(await storedGeo(tx)), capped: { month, limitMicros: limit } });
  });
}

/** Whether the schedule is held back this month: a run stopped at a limit not raised since. */
export const cappedAt = (stored: StoredGeo, month: string, limit: number): boolean =>
  stored.capped?.month === month && limit <= stored.capped.limitMicros;

/** The engines that passed their test, without touching a key. */
export async function testedEngines(db: Executor): Promise<GeoEngineKey[]> {
  const stored = await storedGeo(db);
  return GEO_ENGINES.filter((key) => (stored.engines[key]?.testedAt ?? null) !== null);
}

/** What the settings page may show of an engine: no secret. */
export interface GeoEngineSettings {
  key: GeoEngineKey;
  name: string;
  host: string;
  defaultModel: string;
  defaultPrices: GeoPrices;
  saved: (Omit<StoredGeoEngine, 'secret'> & { ceilingMicros: number }) | null;
}

export async function geoEngineSettings(db: Executor): Promise<GeoEngineSettings[]> {
  const stored = await storedGeo(db);
  return GEO_ENGINES.map((key) => {
    const info = GEO_ENGINE_INFO[key];
    const engine = stored.engines[key];
    return {
      key,
      name: info.name,
      host: info.host,
      defaultModel: info.model,
      defaultPrices: info.prices,
      saved: engine
        ? {
            keyTail: engine.keyTail,
            model: engine.model,
            prices: engine.prices,
            savedAt: engine.savedAt,
            testedAt: engine.testedAt,
            testError: engine.testError,
            ceilingMicros: geoCeilingMicros(engine.prices),
          }
        : null,
    };
  });
}

/** The monthly limit in millionths of a US dollar; null while none is set. */
export const limitMicros = (config: InsightsConfig): number | null =>
  config.monitoring.monthlyLimit === null
    ? null
    : Math.round(config.monitoring.monthlyLimit * 1_000_000);

async function updateInsights(
  db: Database,
  actor: Actor,
  fields: string[],
  change: (insights: InsightsConfig) => unknown,
): Promise<InsightsConfig> {
  return db.transaction(async (tx) => {
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (config) => ({
        ...config,
        insights: change(config.insights) as InsightsConfig,
      }));
    } catch (error) {
      try {
        configInputError(error, 'insights');
      } catch (invalid) {
        if (!(invalid instanceof InvalidInputError)) throw invalid;
        throw new InvalidInputError(fields, invalid.message);
      }
    }
    const { before, after } = result;
    const changed = (Object.keys(after.insights) as (keyof InsightsConfig)[]).filter(
      (key) => JSON.stringify(before.insights[key]) !== JSON.stringify(after.insights[key]),
    );
    if (changed.length > 0) {
      await audit(tx, {
        action: 'insights.update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'insights',
        details: {
          changed,
          ...Object.fromEntries(changed.map((key) => [key, after.insights[key]])),
        },
        ip: actor.ip,
      });
    }
    return after.insights;
  });
}

export interface MonitoringInput {
  frequency: string;
  /** US dollars; empty: no limit, so monitoring does not run. */
  monthlyLimit: string;
}

/**
 * Saves how often monitoring runs and what it may cost a month. Invalid input throws an
 * InvalidInputError naming the field.
 */
export async function saveMonitoring(
  db: Database,
  input: MonitoringInput,
  actor: Actor,
): Promise<InsightsConfig['monitoring']> {
  if (!(MONITORING_FREQUENCIES as readonly string[]).includes(input.frequency)) {
    throw new InvalidInputError(['frequency'], 'unknown frequency');
  }
  const typed = input.monthlyLimit.trim().replace(/^\$/, '');
  let monthlyLimit: number | null = null;
  if (typed !== '') {
    monthlyLimit = /^\d+(\.\d+)?$/.test(typed) ? Number(typed) : Number.NaN;
    if (!Number.isFinite(monthlyLimit)) {
      throw new InvalidInputError(['monthlyLimit'], 'must be an amount in US dollars');
    }
  }
  const insights = await updateInsights(db, actor, ['monthlyLimit'], (before) => ({
    ...before,
    monitoring: { frequency: input.frequency as MonitoringFrequency, monthlyLimit },
  }));
  return insights.monitoring;
}

/** Saves the competitor terms, one per line of `text`; a change is audited. */
export async function saveCompetitors(db: Database, text: string, actor: Actor): Promise<string[]> {
  const competitors = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const insights = await updateInsights(db, actor, ['competitors'], (before) => ({
    ...before,
    competitors,
  }));
  return insights.competitors;
}

/** The insights section as the monitoring reads it. */
export async function monitoringConfig(db: Executor): Promise<InsightsConfig> {
  return (await instanceSettings(db as Database)).insights;
}
