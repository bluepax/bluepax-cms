// The two interfaces a provider of AI writing and translation can speak (docs/spec/README.md
// chapter 14, "AI 供应商"; docs/adr/0074): the OpenAI-compatible Chat Completions API, which
// OpenAI, DeepSeek, Google's compatibility entry and most gateways and local servers offer,
// and Anthropic's Messages API. There is no SDK: each call is one HTTPS request. Unlike the
// monitoring engines, the address is one an admin entered, so every request goes through the
// checks for such addresses (security/outbound.ts): only public addresses, the connection
// pinned to the address that was checked, no redirects, a timeout and a size limit. Answers
// are read defensively. The request and answer formats are the ones each documentation
// described on 2026-12-30 (the ADR names the pages).
import type { AiProviderKind } from '#lib/ai.ts';
import {
  ANTHROPIC_VERSION,
  count,
  list,
  object,
  providerErrorOf,
  text,
  type Json,
  type ProviderError,
} from '../../provider-api.ts';
import { fetchChecked } from '../../security/outbound.ts';

const TIMEOUT_MS = 180_000;
/** The longest answer body that is read: far above any text the token limit allows. */
const MAX_BYTES = 8 * 1024 * 1024;

export interface AiMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiRequest {
  model: string;
  /** Instructions that come before the conversation. */
  system?: string;
  messages: readonly AiMessage[];
  maxOutputTokens: number;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
}

/** `refused`: the model declined. `address_not_allowed`: not a public HTTPS address. */
export type AiAdapterError = ProviderError | 'refused' | 'address_not_allowed';

export type AiReply =
  | {
      ok: true;
      text: string;
      usage: AiUsage;
      /** Cut off at the token limit. */ truncated: boolean;
    }
  /**
   * `usage` is set when the provider answered (and so billed) although nothing can be used.
   * `billable`: the request was sent and what came back is no refusal a provider leaves
   * unbilled — the answer broke off, is not JSON, is longer than is read, or holds no choice.
   * The provider may have done the work, so the call counts in full (docs/adr/0081). It is
   * not set where nothing can have been processed (no connection, an address that is not
   * allowed) or where the provider refused by status.
   */
  | { ok: false; error: AiAdapterError; usage?: AiUsage; billable?: boolean };

export type AiModelsReply =
  /** `complete` false: the list has more pages, so a model missing from it proves nothing. */
  | { ok: true; models: string[]; complete: boolean }
  /** `noList`: the provider has no such interface (or will not show it to this key). */
  | { ok: false; error: AiAdapterError; noList: boolean };

export interface AiHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
}

export type AiHttpReply =
  | { kind: 'ok'; body: Json }
  | { kind: 'http'; status: number; body: unknown }
  | { kind: 'failed'; error: 'timeout' | 'unreachable' | 'address_not_allowed' };

/** Sends one request; tests put their own in. */
export type AiTransport = (request: AiHttpRequest) => Promise<AiHttpReply>;

/**
 * The transport every real call uses. `localPrefix` (BLUEPAX_AI_ENDPOINT, development and
 * tests only) names the one address below which http and private addresses are let through.
 */
export function checkedTransport(localPrefix?: string): AiTransport {
  return async (request) => {
    const local = isUnder(request.url, localPrefix);
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return { kind: 'failed', error: 'address_not_allowed' };
    }
    if (!local && url.protocol !== 'https:') {
      return { kind: 'failed', error: 'address_not_allowed' };
    }
    const result = await fetchChecked(request.url, {
      method: request.method,
      allowPrivate: local,
      timeoutMs: request.timeoutMs,
      maxBytes: MAX_BYTES,
      headers: {
        accept: 'application/json',
        ...request.headers,
        ...(request.body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(request.body !== undefined && { body: JSON.stringify(request.body) }),
    });
    if (!result.ok) {
      if (result.error === 'timeout') return { kind: 'failed', error: 'timeout' };
      if (result.error === 'invalid_url' || result.error === 'address_not_allowed') {
        return { kind: 'failed', error: 'address_not_allowed' };
      }
      return { kind: 'failed', error: 'unreachable' };
    }
    const { status, body: raw, truncated } = result.response;
    let body: unknown = null;
    if (!truncated) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        body = null;
      }
    }
    if (status < 200 || status >= 300) return { kind: 'http', status, body };
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { kind: 'http', status: 0, body };
    }
    return { kind: 'ok', body: body as Json };
  };
}

