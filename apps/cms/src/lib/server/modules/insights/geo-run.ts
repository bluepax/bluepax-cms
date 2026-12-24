// A run of citation monitoring (docs/spec/README.md chapter 14; docs/adr/0060): every enabled
// question is put once to every engine that passed its test — the engines side by side, one
// question at a time per engine. What comes back is judged and stored; what it cost is added
// to the month. Before each question its ceiling is reserved against the monthly limit, and
// the first reservation that does not fit ends the run. A question that fails is recorded
// and not asked again; a run is never retried, since that would spend the money twice.
import { schema, type Database, type Executor } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { MONITORING_DAYS } from '@bluepax/presets';
import { and, desc, eq, gt, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { GEO_LIMITS, geoCeilingMicros, geoCostMicros, type GeoEngineKey } from '#lib/insights.ts';
import { audit } from '../../audit.ts';
import { instanceSettings } from '../../instance.ts';
import { log } from '../../log.ts';
import type { Actor } from '../site/settings.ts';
import {
  GEO_ENGINE_ADAPTERS,
  GEO_FINAL_ERRORS,
  GEO_RETRY_ERRORS,
  type GeoAskResult,
  type GeoEndpoints,
  type GeoEngine,
  type GeoError,
  type GeoUsage,
} from './geo-engines.ts';
import { judgeAnswer } from './geo-judge.ts';
import { enabledPrompts, type Prompt } from './geo-prompts.ts';
import { dropReservations, fits, monthOf, reserve, settle } from './geo-spend.ts';
import { activeEngines, limitMicros, storedGeo, testedEngines, type ActiveEngine } from './geo.ts';
import type { DataSource } from './sources.ts';

const r = schema.geoRuns;
const DAY_MS = 86_400_000;
const RUN_LOCK = 'insights.geo_run';
/** A waiting or running run without progress for this long counts as interrupted. */
export const GEO_RUN_STALE_MS = 10 * 60_000;
/** The daily look whether a run is due (chapter 14): 07:15 UTC, after the Google syncs. */
export const GEO_SCHEDULE = { key: 'daily', cron: '15 7 * * *', tz: 'UTC' } as const;
/** A run is due this long before its interval is over, so the daily look does not slip a day. */
const DUE_SLACK_MS = 12 * 3600_000;
/** The pause before the one further try after a rate limit or an outage. */
const RETRY_WAIT_MS = 5000;

const stale = (now: Date) => new Date(now.getTime() - GEO_RUN_STALE_MS);
const active = () => inArray(r.status, ['queued', 'running']);
const fresh = (now = new Date()) => gt(r.updatedAt, stale(now));

/** Why monitoring cannot run right now. */
export type GeoRunProblem =
  'no_engine' | 'no_prompts' | 'no_limit' | 'limit_reached' | 'run_pending';

/** A request the settings page turns into a message. */
export class GeoRunError extends Error {
  override name = 'GeoRunError';
  readonly code: GeoRunProblem;
  constructor(code: GeoRunProblem) {
    super(code);
    this.code = code;
  }
}

/** Runs that stopped making progress are closed as interrupted. */
async function endStale(tx: Executor, now = new Date()): Promise<void> {
  await tx
    .update(r)
    .set({ status: 'failed', error: 'interrupted', finishedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(active(), lt(r.updatedAt, stale(now))));
}

export interface Readiness {
  /** Engines that passed their test. */
  engines: GeoEngineKey[];
  /** Enabled questions. */
  prompts: number;
  limitMicros: number | null;
  /** The first thing that keeps monitoring from running; null when it can. */
  problem: Exclude<GeoRunProblem, 'run_pending'> | null;
}

/**
 * Whether monitoring could run now, read without touching a key. The month has room while the
 * cheapest tested engine's reservation for one question still fits under the limit.
 */
export async function geoReadiness(db: Executor, now = new Date()): Promise<Readiness> {
  const stored = await storedGeo(db);
  const engines = await testedEngines(db);
  const cheapest = Math.min(...engines.map((key) => geoCeilingMicros(stored.engines[key]!.prices)));
  const [{ total } = { total: 0 }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(schema.geoPrompts)
    .where(eq(schema.geoPrompts.enabled, true));
  const limit = limitMicros((await instanceSettings(db)).insights);
  let problem: Readiness['problem'] = null;
  if (engines.length === 0) problem = 'no_engine';
  else if (total === 0) problem = 'no_prompts';
  else if (limit === null) problem = 'no_limit';
  else if (!(await fits(db, monthOf(now), cheapest, limit))) problem = 'limit_reached';
  return { engines, prompts: total, limitMicros: limit, problem };
}

/**
 * "Monitor now" of the settings page: audited; refused with the reason while monitoring
 * cannot run or a run waits or works already.
 */
export async function requestGeoRun(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  actor: Actor,
  now = new Date(),
): Promise<string> {
  const id = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${RUN_LOCK}))`);
    const [running] = await tx
      .select({ id: r.id })
      .from(r)
      .where(and(active(), fresh(now)))
      .limit(1);
    if (running) throw new GeoRunError('run_pending');
    const ready = await geoReadiness(tx, now);
    if (ready.problem) throw new GeoRunError(ready.problem);
    await endStale(tx, now);
    const [created] = await tx
      .insert(r)
      .values({ source: 'manual', requestedBy: actor.id })
      .returning({ id: r.id });
    await audit(tx, {
      action: 'insights.geo_run',
      actorId: actor.id,
      targetType: 'geo_run',
      targetId: created!.id,
      details: { engines: ready.engines, prompts: ready.prompts },
      ip: actor.ip,
    });
    return created!.id;
  });
  // After the commit, so the job finds its row. Should this fail, the row counts as
  // interrupted after GEO_RUN_STALE_MS and a new run can start.
  await jobs.send('geo-monitor', { runId: id });
  return id;
}

/** When the latest run that asked anything started; null when none has. */
async function lastAskedAt(db: Executor): Promise<Date | null> {
  const [row] = await db
    .select({ startedAt: r.startedAt })
    .from(r)
    .where(and(isNotNull(r.startedAt), sql`${r.answered} + ${r.failed} > 0`))
    .orderBy(desc(r.startedAt))
    .limit(1);
  return row?.startedAt ?? null;
}

/** Whether the frequency asks for a run now: the interval since the latest one is over. */
export async function geoRunDue(db: Executor, now = new Date()): Promise<boolean> {
  const { insights } = await instanceSettings(db);
  const last = await lastAskedAt(db);
  if (last === null) return true;
  const interval = MONITORING_DAYS[insights.monitoring.frequency] * DAY_MS;
  return now.getTime() - last.getTime() >= interval - DUE_SLACK_MS;
}

export interface GeoRunContext {
  db: Database;
  encryptionKey: Buffer;
  endpoints: GeoEndpoints;
  fetch?: typeof fetch;
  now?: () => Date;
  /** The adapters; tests put their own in. */
  adapters?: Record<GeoEngineKey, GeoEngine>;
  /** The pause before a second try; tests make it nothing. */
  wait?: (ms: number) => Promise<void>;
}

export type GeoRunResult =
  | { status: 'skipped'; reason: 'not_due' | 'run_pending' | Readiness['problem'] }
  | {
      status: 'done' | 'stopped' | 'failed';
      id: string;
      answered: number;
      failed: number;
      skipped: number;
      costMicros: number;
      error: string | null;
    };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What an attempt is estimated to have cost, in millionths of a US dollar. */
function costOf(engine: ActiveEngine, result: GeoAskResult): number {
  const usage: GeoUsage | undefined = result.ok ? result.answer.usage : result.usage;
  if (usage) {
    return usage.costUsd !== null
      ? Math.ceil(usage.costUsd * 1_000_000)
      : geoCostMicros(engine.prices, usage);
  }
  // No answer in time: the engine may have done the work and billed it. Count the whole
  // reservation rather than nothing.
  if (!result.ok && result.error === 'timeout') return engine.ceilingMicros;
  // Refused, or never reached: not billed.
  return 0;
}

/**
 * Runs one monitoring: the one a job names (an admin asked for it), or — for the daily job,
 * which names none — a new one when the frequency says it is due. `skipped` when there is
 * nothing to do. Never throws for what an engine does; the run's row tells how it went.
 */
export async function runGeoMonitor(
  ctx: GeoRunContext,
  data: { runId?: string },
): Promise<GeoRunResult> {
  const { db } = ctx;
  const clock = ctx.now ?? (() => new Date());
  const startedAt = clock();
  let runId: string;

  if (data.runId) {
    runId = data.runId;
    const [row] = await db.select({ status: r.status }).from(r).where(eq(r.id, runId));
    if (!row || row.status !== 'queued') return { status: 'skipped', reason: 'run_pending' };
  } else {
    const created = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${RUN_LOCK}))`);
      const [running] = await tx
        .select({ id: r.id })
        .from(r)
        .where(and(active(), fresh(startedAt)))
        .limit(1);
      if (running) return { reason: 'run_pending' as const };
      const ready = await geoReadiness(tx, startedAt);
      if (ready.problem) return { reason: ready.problem };
      if (!(await geoRunDue(tx, startedAt))) return { reason: 'not_due' as const };
      await endStale(tx, startedAt);
      const [row] = await tx.insert(r).values({ source: 'schedule' }).returning({ id: r.id });
      return row!.id;
    });
    if (typeof created !== 'string') return { status: 'skipped', reason: created.reason };
    runId = created;
  }

  const finish = async (
    status: 'done' | 'stopped' | 'failed',
    error: string | null,
    counts: { answered: number; failed: number; skipped: number; costMicros: number },
  ): Promise<GeoRunResult> => {
    await db
      .update(r)
      .set({ status, error, ...counts, finishedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(r.id, runId));
    log(status === 'done' ? 'info' : 'warn', 'citation monitoring finished', {
      run: runId,
      status,
      error,
      ...counts,
    });
    return { status, id: runId, error, ...counts };
  };
  const nothing = { answered: 0, failed: 0, skipped: 0, costMicros: 0 };

  try {
    const settings = await instanceSettings(db);
    const limit = limitMicros(settings.insights);
    const [engines, prompts] = await Promise.all([
      activeEngines(db, ctx.encryptionKey),
      enabledPrompts(db),
    ]);
    // What was true when the run was asked for may have changed since.
    if (engines.length === 0) return await finish('failed', 'no_engine', nothing);
    if (prompts.length === 0) return await finish('failed', 'no_prompts', nothing);
    if (limit === null) return await finish('failed', 'no_limit', nothing);

    // Only one run works at a time: what is still reserved was left by one that broke off.
    await dropReservations(db);
    const planned = engines.length * prompts.length;
    const claimed = await db
      .update(r)
      .set({ status: 'running', planned, startedAt, updatedAt: sql`now()` })
      .where(and(eq(r.id, runId), eq(r.status, 'queued')))
      .returning({ id: r.id });
    // Another job took this run already.
    if (claimed.length === 0) return { status: 'skipped', reason: 'run_pending' };

    const judge = {
      brandTerms: settings.site.brandTerms,
      competitors: settings.insights.competitors,
      siteUrl: settings.frontend.baseUrl,
    };
    const country = settings.insights.defaultCountry;
    const counts = { ...nothing };
    /** Set by the first reservation that does not fit: every engine stops asking. */
    let overLimit = false;

    const askOnce = async (engine: ActiveEngine, prompt: Prompt): Promise<GeoAskResult> => {
      try {
        return await (ctx.adapters ?? GEO_ENGINE_ADAPTERS)[engine.key].ask(
          { apiKey: engine.apiKey, endpoint: ctx.endpoints[engine.key], fetch: ctx.fetch },
          { text: prompt.text, model: engine.model, country },
        );
      } catch {
        // An adapter does not throw; should one, the question counts as answered wrongly.
        return { ok: false, error: 'invalid_response' };
      }
    };

    const one = async (engine: ActiveEngine, prompt: Prompt): Promise<GeoError | null> => {
      const month = monthOf(clock());
      if (!(await reserve(db, month, engine.ceilingMicros, limit))) {
        overLimit = true;
        counts.skipped += 1;
        return null;
      }
      let result: GeoAskResult;
      let costMicros = 0;
      try {
        result = await askOnce(engine, prompt);
        costMicros = costOf(engine, result);
        if (!result.ok && GEO_RETRY_ERRORS.has(result.error)) {
          await (ctx.wait ?? sleep)(RETRY_WAIT_MS);
          result = await askOnce(engine, prompt);
          costMicros += costOf(engine, result);
        }
      } finally {
        // Whatever happens, the reservation goes and what was spent is counted.
        await settle(db, month, engine.ceilingMicros, costMicros);
      }
      const usage = result.ok ? result.answer.usage : result.usage;
      const verdict = result.ok
        ? judgeAnswer(result.answer.text, result.answer.citations, judge)
        : null;
      await db.insert(schema.geoResults).values({
        runId,
        promptId: prompt.id,
        prompt: prompt.text,
        engine: engine.key,
        model: engine.model,
        error: result.ok ? null : result.error,
        mentioned: verdict?.mentioned ?? false,
        cited: verdict?.cited ?? false,
        competitors: verdict?.competitors ?? [],
        citations: verdict?.citations ?? null,
        answer: result.ok ? result.answer.text.slice(0, GEO_LIMITS.answerLength) : null,
        searches: usage?.searches ?? 0,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        costMicros,
        askedAt: clock(),
      });
      counts.costMicros += costMicros;
      if (result.ok) counts.answered += 1;
      else counts.failed += 1;
      await db
        .update(r)
        .set({ ...counts, updatedAt: sql`now()` })
        .where(eq(r.id, runId));
      return result.ok ? null : result.error;
    };

    await Promise.all(
      engines.map(async (engine) => {
        let givenUp = false;
        for (const prompt of prompts) {
          if (overLimit || givenUp) {
            counts.skipped += 1;
            continue;
          }
          const error = await one(engine, prompt);
          // The next question would meet the same refusal: leave this engine for this run.
          if (error && GEO_FINAL_ERRORS.has(error)) givenUp = true;
        }
      }),
    );

    if (overLimit) return await finish('stopped', 'cost_limit', counts);
    if (counts.answered === 0) return await finish('failed', 'no_answers', counts);
    return await finish('done', null, counts);
  } catch (error) {
    await db
      .update(r)
      .set({
        status: 'failed',
        error: 'unexpected',
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(r.id, runId), active()));
    throw error;
  }
}

