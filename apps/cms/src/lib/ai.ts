// What the pages and the server of the ai module share (docs/spec/README.md chapter 14,
// "AI 供应商"; docs/adr/0074): the two interfaces a provider can speak, the limits of what an
// admin can register, the built-in price list and the estimate made from it, and which
// monitoring engines of citation monitoring can be imported as providers.
import type { GeoEngineKey } from './insights.ts';

export const AI_PROVIDER_KINDS = ['openai', 'anthropic'] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/** What a default can be chosen for. */
export const AI_TASKS = ['writing', 'translation'] as const;
export type AiTask = (typeof AI_TASKS)[number];

export const AI_PURPOSES = [...AI_TASKS, 'test'] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

export const AI_LIMITS = {
  providers: 10,
  models: 10,
  nameLength: 60,
  modelLength: 100,
  urlLength: 300,
  /** The highest price per million tokens one can enter, in US dollars. */
  priceMax: 10_000,
  /** Days a call record is kept; the monthly totals stay. */
  callKeepDays: 90,
  /** Call records one page of the usage tab lists. */
  callsListed: 50,
  /** Tokens an answer may run to unless the caller asks for fewer. */
  maxOutputTokens: 16_000,
  /** What the connection test asks for when it has to send a message. */
  testOutputTokens: 16,
  /** Minutes after which a call that never finished counts as broken off. */
  staleMinutes: 15,
} as const;

/** Where Anthropic's own API is; the page fills it in for the Anthropic interface. */
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';

/** US dollars per million input and output tokens. */
export interface AiPrices {
  input: number;
  output: number;
}

/**
 * The built-in price list: what each provider's pricing page said on 2026-12-30 (docs/adr/0074
 * names the pages). A starting point — model names and prices change, which is why an admin
 * can enter prices and they win. Where a provider has peak and off-peak prices or cache
 * discounts, the highest applies: an estimate must not come out low.
 */
export const AI_MODEL_PRICES: Readonly<Record<string, AiPrices>> = {
  'claude-fable-5-2': { input: 8, output: 40 },
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  // Prompts over 100,000 tokens cost five times this; writing and translation stay far below.
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'gpt-6.3-astra': { input: 8, output: 40 },
  'gpt-6.2-sol': { input: 2, output: 10 },
  'gpt-6.1-terra': { input: 1, output: 5 },
  'gpt-6-luna': { input: 0.1, output: 0.5 },
  'deepseek-flash': { input: 0.3, output: 1.2 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96 },
  'gemini-4-carbon': { input: 4, output: 20 },
  'gemini-4-neon': { input: 3, output: 15 },
  'gemini-helium': { input: 1.5, output: 7.5 },
  // The price from 2027-01-01 on, twice the one that ends with 2026.
  'gemini-3.8-flash': { input: 1.5, output: 7.5 },
};

export interface AiModelEntry {
  id: string;
  input: number | null;
  output: number | null;
}

/**
 * The prices a model is estimated with: what the admin entered, else the built-in list;
 * null when neither knows it — the model is unpriced.
 */
export function aiPricesOf(model: AiModelEntry): AiPrices | null {
  const known = AI_MODEL_PRICES[model.id];
  const input = model.input ?? known?.input ?? null;
  const output = model.output ?? known?.output ?? null;
  return input === null || output === null ? null : { input, output };
}

/** The estimated cost of a call in millionths of a US dollar, rounded up. */
export function aiCostMicros(
  prices: AiPrices,
  usage: { inputTokens: number; outputTokens: number },
): number {
  return Math.ceil(usage.inputTokens * prices.input + usage.outputTokens * prices.output);
}

/**
 * The estimated cost of one call or one model as dollars, rounded up. A call often costs a
 * fraction of a cent, so amounts below a dollar keep four decimals: `0.0040`.
 */
export function aiCostText(micros: number): string {
  if (micros <= 0) return '0.00';
  return micros >= 1_000_000
    ? (Math.ceil(micros / 10_000) / 100).toFixed(2)
    : (Math.ceil(micros / 100) / 10_000).toFixed(4);
}