/**
 * What BLUEPAX_AI_ENDPOINT counts for (docs/adr/0081). It lets http and private addresses
 * through and takes the place of the official addresses of imported engines, so a production
 * instance ignores it: a key must not go where a stray variable points. `testRun` is the one
 * exception — the end-to-end tests run the built CMS in production mode against a stand-in
 * and say so with BLUEPAX_INSIGHTS_SCHEDULES=off, a variable for tests only.
 */
export function aiEndpointFor(
  endpoint: string | undefined,
  mode: { production: boolean; testRun: boolean },
): string | undefined {
  if (!endpoint) return undefined;
  return mode.production && !mode.testRun ? undefined : endpoint;
}

/** Whether `url` is the address `prefix` or one below it. */
export function isUnder(url: string, prefix: string | undefined): boolean {
  if (!prefix) return false;
  const base = prefix.replace(/\/+$/, '');
  return url === base || url.startsWith(`${base}/`);
}

export interface AiAdapterContext {
  /** Without a trailing slash. */
  baseUrl: string;
  apiKey: string;
  transport: AiTransport;
  timeoutMs?: number;
}

export interface AiAdapter {
  kind: AiProviderKind;
  /** The provider's list of models: costs nothing and proves the key. */
  models(ctx: AiAdapterContext): Promise<AiModelsReply>;
  complete(ctx: AiAdapterContext, request: AiRequest): Promise<AiReply>;
}

function failure(reply: Exclude<AiHttpReply, { kind: 'ok' }>): AiAdapterError {
  return reply.kind === 'failed' ? reply.error : providerErrorOf(reply.status, reply.body);
}

/**
 * A call that got no usable answer. Status 0 is what the transport makes of a 2xx answer it
 * could not read as a JSON object — broken off, not JSON, over the size limit: the request
 * was sent and may have been worked on (docs/adr/0081).
 */
function failed(reply: Exclude<AiHttpReply, { kind: 'ok' }>): AiReply {
  const billable = reply.kind === 'http' && reply.status === 0;
  return { ok: false, error: failure(reply), ...(billable && { billable }) };
}

/** Statuses that mean "no list of models here", not "this key is wrong". */
const NO_LIST = new Set([403, 404, 405, 501]);

