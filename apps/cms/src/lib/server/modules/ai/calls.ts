// The one way a model is called (docs/spec/README.md chapter 14, "AI 供应商": 调用与费用;
// docs/adr/0074). Writing, translation and the connection test all come through `aiComplete`:
// it picks the provider and model (the task's default unless the caller names one), sets the
// call's highest possible cost aside against the monthly limit, asks the provider, records
// the call — purpose, who, provider, model, tokens, estimated cost, outcome, duration; never
// what was sent or answered — and books what it cost. With a limit set, a call that would
// take the month past it is refused before anything is sent. A model without a price is
// called all the same: its cost is unknown, so it is recorded as unpriced and the limit
// cannot hold it back. The cost is an estimate; the providers' invoices are what counts.
// Where a priced model's answer names no usage, the tokens are estimated from the texts, and
// a call that failed after it was sent counts in full, as a timeout does (docs/adr/0081).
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

/** The texts a call sends, as the reservation counts them. */
const promptOf = (input: AiCallInput) => [
  input.system ?? '',
  ...input.messages.map((m) => m.content),
];

/**
 * The tokens of an answer whose usage the provider left out or gave as zero — some
 * OpenAI-compatible gateways do (docs/adr/0081). They are estimated the way the reservation
 * estimates: the input from the prompt, the output from the answer's text at one token per
 * UTF-8 byte, at most what the call was allowed. So the estimate never passes what was set
 * aside. Each side is only estimated where the provider named nothing.
 */
function usageOr(
  usage: AiUsage,
  input: AiCallInput,
  answer: string,
  maxOutputTokens: number,
): AiUsage {
  return {
    inputTokens: usage.inputTokens > 0 ? usage.inputTokens : aiTokenCeiling(promptOf(input)),
    outputTokens:
      usage.outputTokens > 0
        ? usage.outputTokens
        : Math.min(new TextEncoder().encode(answer).length, maxOutputTokens),
  };
}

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
  try {
    return await complete(db, services, input, options);
  } catch {
    // The database failed before anything was sent (docs/adr/0081): nothing is set aside,
    // and the caller is told to try later.
    return { ok: false, error: 'unavailable' };
  }
}

async function complete(
  db: Database,
  services: AiServices,
  input: AiCallInput,
  options: AiCallOptions,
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
  let limit: number | null = null;
  if (prices) {
    await closeStaleAiCalls(db, started);
    reserved = aiCostMicros(prices, {
      inputTokens: aiTokenCeiling(promptOf(input)),
      outputTokens: maxOutputTokens,
    });
    limit = aiLimitMicros(await readAiConfig(db));
  }
  // One transaction (docs/adr/0081): there is no reservation without the record that will
  // close it, whether the process stops between the two or the record cannot be written.
  const opened = await db.transaction(async (tx) => {
    if (prices && !(await aiLedger.reserve(tx, month, reserved, limit))) {
      const [refused] = await tx
        .insert(calls)
        .values({ ...record, status: 'failed', error: 'cost_limit', durationMs: 0 })
        .returning({ id: calls.id });
      return { refused: true, id: refused!.id };
    }
    const [row] = await tx
      .insert(calls)
      .values({ ...record, reservedMicros: reserved })
      .returning({ id: calls.id });
    return { refused: false, id: row!.id };
  });
  if (opened.refused) return { ok: false, error: 'cost_limit', callId: opened.id };
  const callId = opened.id;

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

  // An answer came (a failure with `usage` is one as well): what it does not say about its
  // tokens is estimated for a priced model, so that it is not booked as free (docs/adr/0081).
  const told = reply.usage;
  const usage = !told
    ? { inputTokens: 0, outputTokens: 0 }
    : prices
      ? usageOr(told, input, reply.ok ? reply.text : '', maxOutputTokens)
      : told;
  // No answer in time, or one that broke off or cannot be read after the request was sent:
  // the provider may have worked on it and billed it, so all of it counts. An estimate never
  // counts for more than was set aside; what the provider itself reports counts as it is.
  const estimated = told !== undefined && (told.inputTokens <= 0 || told.outputTokens <= 0);
  const priced = prices ? aiCostMicros(prices, usage) : 0;
  const costMicros = !prices
    ? 0
    : !reply.ok && (reply.error === 'timeout' || reply.billable === true)
      ? reserved
      : estimated
        ? Math.min(priced, reserved)
        : priced;
  try {
    await db.transaction(async (tx) => {
      if (prices) await aiLedger.settle(tx, month, reserved, costMicros);
      await tx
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
    });
  } catch {
    // The answer is there and paid for; that the books could not be closed must not lose it.
    // The record stays "running" with its reservation until `closeStaleAiCalls` counts it in
    // full (docs/adr/0081).
  }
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

/**
 * The daily clean-up: call records go after 90 days, also while the module is off. Calls
 * that never finished are closed here as well — before a call only priced models look for
 * them, so those of unpriced models would stay "running" until they are removed
 * (docs/adr/0081).
 */
export async function cleanupAiCalls(db: Database, now = new Date()): Promise<number> {
  await closeStaleAiCalls(db, now);
  const removed = await db
    .delete(calls)
    .where(lt(calls.startedAt, new Date(now.getTime() - AI_LIMITS.callKeepDays * 86_400_000)))
    .returning({ id: calls.id });
  return removed.length;
}