export interface GeoRunState {
  id: string;
  status: schema.GeoRunStatus;
  source: schema.GeoRunSource;
  planned: number;
  answered: number;
  failed: number;
  skipped: number;
  costMicros: number;
  error: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

const state = {
  id: r.id,
  status: r.status,
  source: r.source,
  planned: r.planned,
  answered: r.answered,
  failed: r.failed,
  skipped: r.skipped,
  costMicros: r.costMicros,
  error: r.error,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
};

/** The run that waits or works right now, if any. */
export async function currentGeoRun(db: Executor, now = new Date()): Promise<GeoRunState | null> {
  const [row] = await db
    .select(state)
    .from(r)
    .where(and(active(), fresh(now)))
    .orderBy(desc(r.createdAt))
    .limit(1);
  return row ?? null;
}

/** The latest run that ended, however it went; a stale one counts as interrupted. */
export async function latestGeoRun(db: Executor, now = new Date()): Promise<GeoRunState | null> {
  const [row] = await db
    .select(state)
    .from(r)
    .where(or(isNotNull(r.finishedAt), and(active(), lt(r.updatedAt, stale(now)))))
    .orderBy(desc(r.createdAt))
    .limit(1);
  if (!row) return null;
  return row.finishedAt === null ? { ...row, status: 'failed', error: 'interrupted' } : row;
}

/**
 * The daily clean-up (chapter 14): answers' text and links go after 90 days, whole runs after
 * 490, also while the module is off.
 */
export async function cleanupGeoData(
  db: Database,
  now = new Date(),
): Promise<{ geoAnswers: number; geoRuns: number }> {
  const results = schema.geoResults;
  const cleared = await db
    .update(results)
    .set({ answer: null, citations: null })
    .where(
      and(
        lt(results.askedAt, new Date(now.getTime() - GEO_LIMITS.answerKeepDays * DAY_MS)),
        or(isNotNull(results.answer), isNotNull(results.citations)),
      ),
    )
    .returning({ id: results.id });
  const removed = await db
    .delete(r)
    .where(lt(r.createdAt, new Date(now.getTime() - GEO_LIMITS.keepDays * DAY_MS)))
    .returning({ id: r.id });
  return { geoAnswers: cleared.length, geoRuns: removed.length };
}

/** The stable key of citation monitoring among the data sources. */
export const GEO_SOURCE = 'citations';

/**
 * Citation monitoring in the "数据源同步" check: listed once an engine passed its test and a
 * limit is set. A run that failed or stopped at the limit warns; so does no finished run for
 * one interval and three days more.
 */
export const citationsSource: DataSource = {
  key: GEO_SOURCE,
  lateAfterMs: (MONITORING_DAYS.weekly + GEO_LIMITS.lateSlackDays) * DAY_MS,
  async state(db) {
    const stored = await storedGeo(db);
    const { insights } = await instanceSettings(db);
    if ((await testedEngines(db)).length === 0 || limitMicros(insights) === null) return null;
    const latest = await latestGeoRun(db);
    const [done] = await db
      .select({ finishedAt: r.finishedAt })
      .from(r)
      .where(eq(r.status, 'done'))
      .orderBy(desc(r.finishedAt))
      .limit(1);
    return {
      configuredAt: new Date(stored.configuredAt ?? 0),
      lastSuccessAt: done?.finishedAt ?? null,
      lastAttemptAt: latest?.finishedAt ?? null,
      error: latest && latest.status !== 'done' ? (latest.error ?? 'failed') : null,
      lateAfterMs:
        (MONITORING_DAYS[insights.monitoring.frequency] + GEO_LIMITS.lateSlackDays) * DAY_MS,
    };
  },
};
