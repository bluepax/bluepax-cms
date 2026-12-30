// The one way a model is called (docs/spec/README.md chapter 14, "AI 供应商": 调用与费用;
// docs/adr/0074). Writing, translation and the connection test all come through `aiComplete`:
// it picks the provider and model (the task's default unless the caller names one), sets the
// call's highest possible cost aside against the monthly limit, asks the provider, records
// the call — purpose, who, provider, model, tokens, estimated cost, outcome, duration; never
// what was sent or answered — and books what it cost. With a limit set, a call that would
// take the month past it is refused before anything is sent. A model without a price is
// called all the same: its cost is unknown, so it is recorded as unpriced and the limit
// cannot hold it back. The cost is an estimate; the providers' invoices are what counts.
import { schema, type Database } from '@bluepax/db';
import { and, eq, lt, sql } from 'drizzle-orm';
import {
  AI_LIMITS,
  aiCostMicros,
  aiPricesOf,
  aiTokenCeiling,
  type AiError,
  type AiPurpose,
} from '#lib/ai.ts';
import { PROVIDER_RETRY_ERRORS, type ProviderError } from '../../provider-api.ts';
import { monthOf, spendLedger } from '../../spend-ledger.ts';
import { AI_ADAPTERS, type AiMessage, type AiReply, type AiUsage } from './adapters.ts';
import {
  aiProviderWithKey,
  readAiDefaults,
  type AiProviderSecrets,
  type AiServices,
} from './providers.ts';
import { aiLimitMicros, readAiConfig } from './settings.ts';

const calls = schema.aiCalls;
export const aiLedger = spendLedger(schema.aiSpend);

export interface AiCallInput {
  purpose: AiPurpose;
  /** Who started it; null for a job nobody is behind. */
  actorId: string | null;
  /** Instructions that come before the conversation. */
  system?: string;
  messages: readonly AiMessage[];
  /** Tokens the answer may run to; at most and by default `AI_LIMITS.maxOutputTokens`. */
  maxOutputTokens?: number;
  /** Another provider and model than the task's default; the connection test names its own. */
  target?: { providerId: string; model: string };
  timeoutMs?: number;
}

export type AiCallResult =
  | {
      ok: true;
      text: string;
      /** The answer was cut off at the token limit. */
      truncated: boolean;
      usage: AiUsage;
      /** The estimate in millionths of a US dollar; 0 when `priced` is false. */
      costMicros: number;
      priced: boolean;
      providerId: string;
      providerName: string;
      model: string;
      callId: string;
    }
  | { ok: false; error: AiError; callId?: string };

