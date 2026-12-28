// What the citation panel and the question library show (docs/spec/README.md chapter 14;
// docs/adr/0060). Everything is read from the local tables a run fills; a page that opens
// never asks an engine.
import { schema, type Database } from '@bluepax/db';
import type { InsightsRange, MonitoringFrequency } from '@bluepax/presets';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { GEO_ENGINES, GEO_LIMITS, isGeoEngine, type GeoEngineKey } from '#lib/insights.ts';
import { instanceSettings } from '../../instance.ts';
import { getPrompt, listPrompts, type Prompt } from './geo-prompts.ts';
import {
  currentGeoRun,
  geoReadiness,
  latestGeoRun,
  type GeoRunState,
  type Readiness,
} from './geo-run.ts';
import { monthOf, monthSpend } from './geo-spend.ts';

const runs = schema.geoRuns;
const results = schema.geoResults;
const DAY_MS = 86_400_000;

const count = (condition?: ReturnType<typeof sql>) =>
  condition ? sql<number>`count(*) filter (where ${condition})::int` : sql<number>`count(*)::int`;
const rate = (part: number, whole: number) => (whole === 0 ? null : part / whole);

/** How the questions of one engine went. Rates are shares of the questions that got an answer. */
export interface EngineTotals {
  engine: GeoEngineKey;
  asked: number;
  failed: number;
  answered: number;
  mentioned: number;
  cited: number;
  mentionRate: number | null;
  citeRate: number | null;
}

/** One run in the trend: per engine the share of answers that mention and that cite. */
export interface RunPoint {
  id: string;
  startedAt: Date;
  engines: Partial<Record<GeoEngineKey, { mentionRate: number | null; citeRate: number | null }>>;
}

/** The latest result of a question at one engine. */
export interface LatestResult {
  engine: GeoEngineKey;
  askedAt: Date;
  error: string | null;
  mentioned: boolean;
  cited: boolean;
}

export interface PromptStanding extends Prompt {
  latest: LatestResult[];
}

export interface Ranked {
  name: string;
  /** Answers that mention the competitor, or that cite the domain. */
  answers: number;
}

/**
 * A run as the panel shows it: without what it cost. Whoever may view the dashboards reads
 * this, and the money is for those who manage them (chapter 14) — they find a run's cost on
 * the settings page.
 */
export type RunView = Omit<GeoRunState, 'costMicros'>;

function runView(run: GeoRunState | null): RunView | null {
  if (!run) return null;
  const view: Partial<GeoRunState> = { ...run };
  delete view.costMicros;
  return view as RunView;
}

export interface CitationReport {
  days: InsightsRange;
  /** Engines that passed their test. */
  engines: GeoEngineKey[];
  /** Engines with a result in the range, in the fixed order. */
  seen: GeoEngineKey[];
  frequency: MonitoringFrequency;
  /** What keeps monitoring from running; null when it can. */
  problem: Readiness['problem'];
  running: RunView | null;
  latest: RunView | null;
  trend: RunPoint[];
  totals: EngineTotals[];
  prompts: PromptStanding[];
  competitors: Ranked[];
  domains: Ranked[];
  /** This month's estimate and the limit, in millionths of a US dollar: managers only. */
  cost: { month: string; spentMicros: number; limitMicros: number | null } | null;
}

/** The latest result of every question in the library at every engine. */
async function latestResults(db: Database): Promise<Map<string, LatestResult[]>> {
  const rows = await db
    .selectDistinctOn([results.promptId, results.engine], {
      promptId: results.promptId,
      engine: results.engine,
      askedAt: results.askedAt,
      error: results.error,
      mentioned: results.mentioned,
      cited: results.cited,
    })
    .from(results)
    .where(isNotNull(results.promptId))
    .orderBy(results.promptId, results.engine, desc(results.askedAt));
  const byPrompt = new Map<string, LatestResult[]>();
  for (const row of rows) {
    if (row.promptId === null || !isGeoEngine(row.engine)) continue;
    const list = byPrompt.get(row.promptId) ?? [];
    list.push({
      engine: row.engine,
      askedAt: row.askedAt,
      error: row.error,
      mentioned: row.mentioned,
      cited: row.cited,
    });
    byPrompt.set(row.promptId, list);
  }
  for (const list of byPrompt.values()) {
    list.sort((a, b) => GEO_ENGINES.indexOf(a.engine) - GEO_ENGINES.indexOf(b.engine));
  }
  return byPrompt;
}

/** The library with each question's latest results. */
export async function promptStandings(db: Database): Promise<PromptStanding[]> {
  const [prompts, latest] = await Promise.all([listPrompts(db), latestResults(db)]);
  return prompts.map((prompt) => ({ ...prompt, latest: latest.get(prompt.id) ?? [] }));
}

/**
 * The citation panel over the last `days` days (today included, counted in UTC like the
 * month of the cost limit). `manage` adds what only those who manage the dashboards see.
 */
