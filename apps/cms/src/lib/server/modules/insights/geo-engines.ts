// The monitoring engines of citation monitoring (docs/spec/README.md chapter 14, "引用监测引擎";
// docs/adr/0060): one adapter per engine, each asking a question with the engine's own web
// search and reading back the answer's text, the links it cites and what the call used. They
// differ in everything but the idea, so nothing is shared except the HTTP call and the
// sorting of failures. The interfaces are the ones each documentation described on
// 2026-12-24 (the ADRs name the pages; DeepSeek is in docs/adr/0063). OpenAI, Gemini and
// DeepSeek have since been called for real (docs/adr/0065); Anthropic and Perplexity have not.
//
// There is no SDK: every call is a plain HTTPS request to the engine's fixed host. These are
// not addresses an admin entered, so the checks for such addresses (security/outbound.ts) do
// not apply; redirects are refused and every call has a timeout. Answers are read
// defensively: a field that is missing or of another type becomes its neutral value.
import { GEO_ENGINES, type GeoEngineKey } from '#lib/insights.ts';

const TIMEOUT_MS = 90_000;
/** What the answer may run to; only there so that one answer cannot cost without bound. */
const MAX_OUTPUT_TOKENS = 4096;
/** Searches one Anthropic answer may make (`max_uses`). */
const ANTHROPIC_MAX_SEARCHES = 3;
const ANTHROPIC_VERSION = '2026-10-21';
const GEMINI_REVISION = '2026-05-20';

export type GeoEndpoints = Record<GeoEngineKey, string>;

/**
 * Where the engines are asked. `override` (BLUEPAX_GEO_ENDPOINT, development and tests only)
 * puts a stand-in in place of all of them.
 */
export function geoEndpoints(override?: string): GeoEndpoints {
  if (override) {
    const base = override.replace(/\/+$/, '');
    return {
      openai: `${base}/openai/v1`,
      anthropic: `${base}/anthropic/v1`,
      perplexity: `${base}/perplexity/v1`,
      gemini: `${base}/gemini/v1beta`,
      deepseek: `${base}/deepseek`,
    };
  }
  return {
    openai: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com/v1',
    perplexity: 'https://api.perplexity.ai/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta',
    // The OpenAI-compatible base address of DeepSeek has no version in its path.
    deepseek: 'https://api.deepseek.com',
  };
}

/**
 * Why an engine gave no answer. `auth_failed`: the key is not accepted. `billing`: no credit,
 * or a spending limit set at the engine. `permission_denied`: the key may not do this.
 * `model_not_found`: no such model for this key. `rate_limited`: too many calls right now.
 * `unavailable`: a 5xx or the engine is overloaded. `timeout`: no answer in time — the engine
 * may have worked on it and billed it. `unreachable`: no connection at all.
 * `invalid_request`: the engine refuses the request as it is written. `invalid_response`: an
 * answer that is not what the API documents. `no_answer`: a proper response without any text
 * (a refusal, an empty answer). `not_stored`: an answer came back and was billed, but the
 * database would not take it (set by the run, never by an adapter).
 */
export type GeoError =
  | 'auth_failed'
  | 'billing'
  | 'permission_denied'
  | 'model_not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'unreachable'
  | 'invalid_request'
  | 'invalid_response'
  | 'no_answer'
  | 'not_stored';

/** Errors the next question to the same engine would meet again: the run gives the engine up. */
export const GEO_FINAL_ERRORS: ReadonlySet<GeoError> = new Set([
  'auth_failed',
  'billing',
  'permission_denied',
  'model_not_found',
  'invalid_request',
]);

/** Errors worth one more try a moment later. */
export const GEO_RETRY_ERRORS: ReadonlySet<GeoError> = new Set(['rate_limited', 'unavailable']);

export interface GeoUsage {
  inputTokens: number;
  outputTokens: number;
  searches: number;
  /** The cost in US dollars when the engine itself names it (Perplexity); null otherwise. */
  costUsd: number | null;
}