export interface AiCallOptions {
  now?: () => Date;
  /** How long to wait before the one retry; tests set 0. */
  retryDelayMs?: number;
  /** A provider the caller has loaded already (the connection test). */
  provider?: AiProviderSecrets;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calls that never finished — the process stopped in the middle — are closed as failed, and
 * what they had set aside counts as spent: the provider may have answered and billed it.
 */
export async function closeStaleAiCalls(db: Database, now: Date): Promise<number> {
  const stale = await db
    .update(calls)
    .set({ status: 'failed', error: 'timeout', costMicros: sql`${calls.reservedMicros}` })
    .where(
      and(
        eq(calls.status, 'running'),
        lt(calls.startedAt, new Date(now.getTime() - AI_LIMITS.staleMinutes * 60_000)),
      ),
    )
    .returning({ month: calls.month, reservedMicros: calls.reservedMicros });
  for (const call of stale) {
    await aiLedger.settle(db, call.month, call.reservedMicros, call.reservedMicros);
  }
  return stale.length;
}

/** Calls the model of a task, or the one named; see the file's first lines. Never throws. */
export async function aiComplete(
  db: Database,
  services: AiServices,
  input: AiCallInput,
  options: AiCallOptions = {},
): Promise<AiCallResult> {
  const now = options.now ?? (() => new Date());
  let target = input.target;
  if (!target && input.purpose !== 'test') {
    target = (await readAiDefaults(db))[input.purpose] ?? undefined;
  }
  if (!target) return { ok: false, error: 'not_configured' };
  const provider =
    options.provider ?? (await aiProviderWithKey(db, target.providerId, services.encryptionKey));
  if (provider === 'not_found') return { ok: false, error: 'not_configured' };
  if (provider === 'key_unreadable') return { ok: false, error: 'key_unreadable' };
  const model = provider.models.find((m) => m.id === target.model);
  if (!model) return { ok: false, error: 'not_configured' };
  // The connection test is how a provider becomes tested; everything else waits for it.
  if (input.purpose !== 'test' && provider.testedAt === null) {
    return { ok: false, error: 'provider_untested' };
  }

  const maxOutputTokens = Math.max(
    1,
    Math.min(
      Math.round(input.maxOutputTokens ?? AI_LIMITS.maxOutputTokens),
      AI_LIMITS.maxOutputTokens,
    ),
  );
  const prices = aiPricesOf(model);
  const started = now();
  const month = monthOf(started);
  const record = {
    month,
    startedAt: started,
    purpose: input.purpose,
    actorId: input.actorId,
    providerId: provider.id,
    providerName: provider.name,
    providerKind: provider.kind,
    model: model.id,
    priced: prices !== null,
  };

  let reserved = 0;
  if (prices) {
    await closeStaleAiCalls(db, started);
    reserved = aiCostMicros(prices, {
      inputTokens: aiTokenCeiling([input.system ?? '', ...input.messages.map((m) => m.content)]),
      outputTokens: maxOutputTokens,
    });
    const limit = aiLimitMicros(await readAiConfig(db));
    if (!(await aiLedger.reserve(db, month, reserved, limit))) {
      const [refused] = await db
        .insert(calls)
        .values({ ...record, status: 'failed', error: 'cost_limit', durationMs: 0 })
        .returning({ id: calls.id });
      return { ok: false, error: 'cost_limit', callId: refused!.id };
    }
  }
  const [row] = await db
    .insert(calls)
    .values({ ...record, reservedMicros: reserved })
    .returning({ id: calls.id });
  const callId = row!.id;

  const ask = async (): Promise<AiReply> => {
    try {
      return await AI_ADAPTERS[provider.kind].complete(
        {
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          transport: services.transport,
          timeoutMs: input.timeoutMs,
        },
        { model: model.id, system: input.system, messages: input.messages, maxOutputTokens },
      );
    } catch {
      return { ok: false, error: 'unreachable' };
    }
  };
  let reply = await ask();
  // Too many calls right now, or the provider is overloaded: nothing was billed, once more.
  if (!reply.ok && PROVIDER_RETRY_ERRORS.has(reply.error as ProviderError)) {
    await pause(options.retryDelayMs ?? 2000);
    reply = await ask();
  }

  const usage = reply.ok ? reply.usage : (reply.usage ?? { inputTokens: 0, outputTokens: 0 });
  // No answer in time: the provider may have worked on it and billed it, so all of it counts.
  const costMicros = !prices
    ? 0
    : !reply.ok && reply.error === 'timeout'
      ? reserved
      : aiCostMicros(prices, usage);
  if (prices) await aiLedger.settle(db, month, reserved, costMicros);
  await db
    .update(calls)
    .set({
      status: reply.ok ? 'ok' : 'failed',
      error: reply.ok ? null : reply.error,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costMicros,
      durationMs: Math.max(0, now().getTime() - started.getTime()),
    })
    .where(eq(calls.id, callId));
  if (!reply.ok) return { ok: false, error: reply.error, callId };
  return {
    ok: true,
    text: reply.text,
    truncated: reply.truncated,
    usage,
    costMicros,
    priced: prices !== null,
    providerId: provider.id,
    providerName: provider.name,
    model: model.id,
    callId,
  };
}

/**
 * The message the connection test sends when a provider has no list of models: as short as a
 * call can be. An answer that used tokens passes even when it holds no text — a model that
 * thinks first can spend the few tokens allowed on that.
 */
export async function aiPing(
  db: Database,
  services: AiServices,
  provider: AiProviderSecrets,
  actorId: string | null,
  options: AiCallOptions = {},
): Promise<{ ok: true } | { ok: false; error: AiError }> {
  const first = provider.models[0];
  if (!first) return { ok: false, error: 'not_configured' };
  const result = await aiComplete(
    db,
    services,
    {
      purpose: 'test',
      actorId,
      messages: [{ role: 'user', content: 'Reply with the single word: OK' }],
      maxOutputTokens: AI_LIMITS.testOutputTokens,
      target: { providerId: provider.id, model: first.id },
      timeoutMs: 60_000,
    },
    { ...options, provider },
  );
  if (result.ok) return { ok: true };
  if (result.error === 'no_answer' && result.callId) {
    const [call] = await db
      .select({ outputTokens: calls.outputTokens })
      .from(calls)
      .where(eq(calls.id, result.callId));
    if ((call?.outputTokens ?? 0) > 0) return { ok: true };
  }
  return { ok: false, error: result.error };
}

/** The daily clean-up: call records go after 90 days, also while the module is off. */
export async function cleanupAiCalls(db: Database, now = new Date()): Promise<number> {
  const removed = await db
    .delete(calls)
    .where(lt(calls.startedAt, new Date(now.getTime() - AI_LIMITS.callKeepDays * 86_400_000)))
    .returning({ id: calls.id });
  return removed.length;
}