async function listModels(
  ctx: AiAdapterContext,
  path: string,
  headers: Record<string, string>,
): Promise<AiModelsReply> {
  const reply = await ctx.transport({
    method: 'GET',
    url: `${ctx.baseUrl}${path}`,
    headers,
    timeoutMs: Math.min(ctx.timeoutMs ?? TIMEOUT_MS, 30_000),
  });
  if (reply.kind !== 'ok') {
    return {
      ok: false,
      error: failure(reply),
      noList: reply.kind === 'http' && (NO_LIST.has(reply.status) || reply.status === 0),
    };
  }
  if (!Array.isArray(reply.body.data))
    return { ok: false, error: 'invalid_response', noList: true };
  return {
    ok: true,
    // Google's compatibility entry lists `models/<name>`; the name alone is what is asked for.
    models: list(reply.body.data).map((m) => text(m.id).replace(/^models\//, '')),
    complete: reply.body.has_more !== true,
  };
}

const bearer = (ctx: AiAdapterContext) => ({ authorization: `Bearer ${ctx.apiKey}` });

/** OpenAI's own API takes `max_completion_tokens`; the compatible ones still take `max_tokens`. */
function tokenField(baseUrl: string): 'max_tokens' | 'max_completion_tokens' {
  try {
    return new URL(baseUrl).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
  } catch {
    return 'max_tokens';
  }
}

const openai: AiAdapter = {
  kind: 'openai',
  models: (ctx) => listModels(ctx, '/models', bearer(ctx)),
  async complete(ctx, request) {
    const ask = (field: 'max_tokens' | 'max_completion_tokens') =>
      ctx.transport({
        method: 'POST',
        url: `${ctx.baseUrl}/chat/completions`,
        headers: bearer(ctx),
        timeoutMs: ctx.timeoutMs ?? TIMEOUT_MS,
        body: {
          model: request.model,
          messages: [
            ...(request.system ? [{ role: 'system', content: request.system }] : []),
            ...request.messages,
          ],
          [field]: request.maxOutputTokens,
        },
      });
    const first = tokenField(ctx.baseUrl);
    let reply = await ask(first);
    // A server that knows the limit only by its other name says so; it is asked once more.
    if (
      reply.kind === 'http' &&
      reply.status === 400 &&
      /max_(completion_)?tokens/.test(text(object(object(reply.body).error).message))
    ) {
      reply = await ask(first === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens');
    }
    if (reply.kind !== 'ok') return failed(reply);
    const [choice] = list(reply.body.choices);
    if (!choice) return { ok: false, error: 'invalid_response', billable: true };
    const used = object(reply.body.usage);
    const usage = {
      inputTokens: count(used.prompt_tokens),
      outputTokens: count(used.completion_tokens),
    };
    const message = object(choice.message);
    const answer = text(message.content);
    if (choice.finish_reason === 'content_filter') return { ok: false, error: 'refused', usage };
    const truncated = choice.finish_reason === 'length';
    if (answer.trim() === '') {
      // A model that thinks first can spend the whole limit on that: cut off, not silent.
      if (truncated) return { ok: true, text: '', usage, truncated };
      return { ok: false, error: text(message.refusal) ? 'refused' : 'no_answer', usage };
    }
    return { ok: true, text: answer, usage, truncated };
  },
};

const anthropicHeaders = (ctx: AiAdapterContext) => ({
  'x-api-key': ctx.apiKey,
  'anthropic-version': ANTHROPIC_VERSION,
});

const anthropic: AiAdapter = {
  kind: 'anthropic',
  models: (ctx) => listModels(ctx, '/models?limit=1000', anthropicHeaders(ctx)),
  async complete(ctx, request) {
    // No `thinking` and no sampling parameters: the current models think by themselves and
    // refuse the rest.
    const reply = await ctx.transport({
      method: 'POST',
      url: `${ctx.baseUrl}/messages`,
      headers: anthropicHeaders(ctx),
      timeoutMs: ctx.timeoutMs ?? TIMEOUT_MS,
      body: {
        model: request.model,
        max_tokens: request.maxOutputTokens,
        ...(request.system ? { system: request.system } : {}),
        messages: request.messages,
      },
    });
    if (reply.kind !== 'ok') return failed(reply);
    if (!Array.isArray(reply.body.content)) {
      return { ok: false, error: 'invalid_response', billable: true };
    }
    const used = object(reply.body.usage);
    const usage = {
      // What was read from or written to the prompt cache is input as well.
      inputTokens:
        count(used.input_tokens) +
        count(used.cache_creation_input_tokens) +
        count(used.cache_read_input_tokens),
      outputTokens: count(used.output_tokens),
    };
    if (reply.body.stop_reason === 'refusal') return { ok: false, error: 'refused', usage };
    const answer = list(reply.body.content)
      .filter((block) => block.type === 'text')
      .map((block) => text(block.text))
      .join('');
    const truncated = reply.body.stop_reason === 'max_tokens';
    if (answer.trim() === '') {
      // The limit ran out while the model was still thinking: cut off, not silent.
      if (truncated) return { ok: true, text: '', usage, truncated };
      return { ok: false, error: 'no_answer', usage };
    }
    return { ok: true, text: answer, usage, truncated };
  },
};

export const AI_ADAPTERS: Record<AiProviderKind, AiAdapter> = { openai, anthropic };