export async function citationReport(
  db: Database,
  options: { days: InsightsRange; manage: boolean; now?: Date },
): Promise<CitationReport> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - options.days * DAY_MS);
  const inRange = gte(results.askedAt, since);
  const answered = isNull(results.error);

  const perRun = await db
    .select({
      runId: results.runId,
      startedAt: runs.startedAt,
      engine: results.engine,
      asked: count(),
      answered: count(sql`${results.error} is null`),
      mentioned: count(sql`${results.error} is null and ${results.mentioned}`),
      cited: count(sql`${results.error} is null and ${results.cited}`),
    })
    .from(results)
    .innerJoin(runs, eq(runs.id, results.runId))
    .where(and(inRange, isNotNull(runs.startedAt)))
    .groupBy(results.runId, runs.startedAt, results.engine)
    .orderBy(asc(runs.startedAt));

  const points = new Map<string, RunPoint>();
  const totals = new Map<GeoEngineKey, EngineTotals>();
  for (const row of perRun) {
    if (!isGeoEngine(row.engine) || row.startedAt === null) continue;
    const point = points.get(row.runId) ?? { id: row.runId, startedAt: row.startedAt, engines: {} };
    point.engines[row.engine] = {
      mentionRate: rate(row.mentioned, row.answered),
      citeRate: rate(row.cited, row.answered),
    };
    points.set(row.runId, point);
    const sum = totals.get(row.engine) ?? {
      engine: row.engine,
      asked: 0,
      failed: 0,
      answered: 0,
      mentioned: 0,
      cited: 0,
      mentionRate: null,
      citeRate: null,
    };
    sum.asked += row.asked;
    sum.answered += row.answered;
    sum.failed += row.asked - row.answered;
    sum.mentioned += row.mentioned;
    sum.cited += row.cited;
    totals.set(row.engine, sum);
  }
  const seen = GEO_ENGINES.filter((engine) => totals.has(engine));

  const competitor = sql<string>`c.name`;
  const competitors = await db
    .select({ name: competitor, answers: count() })
    .from(
      sql`${results} cross join lateral jsonb_array_elements_text(${results.competitors}) as c(name)`,
    )
    .where(and(inRange, answered))
    .groupBy(competitor)
    .orderBy(desc(count()), competitor)
    .limit(GEO_LIMITS.listed);

  // A domain counts once per answer, however many of its pages the answer links.
  const host = sql<string>`h.host`;
  const domains = await db
    .select({ name: host, answers: count() })
    .from(
      sql`${results} cross join lateral (select distinct l ->> 'host' as host from jsonb_array_elements(${results.citations}) as l) as h`,
    )
    .where(and(inRange, answered, isNotNull(results.citations)))
    .groupBy(host)
    .orderBy(desc(count()), host)
    .limit(GEO_LIMITS.listed);

  const [ready, running, latest, prompts, settings] = await Promise.all([
    geoReadiness(db, now),
    currentGeoRun(db, now),
    latestGeoRun(db, now),
    promptStandings(db),
    instanceSettings(db),
  ]);
  const month = monthOf(now);
  return {
    days: options.days,
    engines: ready.engines,
    seen,
    frequency: settings.insights.monitoring.frequency,
    problem: ready.problem,
    running: runView(running),
    latest: runView(latest),
    trend: [...points.values()].slice(-GEO_LIMITS.chartRuns),
    totals: seen.map((engine) => {
      const sum = totals.get(engine)!;
      return {
        ...sum,
        mentionRate: rate(sum.mentioned, sum.answered),
        citeRate: rate(sum.cited, sum.answered),
      };
    }),
    prompts,
    competitors,
    domains,
    cost: options.manage
      ? {
          month,
          spentMicros: (await monthSpend(db, month)).spentMicros,
          limitMicros: ready.limitMicros,
        }
      : null,
  };
}

/** One stored answer, as the question's own page shows it. */
export interface PromptResult {
  id: number;
  engine: GeoEngineKey;
  model: string;
  askedAt: Date;
  error: string | null;
  mentioned: boolean;
  cited: boolean;
  competitors: string[];
  /** Null once the answer is older than 90 days: the text and the links are gone by then. */
  answer: string | null;
  citations: schema.GeoCitation[] | null;
}

export interface PromptDetail {
  prompt: Prompt;
  /** Per engine its latest results, newest first, at most `GEO_LIMITS.history` each. */
  engines: { engine: GeoEngineKey; results: PromptResult[] }[];
}

export async function promptDetail(db: Database, id: string): Promise<PromptDetail | null> {
  const prompt = await getPrompt(db, id);
  if (!prompt) return null;
  const engines: PromptDetail['engines'] = [];
  for (const engine of GEO_ENGINES) {
    const rows = await db
      .select({
        id: results.id,
        model: results.model,
        askedAt: results.askedAt,
        error: results.error,
        mentioned: results.mentioned,
        cited: results.cited,
        competitors: results.competitors,
        answer: results.answer,
        citations: results.citations,
      })
      .from(results)
      .where(and(eq(results.promptId, id), inArray(results.engine, [engine])))
      .orderBy(desc(results.askedAt))
      .limit(GEO_LIMITS.history);
    if (rows.length > 0) {
      engines.push({ engine, results: rows.map((row) => ({ ...row, engine })) });
    }
  }
  return { prompt, engines };
}
