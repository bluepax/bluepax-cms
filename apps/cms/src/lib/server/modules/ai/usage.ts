// What AI writing and translation used (docs/spec/README.md chapter 14, "AI 供应商": 调用与费用;
// chapter 19, "健康检查": AI 供应商; docs/adr/0074): this month's estimated cost against the
// limit, the totals per model, the call records, and the module's check in the system status.
import type { AiProvidersCheck } from '@bluepax/cms-client/manage';
import { schema, type Database } from '@bluepax/db';
import { and, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { AI_LIMITS, AI_TASKS, type AiPurpose } from '#lib/ai.ts';
import { monthOf } from '../../spend-ledger.ts';
import { aiLedger } from './calls.ts';
import { readAiDefaults } from './providers.ts';
import { aiLimitMicros, readAiConfig } from './settings.ts';

const calls = schema.aiCalls;

export interface AiModelUsage {
  providerName: string;
  model: string;
  calls: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  /** False: the model has no price, so its cost is unknown. */
  priced: boolean;
}

export interface AiCallRecord {
  id: string;
  startedAt: string;
  purpose: AiPurpose;
  actor: string | null;
  providerName: string;
  model: string;
  status: 'running' | 'ok' | 'failed';
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  priced: boolean;
  durationMs: number | null;
}

export interface AiUsageReport {
  month: string;
  /** Spent and still set aside by calls at work, in millionths of a US dollar. */
  spentMicros: number;
  reservedMicros: number;
  limitMicros: number | null;
  /** The limit is reached: the next priced call would be refused. */
  capped: boolean;
  models: AiModelUsage[];
  calls: AiCallRecord[];
  /** Whether there are older records than the ones listed. */
  more: boolean;
}

const reached = (spend: { spentMicros: number; reservedMicros: number }, limit: number | null) =>
  limit !== null && spend.spentMicros + spend.reservedMicros >= limit;

export async function aiUsageReport(db: Database, now = new Date()): Promise<AiUsageReport> {
  const month = monthOf(now);
  const [spend, config, models, records] = await Promise.all([
    aiLedger.monthSpend(db, month),
    readAiConfig(db),
    db
      .select({
        providerName: calls.providerName,
        model: calls.model,
        calls: sql<number>`count(*)::int`,
        failed: sql<number>`(count(*) filter (where ${calls.status} = 'failed'))::int`,
        inputTokens: sql<number>`coalesce(sum(${calls.inputTokens}), 0)::float8`,
        outputTokens: sql<number>`coalesce(sum(${calls.outputTokens}), 0)::float8`,
        costMicros: sql<number>`coalesce(sum(${calls.costMicros}), 0)::float8`,
        priced: sql<boolean>`bool_and(${calls.priced})`,
      })
      .from(calls)
      .where(eq(calls.month, month))
      .groupBy(calls.providerName, calls.model)
      .orderBy(desc(sql`sum(${calls.costMicros})`), calls.providerName, calls.model),
    db
      .select({
        id: calls.id,
        startedAt: calls.startedAt,
        purpose: calls.purpose,
        actor: schema.users.displayName,
        providerName: calls.providerName,
        model: calls.model,
        status: calls.status,
        error: calls.error,
        inputTokens: calls.inputTokens,
        outputTokens: calls.outputTokens,
        costMicros: calls.costMicros,
        priced: calls.priced,
        durationMs: calls.durationMs,
      })
      .from(calls)
      .leftJoin(schema.users, eq(schema.users.id, calls.actorId))
      .orderBy(desc(calls.startedAt), desc(calls.id))
      .limit(AI_LIMITS.callsListed + 1),
  ]);
  const limitMicros = aiLimitMicros(config);
  return {
    month,
    spentMicros: spend.spentMicros,
    reservedMicros: spend.reservedMicros,
    limitMicros,
    capped: reached(spend, limitMicros),
    models,
    calls: records
      .slice(0, AI_LIMITS.callsListed)
      .map((record) => ({ ...record, startedAt: record.startedAt.toISOString() })),
    more: records.length > AI_LIMITS.callsListed,
  };
}

/** Failures that say the key, the credit or the permission is the trouble. */
const REFUSALS = ['auth_failed', 'billing', 'permission_denied'];

/**
 * The "AI 供应商" check, only asked while the ai module is active: `ok` with `not_configured`
 * while there is no provider (not setting one up is a choice, not a fault); `warn` when the
 * default provider of writing or translation has not passed its test, when the latest call to
 * one of them was refused for its key, credit or permission, or when this month's cost has
 * reached the limit. Never `fail`: the rest of the CMS does not depend on it.
 */
export async function aiProvidersCheck(db: Database, now: Date): Promise<AiProvidersCheck> {
  const [providers, defaults, spend, config] = await Promise.all([
    db
      .select({ id: schema.aiProviders.id, testedAt: schema.aiProviders.testedAt })
      .from(schema.aiProviders),
    readAiDefaults(db),
    aiLedger.monthSpend(db, monthOf(now)),
    readAiConfig(db),
  ]);
  const limitMicros = aiLimitMicros(config);
  const values = {
    providers: providers.length,
    defaults: { writing: defaults.writing !== null, translation: defaults.translation !== null },
    spentUsd: Math.ceil((spend.spentMicros + spend.reservedMicros) / 10_000) / 100,
    limitUsd: config.monthlyLimit,
  };
  if (providers.length === 0) return { status: 'ok', reasons: ['not_configured'], ...values };
  const chosen = [...new Set(AI_TASKS.flatMap((task) => defaults[task]?.providerId ?? []))];
  const reasons: AiProvidersCheck['reasons'] = [];
  if (chosen.some((id) => (providers.find((p) => p.id === id)?.testedAt ?? null) === null)) {
    reasons.push('default_untested');
  }
  for (const id of chosen) {
    const [latest] = await db
      .select({ error: calls.error })
      .from(calls)
      .where(
        and(
          eq(calls.providerId, id),
          ne(calls.status, 'running'),
          // The limit's own refusal says nothing about the provider. A call that went well
          // has no error at all.
          or(isNull(calls.error), ne(calls.error, 'cost_limit')),
        ),
      )
      .orderBy(desc(calls.startedAt))
      .limit(1);
    if (latest?.error && REFUSALS.includes(latest.error)) {
      reasons.push('default_refused');
      break;
    }
  }
  if (reached(spend, limitMicros)) reasons.push('cost_limit');
  return { status: reasons.length > 0 ? 'warn' : 'ok', reasons, ...values };
}