/**
 * How many tokens a text is at most. Providers count differently and none is asked before the
 * call, so this errs high: one token per UTF-8 byte is more than any tokenizer makes of text.
 */
export function aiTokenCeiling(texts: readonly string[]): number {
  let bytes = 0;
  for (const text of texts) bytes += new TextEncoder().encode(text).length;
  // What the provider adds around the messages (roles, separators).
  return bytes + 16 * texts.length + 64;
}

/**
 * The monitoring engines that can be imported as providers, with the interface, the address
 * and the model each starts with. Perplexity is not among them: its API answers with web
 * search and has no plain chat interface. The model is one for writing and translation, not
 * the one monitoring asks.
 */
export const AI_IMPORTS: Partial<
  Record<GeoEngineKey, { kind: AiProviderKind; baseUrl: string; model: string }>
> = {
  openai: { kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' },
  anthropic: { kind: 'anthropic', baseUrl: ANTHROPIC_BASE_URL, model: 'claude-opus-5-6' },
  // Google's OpenAI-compatible entry, which Google marks as beta.
  gemini: {
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-helium',
  },
  // The OpenAI-compatible base address of DeepSeek has no version in its path.
  deepseek: { kind: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' },
};

export const AI_IMPORT_ENGINES = Object.keys(AI_IMPORTS) as GeoEngineKey[];

/**
 * Why a call gave no text: the providers' own failures (provider-api.ts) and the ones the
 * call entry adds. `not_configured`: no default provider is chosen for this task.
 * `provider_untested`: the provider has not passed its test since its key or address changed.
 * `key_unreadable`: the stored key cannot be decrypted with this ENCRYPTION_KEY.
 * `cost_limit`: the monthly limit is reached. `refused`: the model declined to answer.
 * `address_not_allowed`: the provider's address is not a public one.
 */
export const AI_ERRORS = [
  'auth_failed',
  'billing',
  'permission_denied',
  'model_not_found',
  'rate_limited',
  'unavailable',
  'timeout',
  'unreachable',
  'invalid_request',
  'invalid_response',
  'no_answer',
  'not_configured',
  'provider_untested',
  'key_unreadable',
  'cost_limit',
  'refused',
  'address_not_allowed',
] as const;
export type AiError = (typeof AI_ERRORS)[number];

// ---------------------------------------------------------------------------------------------
// AI writing (chapter 14, "写作", "生成草稿", "生成失败"; docs/adr/0076)
// ---------------------------------------------------------------------------------------------

export const AI_BRIEF_LIMITS = {
  /** Writing records kept; they stay until someone deletes them. */
  briefs: 200,
  topicLength: 300,
  /** Keywords, search intent and readers, each. */
  noteLength: 500,
  outlineLength: 8_000,
  catalogItems: 12,
  /** Internal links: chosen posts and written lines together. */
  links: 10,
  linkTitleLength: 200,
  /** Image suggestions kept with a draft, and how long each may be. */
  altSuggestions: 10,
  altLength: 300,
  /** Minutes after which a generation whose worker stopped counts as failed. */
  staleMinutes: 20,
  /**
   * Minutes a generation may wait in the queue before it counts as lost: the queue runs one
   * job at a time, so waiting is not a sign of a stopped worker (docs/adr/0081, B2).
   */
  queuedStaleMinutes: 240,
  /** How long the one call of a draft may take, in milliseconds. */
  draftTimeoutMs: 10 * 60_000,
} as const;

/**
 * Where a writing record stands: being filled in, waiting for the worker, being written,
 * failed (to retry by hand) or done — its post exists and the record no longer changes.
 */
export const AI_BRIEF_STATUSES = ['draft', 'queued', 'running', 'failed', 'done'] as const;
export type AiBriefStatus = (typeof AI_BRIEF_STATUSES)[number];

/** Where a topic came from; the dashboards hand theirs over (opportunity keywords, questions). */
export const AI_BRIEF_ORIGINS = ['manual', 'opportunity', 'question'] as const;
export type AiBriefOriginKind = (typeof AI_BRIEF_ORIGINS)[number];

/** The origins a dashboard hands a topic over with (chapter 14, "看板联动"; docs/adr/0079). */
export type AiTopicSource = Exclude<AiBriefOriginKind, 'manual'>;

/**
 * A topic as it is taken from an address or a dashboard: without control characters, on one
 * line and no longer than a topic may be. What arrives in an address is anybody's text.
 */
export function handedTopic(text: string): string {
  return text
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, AI_BRIEF_LIMITS.topicLength)
    .trim();
}

/** What two handed-over topics are compared by: the same words in any case are the same. */
export const topicKey = (text: string) => handedTopic(text).toLowerCase();

/** Where "turn into a topic" leads: the new-topic form of AI writing, filled in. */
export function topicHandoverLink(from: AiTopicSource, text: string): string {
  const query = new URLSearchParams({ from, topic: handedTopic(text) });
  return `/ai/writing?${query.toString()}#new`;
}

/** Why a generation failed: what a call can fail with, and what only a draft can. */
export const AI_DRAFT_ERRORS = [
  ...AI_ERRORS,
  /** The answer was cut off at the length limit. */
  'truncated',
  /** The answer has no title or no body, or not in the form asked for. */
  'bad_format',
  /** The converted content did not pass the checks of a saved post. */
  'invalid_content',
  /** The worker stopped while it was writing. */
  'interrupted',
  /** Who asked for it is disabled or may no longer use AI or edit posts. */
  'not_allowed',
  /** The content language is no longer one of the site's. */
  'language_gone',
  /** The ai module was switched off before the worker got to it. */
  'module_off',
  /** Something unexpected broke while the worker was at it; the log has the details. */
  'internal',
] as const;
export type AiDraftError = (typeof AI_DRAFT_ERRORS)[number];

// ---------------------------------------------------------------------------------------------
// AI translation (chapter 14, "翻译"; docs/adr/0078)
// ---------------------------------------------------------------------------------------------

export const AI_TRANSLATION_LIMITS = {
  /** Translation records kept; the oldest finished ones go when there are more. */
  records: 500,
  /** Characters of source text one call of the model carries, about. */
  batchChars: 6_000,
  /** Calls one translation may need; content that needs more is not translated. */
  maxCalls: 40,
  /** Image descriptions translated along and kept as suggestions. */
  altSuggestions: 30,
  altLength: 1_000,
  /** Minutes without progress after which a translation whose worker stopped counts as failed. */
  staleMinutes: 20,
  /**
   * Minutes a translation may wait in the queue before it counts as lost: the queue runs one
   * job at a time, so ten languages of a long page wait their turn (docs/adr/0081, B2).
   */
  queuedStaleMinutes: 240,
  /** How long one call of a translation may take, in milliseconds. */
  callTimeoutMs: 5 * 60_000,
  /** Characters of source text kept for the check of figures. */
  groundingLength: 400_000,
} as const;

export const AI_TRANSLATION_STATUSES = ['queued', 'running', 'failed', 'done'] as const;
export type AiTranslationStatus = (typeof AI_TRANSLATION_STATUSES)[number];

/** Why a translation failed: what a draft can fail with, and what only a translation can. */
export const AI_TRANSLATION_ERRORS = [
  ...AI_DRAFT_ERRORS,
  /** The content or its source language no longer exists. */
  'source_gone',
  /** The content needs more calls than one translation may make. */
  'too_long',
  /**
   * The target language was added, edited or deleted by someone while the translation was on
   * its way: nobody agreed to what the run would do now.
   */
  'target_changed',
  /** Someone cancelled the run. */
  'cancelled',
] as const;
export type AiTranslationError = (typeof AI_TRANSLATION_ERRORS)[number];