export interface GeoLink {
  url: string;
  title: string;
}

export interface GeoAnswer {
  text: string;
  /** The links the answer cites, each once, in the order they appear. */
  citations: GeoLink[];
  usage: GeoUsage;
}

export type GeoAskResult =
  | { ok: true; answer: GeoAnswer }
  /** `usage` is set when the engine answered (and so billed) although nothing can be used. */
  | { ok: false; error: GeoError; usage?: GeoUsage };

export type GeoTestResult = { ok: true } | { ok: false; error: GeoError };

export interface GeoEngineContext {
  apiKey: string;
  /** The engine's base address, from `geoEndpoints`. */
  endpoint: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface GeoQuestion {
  /** Sent as it is, as the only message. */
  text: string;
  model: string;
  /** ISO 3166-1 alpha-2, or empty: where the question is asked from, for engines that take it. */
  country: string;
}

export interface GeoEngine {
  key: GeoEngineKey;
  /** Checks the key with a call that costs nothing. */
  test(ctx: GeoEngineContext): Promise<GeoTestResult>;
  ask(ctx: GeoEngineContext, question: GeoQuestion): Promise<GeoAskResult>;
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): Json[] =>
  Array.isArray(value)
    ? value.filter((v): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v))
    : [];
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

type Reply =
  | { kind: 'ok'; body: Json }
  | { kind: 'http'; status: number; body: unknown }
  | { kind: 'timeout' }
  | { kind: 'unreachable' };

interface Call {
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

async function call(ctx: GeoEngineContext, request: Call): Promise<Reply> {
  try {
    const response = await (ctx.fetch ?? fetch)(`${ctx.endpoint}${request.path}`, {
      method: request.method,
      headers: {
        Accept: 'application/json',
        ...request.headers,
        ...(request.body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(request.body !== undefined && { body: JSON.stringify(request.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(ctx.timeoutMs ?? TIMEOUT_MS),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch (error) {
      if (isTimeout(error)) return { kind: 'timeout' };
    }
    if (!response.ok) return { kind: 'http', status: response.status, body };
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { kind: 'http', status: 0, body };
    }
    return { kind: 'ok', body: body as Json };
  } catch (error) {
    return isTimeout(error) ? { kind: 'timeout' } : { kind: 'unreachable' };
  }
}

const isTimeout = (error: unknown) =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

/**
 * Sorts a refusal by its status and by what the body names: the engines use different
 * shapes (`error.code`, `error.type`, `error.status`, `error.details[].reason`), so every
 * string that could carry the reason is looked at.
 */
export function geoErrorOf(status: number, body: unknown): GeoError {
  const error = object(object(body).error);
  const details = list(error.details)
    .map((d) => text(d.reason))
    .concat(text(object(error.details).error_code));
  const said = [error.code, error.type, error.status, error.message, ...details]
    .map((v) => (typeof v === 'string' ? v : ''))
    .join(' ')
    .toLowerCase();
  const money = /insufficient_quota|credit|spend_limit|usage_limit|billing|payment|prepay/.test(
    said,
  );
  const badKey = /api_key_invalid|invalid_api_key|api key not valid|incorrect api key/.test(said);
  if (status === 401) return 'auth_failed';
  if (status === 402) return 'billing';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'model_not_found';
  if (status === 429) return money ? 'billing' : 'rate_limited';
  // 422 is DeepSeek's "invalid parameters": the request is refused as it is written.
  if (status === 400 || status === 422) {
    if (badKey) return 'auth_failed';
    if (money) return 'billing';
    return /model_not_found|unknown model|model .*not (found|exist)/.test(said)
      ? 'model_not_found'
      : 'invalid_request';
  }
  if (status === 408 || status >= 500) return 'unavailable';
  return 'invalid_response';
}

function failure(reply: Exclude<Reply, { kind: 'ok' }>): GeoError {
  if (reply.kind === 'timeout') return 'timeout';
  if (reply.kind === 'unreachable') return 'unreachable';
  return geoErrorOf(reply.status, reply.body);
}

/**
 * Text as PostgreSQL takes it: without the NUL character and without half a surrogate pair
 * (`text` and `jsonb` refuse the one, `jsonb` the other), and at most `max` UTF-16 units
 * long without cutting a pair in two.
 */
export function storable(value: string, max = Number.POSITIVE_INFINITY): string {
  const clean = value.replaceAll('\u0000', '').toWellFormed();
  if (clean.length <= max) return clean;
  const last = clean.charCodeAt(max - 1);
  return clean.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A link worth keeping: an http(s) address; anything else is dropped. */
function link(url: unknown, title: unknown): GeoLink | null {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return { url: storable(url, 2000), title: storable(text(title), 300) };
}

function unique(links: (GeoLink | null)[]): GeoLink[] {
  const seen = new Set<string>();
  const kept: GeoLink[] = [];
  for (const one of links) {
    if (!one || seen.has(one.url)) continue;
    seen.add(one.url);
    kept.push(one);
  }
  return kept;
}

const urlCitations = (annotations: unknown): (GeoLink | null)[] =>
  list(annotations)
    .filter((a) => a.type === 'url_citation')
    .map((a) => link(a.url, a.title));

function answered(body: string, citations: (GeoLink | null)[], usage: GeoUsage): GeoAskResult {
  if (body.trim() === '') return { ok: false, error: 'no_answer', usage };
  return { ok: true, answer: { text: storable(body), citations: unique(citations), usage } };
}

async function listModels(
  ctx: GeoEngineContext,
  headers: Record<string, string>,
  accept: (status: number) => boolean = () => false,
): Promise<GeoTestResult> {
  const reply = await call(ctx, { method: 'GET', path: '/models', headers });
  if (reply.kind === 'ok') return { ok: true };
  if (reply.kind === 'http' && accept(reply.status)) return { ok: true };
  return { ok: false, error: failure(reply) };
}

/** OpenAI: the Responses API with the `web_search` tool. */
const openai: GeoEngine = {
  key: 'openai',
  // 403 on the list of models: the key is real but may not list models; it can still ask.
  test: (ctx) =>
    listModels(ctx, { Authorization: `Bearer ${ctx.apiKey}` }, (status) => status === 403),
  async ask(ctx, question) {
    const reply = await call(ctx, {
      method: 'POST',
      path: '/responses',
      headers: { Authorization: `Bearer ${ctx.apiKey}` },
      body: {
        model: question.model,
        input: question.text,
        tools: [
          {
            type: 'web_search',
            search_context_size: 'low',
            ...(question.country && {
              user_location: { type: 'approximate', country: question.country },
            }),
          },
        ],
        // Without this the model may answer from memory, which is not what is monitored.
        tool_choice: 'required',
        max_output_tokens: MAX_OUTPUT_TOKENS,
      },
    });
    if (reply.kind !== 'ok') return { ok: false, error: failure(reply) };
    const output = list(reply.body.output);
    let body = '';
    const citations: (GeoLink | null)[] = [];
    for (const item of output) {
      if (item.type !== 'message') continue;
      for (const part of list(item.content)) {
        if (part.type !== 'output_text') continue;
        body += text(part.text);
        citations.push(...urlCitations(part.annotations));
      }
    }
    const usage = object(reply.body.usage);
    const billed = count(object(object(reply.body.tool_usage).web_search).num_requests);
    const calls = output.filter(
      (item) =>
        item.type === 'web_search_call' &&
        (text(object(item.action).type) || 'search') === 'search',
    ).length;
    return answered(body, citations, {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      searches: billed || calls,
      costUsd: null,
    });
  },
};

/** Anthropic: the Messages API with the server-side web search tool. */
const anthropic: GeoEngine = {
  key: 'anthropic',
  test: (ctx) =>
    listModels(ctx, { 'x-api-key': ctx.apiKey, 'anthropic-version': ANTHROPIC_VERSION }),
  async ask(ctx, question) {
    const reply = await call(ctx, {
      method: 'POST',
      path: '/messages',
      headers: { 'x-api-key': ctx.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      body: {
        model: question.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        messages: [{ role: 'user', content: question.text }],
        tools: [
          {
            // The first version of the tool: the later ones run the search inside code
            // execution by default, which adds blocks this adapter has no use for.
            type: 'web_search_20250305',
            name: 'web_search',
            max_uses: ANTHROPIC_MAX_SEARCHES,
            ...(question.country && {
              user_location: { type: 'approximate', country: question.country },
            }),
          },
        ],
      },
    });
    if (reply.kind !== 'ok') return { ok: false, error: failure(reply) };
    let body = '';
    const citations: (GeoLink | null)[] = [];
    for (const block of list(reply.body.content)) {
      if (block.type !== 'text') continue;
      body += text(block.text);
      for (const citation of list(block.citations)) {
        if (citation.type === 'web_search_result_location') {
          citations.push(link(citation.url, citation.title));
        }
      }
    }
    const usage = object(reply.body.usage);
    const numbers: GeoUsage = {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      searches: count(object(usage.server_tool_use).web_search_requests),
      costUsd: null,
    };
    if (reply.body.stop_reason === 'refusal') {
      return { ok: false, error: 'no_answer', usage: numbers };
    }
    return answered(body, citations, numbers);
  },
};

/** Perplexity: the Agent API (the Sonar chat completions ended on 2026-09-27). */
const perplexity: GeoEngine = {
  key: 'perplexity',
  test: (ctx) => listModels(ctx, { Authorization: `Bearer ${ctx.apiKey}` }),
  async ask(ctx, question) {
    const reply = await call(ctx, {
      method: 'POST',
      path: '/agent',
      headers: { Authorization: `Bearer ${ctx.apiKey}` },
      body: {
        // "Model" is an effort level (fast, low, …) unless it names a `provider/model`.
        ...(question.model.includes('/') ? { model: question.model } : { effort: question.model }),
        input: question.text,
        tools: [
          {
            type: 'web_search',
            ...(question.country && { user_location: { country: question.country } }),
          },
        ],
      },
    });
    if (reply.kind !== 'ok') return { ok: false, error: failure(reply) };
    let body = '';
    const annotated: (GeoLink | null)[] = [];
    const results = new Map<string, GeoLink | null>();
    for (const item of list(reply.body.output)) {
      if (item.type === 'search_results') {
        for (const result of list(item.results)) {
          results.set(String(result.id), link(result.url, result.title));
        }
      }
      if (item.type !== 'message') continue;
      for (const part of list(item.content)) {
        if (part.type !== 'output_text') continue;
        body += text(part.text);
        annotated.push(...urlCitations(part.annotations));
      }
    }
    // The answer points at its sources with `[n]` or `[web:n]`; an answer without any marker
    // is taken to rest on all of them.
    const marked = [...body.matchAll(/\[(?:web:)?(\d+)\]/g)].map((match) => match[1]!);
    const cited =
      annotated.length > 0
        ? annotated
        : marked.length > 0
          ? marked.map((id) => results.get(id) ?? null)
          : [...results.values()];
    const usage = object(reply.body.usage);
    const total = object(usage.cost).total_cost;
    return answered(body, cited, {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      searches: count(object(object(usage.tool_calls_details).search_web).invocation),
      costUsd: typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null,
    });
  },
};

/**
 * Google Gemini: the Interactions API with the `google_search` tool. The older
 * generateContent does not count the searches, so it is not used. Both name their sources by
 * redirect links of Google's, with the site's host in the link's title: the host is read from
 * there (geo-judge.ts, docs/adr/0065). The search takes no country.
 */
const gemini: GeoEngine = {
  key: 'gemini',
  test: (ctx) => listModels(ctx, { 'x-goog-api-key': ctx.apiKey }),
  async ask(ctx, question) {
    const reply = await call(ctx, {
      method: 'POST',
      path: '/interactions',
      headers: { 'x-goog-api-key': ctx.apiKey, 'Api-Revision': GEMINI_REVISION },
      body: { model: question.model, input: question.text, tools: [{ type: 'google_search' }] },
    });
    if (reply.kind !== 'ok') return { ok: false, error: failure(reply) };
    let body = '';
    const citations: (GeoLink | null)[] = [];
    for (const step of list(reply.body.steps)) {
      if (step.type !== 'model_output') continue;
      for (const part of list(step.content)) {
        if (part.type !== 'text') continue;
        body += text(part.text);
        citations.push(...urlCitations(part.annotations));
      }
    }
    const usage = object(reply.body.usage);
    const searches = list(usage.grounding_tool_count ?? reply.body.grounding_tool_count)
      .filter((tool) => tool.type === 'google_search')
      .reduce((sum, tool) => sum + count(tool.count), 0);
    return answered(body, citations, {
      // What the search fed back in is billed as input, the model's thinking as output.
      inputTokens: count(usage.total_input_tokens) + count(usage.total_tool_use_tokens),
      outputTokens: count(usage.total_output_tokens) + count(usage.total_thought_tokens),
      searches,
      costUsd: null,
    });
  },
};

/**
 * DeepSeek: Chat Completions with the server tool `deepseek_web_search` (docs/adr/0063). Only
 * `deepseek-flash` searches, and with thinking off: thinking is on by default and would turn
 * the question into a "deep thinking search" of up to about twenty tool calls. The tool takes
 * no option at all (no country), and `tool_choice` cannot name it: whether to search is the
 * model's own decision. The searches are not billed; what they found is, as input tokens.
 */
const deepseek: GeoEngine = {
  key: 'deepseek',
  test: (ctx) => listModels(ctx, { Authorization: `Bearer ${ctx.apiKey}` }),
  async ask(ctx, question) {
    const reply = await call(ctx, {
      method: 'POST',
      path: '/chat/completions',
      headers: { Authorization: `Bearer ${ctx.apiKey}` },
      body: {
        model: question.model,
        messages: [{ role: 'user', content: question.text }],
        thinking: { type: 'disabled' },
        tools: [{ type: 'deepseek_web_search' }],
        // Per step of the answer, not for the whole of it: the reservation covers the rest.
        max_tokens: MAX_OUTPUT_TOKENS,
        stream: false,
      },
    });
    if (reply.kind !== 'ok') return { ok: false, error: failure(reply) };
    const usage = object(reply.body.usage);
    const numbers: GeoUsage = {
      inputTokens: count(usage.prompt_tokens),
      outputTokens: count(usage.completion_tokens),
      searches: count(object(usage.server_tool_use).tool_search),
      costUsd: null,
    };
    // A failure after the answer had begun comes with status 200, an `error` and the usage.
    if (reply.body.error !== undefined && reply.body.error !== null) {
      return { ok: false, error: 'no_answer', usage: numbers };
    }
    const choice = list(reply.body.choices)[0] ?? {};
    const message = object(choice.message);
    // `stop` is a whole answer and `length` one cut short, which still says what it says.
    // Anything else (filtered, broken off for lack of capacity) is not an answer to judge.
    const reason = text(choice.finish_reason);
    if (reason !== 'stop' && reason !== 'length') {
      return { ok: false, error: 'no_answer', usage: numbers };
    }
    const citations = list(message.annotations)
      .filter((a) => a.type === 'url_citation')
      .map((a) => link(object(a.url_citation).url, object(a.url_citation).title));
    return answered(text(message.content), citations, numbers);
  },
};

export const GEO_ENGINE_ADAPTERS: Record<GeoEngineKey, GeoEngine> = {
  openai,
  anthropic,
  perplexity,
  gemini,
  deepseek,
};

export const geoEngines = (): GeoEngine[] => GEO_ENGINES.map((key) => GEO_ENGINE_ADAPTERS[key]);
