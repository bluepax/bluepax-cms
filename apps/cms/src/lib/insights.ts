// The panels of the insights dashboards (docs/spec/README.md chapter 14, the table under
// "看板"; docs/adr/0055): which exist, on which tab, in the table's order. 1.1 is built in
// steps; a panel whose step has not landed shows "in the making" in its place, so the layout
// is complete from the first step on. Set `ready` when the panel is built; the 1.1 acceptance
// checks that none is left (insights.test.ts lists the ones still waiting).
export const INSIGHTS_GROUPS = ['seo', 'geo'] as const;
export type InsightsGroup = (typeof INSIGHTS_GROUPS)[number];

export interface InsightsPanel {
  key: string;
  group: InsightsGroup;
  /** Whether this version shows it; the others are placeholders. */
  ready: boolean;
}

export const INSIGHTS_PANELS = [
  { key: 'search-performance', group: 'seo', ready: true },
  { key: 'opportunities', group: 'seo', ready: true },
  { key: 'indexing', group: 'seo', ready: true },
  { key: 'traffic', group: 'seo', ready: true },
  { key: 'content-audit', group: 'seo', ready: true },
  { key: 'technical-health', group: 'seo', ready: true },
  { key: 'ai-crawlers', group: 'geo', ready: true },
  { key: 'ai-referrals', group: 'geo', ready: true },
  { key: 'citations', group: 'geo', ready: true },
  { key: 'content-readiness', group: 'geo', ready: true },
] as const satisfies readonly InsightsPanel[];

export type InsightsPanelKey = (typeof INSIGHTS_PANELS)[number]['key'];

export function panelsOf(group: InsightsGroup): InsightsPanel[] {
  return INSIGHTS_PANELS.filter((panel) => panel.group === group);
}

/**
 * What the content scan looks for (chapter 14, "内容体检" and "内容就绪度"; docs/adr/0056), in
 * the order the panels list them. Every problem belongs to one language version of a page, a
 * post or a catalog item that is live.
 */
export const CONTENT_AUDIT_CATEGORIES = [
  'missing-translation',
  'missing-meta',
  'long-title',
  'duplicate-title',
  'missing-alt',
  'thin-content',
  'no-internal-links',
  'broken-links',
  'redirected-links',
] as const;
export const CONTENT_READINESS_CATEGORIES = [
  'no-summary',
  'incomplete-schema',
  'stale',
  'no-specs',
] as const;
export const CONTENT_CATEGORIES = [
  ...CONTENT_AUDIT_CATEGORIES,
  ...CONTENT_READINESS_CATEGORIES,
] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

/** Categories that only exist while the catalog module is on. */
export const CATALOG_ONLY_CATEGORIES: readonly ContentCategory[] = ['no-specs'];

/** The limits the scan judges by; the pages name them in their explanations. */
export const CONTENT_LIMITS = {
  /** Width of a search title: a CJK or full-width character counts 2. */
  titleWidth: 60,
  /** A post's body: words, or characters of scripts written without spaces. */
  postWords: 300,
  postCharacters: 500,
  /** A catalog item's description. */
  itemWords: 50,
  itemCharacters: 100,
  /** Days without a change after which content counts as not updated. */
  staleDays: 365,
  /** Problems of a category a page lists. */
  listed: 50,
  /** Links or images named in one problem. */
  named: 10,
  /** Days the scans are kept. */
  keepDays: 90,
} as const;

/**
 * The numbers behind the Search Console panels (chapter 14; docs/adr/0058); the pages name
 * them in their explanations.
 */
export const GSC_LIMITS = {
  /** Days asked for again on every sync: Google revises recent days. */
  refreshDays: 10,
  /** Days asked for on the first sync, after another property or another default country. */
  backfillDays: 90,
  /** Queries and pages kept per day and country scope. */
  rowsPerDay: 1000,
  /** Days of the query × page snapshot, and its rows per country scope. */
  snapshotDays: 28,
  snapshotRows: 25_000,
  /** Days the daily rows are kept: 16 months. */
  keepDays: 490,
  /** Rows a list of the search performance panel shows. */
  listed: 10,
  /** Addresses inspected per day of Google's Pacific time, however many syncs run. */
  inspectionsPerDay: 200,
  /** Addresses that are not indexed, as listed on the panel. */
  notIndexedListed: 50,
  /** Hours without a successful sync after which the system status warns. */
  lateAfterHours: 60,
} as const;

/**
 * How many days a sync asks for (docs/adr/0062): the days asked for again every time, and
 * when the sync before this one is longer ago — the worker was down, the module was off, the
 * credentials had gone — the days since, so that no day is left out; never more than the
 * backfill. `covered` is the last day the sync before reached, null when there was none;
 * `last` the last day of this one. A sync a day after the last asks for `refreshDays`.
 */
export function syncSpan(
  covered: string | null | undefined,
  last: string,
  limits: { refreshDays: number; backfillDays: number },
): number {
  if (!covered) return limits.backfillDays;
  const gap = Math.round((Date.parse(last) - Date.parse(covered)) / 86_400_000);
  if (!Number.isFinite(gap)) return limits.backfillDays;
  return Math.min(limits.backfillDays, Math.max(limits.refreshDays, gap + limits.refreshDays - 1));
}

/** What makes a query an opportunity (chapter 14, "机会词"). */
export const OPPORTUNITY_RULES = {
  minPosition: 5,
  maxPosition: 20,
  /** Impressions in the range; the 7-day range asks for less. */
  minImpressions: 100,
  minImpressionsWeek: 50,
  /** Click-through rate below this, as a fraction. */
  maxCtr: 0.03,
  listed: 50,
} as const;

/** Why an address is not in Google's index, as the indexing panel groups it. */
export const INDEX_REASONS = [
  'robots',
  'noindex',
  'not-found',
  'soft-404',
  'server-error',
  'redirect-error',
  'access-denied',
  'canonical',
  'other',
] as const;
export type IndexReason = (typeof INDEX_REASONS)[number];

/**
 * What a data source is called where its key would show (the system status). Product names,
 * the same in every language; a source without a name shows its key. Citation monitoring is
 * no product: the pages use its panel's translated title, and this name is for logs.
 */
export const DATA_SOURCE_NAMES: Record<string, string> = {
  gsc: 'Google Search Console',
  ga4: 'Google Analytics 4',
  citations: 'AI citation monitoring',
};

/**
 * The numbers behind the GA4 panels (chapter 14; docs/adr/0059); the pages name them in their
 * explanations.
 */
export const GA4_LIMITS = {
  /** Days asked for again on every sync: GA4 keeps processing a day for up to two days. */
  refreshDays: 3,
  /** Days asked for on the first sync and after another property. */
  backfillDays: 90,
  /** Session sources, landing pages and page paths kept per day. */
  sourcesPerDay: 1000,
  landingPagesPerDay: 500,
  pagesPerDay: 1000,
  /** Days the daily rows are kept: 16 months. */
  keepDays: 490,
  /** Rows a list of the panels shows. */
  listed: 10,
  /** Hours without a successful sync after which the system status warns. */
  lateAfterHours: 60,
} as const;

/**
 * The AI assistants the AI referral panel knows (chapter 14, "AI 引荐流量"; docs/adr/0059): a
 * session counts for one when its GA4 session source is one of the host names or a subdomain
 * of one. The list comes with the version; an admin adds host names of their own in the
 * dashboards' settings. Product names, the same in every language.
 */
export const AI_ASSISTANTS: readonly { name: string; hosts: readonly string[] }[] = [
  { name: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com', 'openai.com'] },
  { name: 'Perplexity', hosts: ['perplexity.ai'] },
  { name: 'Gemini', hosts: ['gemini.google.com', 'bard.google.com'] },
  { name: 'Microsoft Copilot', hosts: ['copilot.microsoft.com', 'copilot.com'] },
  { name: 'Claude', hosts: ['claude.ai'] },
  { name: 'DeepSeek', hosts: ['deepseek.com'] },
  { name: 'Grok', hosts: ['grok.com', 'x.ai'] },
  { name: 'Meta AI', hosts: ['meta.ai'] },
  { name: 'Mistral', hosts: ['mistral.ai'] },
  { name: 'Poe', hosts: ['poe.com'] },
  { name: 'You.com', hosts: ['you.com'] },
  { name: 'Phind', hosts: ['phind.com'] },
  { name: 'Doubao', hosts: ['doubao.com'] },
  { name: 'Kimi', hosts: ['kimi.com', 'kimi.moonshot.cn'] },
  { name: 'Yuanbao', hosts: ['yuanbao.tencent.com'] },
  { name: 'Tongyi / Qwen', hosts: ['tongyi.aliyun.com', 'tongyi.com', 'qwen.ai'] },
  { name: 'ERNIE Bot', hosts: ['yiyan.baidu.com'] },
];

const underHost = (source: string, host: string) => source === host || source.endsWith(`.${host}`);

/**
 * The assistant a session source belongs to, or null: a built-in one by its name, a host name
 * an admin added by that host name. The source is compared as GA4 gives it, in lower case.
 */
export function aiAssistantOf(source: string, added: readonly string[] = []): string | null {
  const host = source.trim().toLowerCase();
  if (host === '') return null;
  for (const assistant of AI_ASSISTANTS) {
    if (assistant.hosts.some((known) => underHost(host, known))) return assistant.name;
  }
  return added.find((known) => underHost(host, known)) ?? null;
}

/**
 * The monitoring engines of citation monitoring (chapter 14, "引用监测引擎"; docs/adr/0060), in
 * the order the pages list them and the charts colour them. Product names, the same in every
 * language. `model` and `prices` are what the documentation of each said on 2026-12-24: a
 * starting point an admin can change, since model names and prices do. DeepSeek was added
 * after the other four (docs/adr/0063).
 */
export const GEO_ENGINES = ['openai', 'anthropic', 'perplexity', 'gemini', 'deepseek'] as const;
export type GeoEngineKey = (typeof GEO_ENGINES)[number];

/** US dollars: per million input tokens, per million output tokens, per 1,000 searches. */
export interface GeoPrices {
  input: number;
  output: number;
  search: number;
}

export const GEO_ENGINE_INFO: Record<
  GeoEngineKey,
  { name: string; host: string; model: string; prices: GeoPrices }
> = {
  openai: {
    name: 'OpenAI',
    host: 'api.openai.com',
    model: 'gpt-6-luna',
    prices: { input: 0.1, output: 0.5, search: 10 },
  },
  anthropic: {
    name: 'Anthropic',
    host: 'api.anthropic.com',
    model: 'claude-haiku-5-5',
    prices: { input: 0.1, output: 0.5, search: 10 },
  },
  perplexity: {
    name: 'Perplexity',
    host: 'api.perplexity.ai',
    // An effort level of the Agent API; `provider/model` names a model instead.
    model: 'fast',
    // The fast level runs at the priority tier, twice the listed token price.
    prices: { input: 0.2, output: 1, search: 1 },
  },
  gemini: {
    name: 'Google Gemini',
    host: 'generativelanguage.googleapis.com',
    model: 'gemini-3.1-flash-lite',
    prices: { input: 0.25, output: 1.5, search: 14 },
  },
  deepseek: {
    name: 'DeepSeek',
    host: 'api.deepseek.com',
    // The only model its web search works with.
    model: 'deepseek-flash',
    // The peak-hour prices, twice the off-peak ones, and input as if nothing came from the
    // cache: an estimate must not come out low. The searches themselves are not billed.
    prices: { input: 0.3, output: 1.2, search: 0 },
  },
};

export const isGeoEngine = (value: string): value is GeoEngineKey =>
  (GEO_ENGINES as readonly string[]).includes(value);

/** The numbers behind citation monitoring; the pages name them in their explanations. */
export const GEO_LIMITS = {
  /** Questions in the library, and characters of one. */
  prompts: 50,
  promptLength: 300,
  /** Characters of an answer that are kept, and links of one answer. */
  answerLength: 8000,
  citations: 50,
  /** Days the answers' text and links are kept; days the verdicts and costs are. */
  answerKeepDays: 90,
  keepDays: 490,
  /** Rows of the competitor and domain lists; runs a chart shows. */
  listed: 10,
  chartRuns: 30,
  /** Runs of one question its page lists. */
  history: 20,
  /** What one question may use at most, for the reservation against the monthly limit. */
  ceilingSearches: 5,
  ceilingInputTokens: 60_000,
  ceilingOutputTokens: 4096,
  /** Days past its interval after which a missing run makes the system status warn. */
  lateSlackDays: 3,
} as const;

export interface GeoUsageNumbers {
  inputTokens: number;
  outputTokens: number;
  searches: number;
}

/** The estimated cost of one answer in millionths of a US dollar, rounded up. */
export function geoCostMicros(prices: GeoPrices, usage: GeoUsageNumbers): number {
  return Math.ceil(
    usage.inputTokens * prices.input +
      usage.outputTokens * prices.output +
      usage.searches * prices.search * 1000,
  );
}

/** The most one question is expected to cost with these prices: what is reserved before asking. */
export function geoCeilingMicros(prices: GeoPrices): number {
  return geoCostMicros(prices, {
    inputTokens: GEO_LIMITS.ceilingInputTokens,
    outputTokens: GEO_LIMITS.ceilingOutputTokens,
    searches: GEO_LIMITS.ceilingSearches,
  });
}

/** Millionths of a US dollar as dollars with two decimals, rounded up: `0.07`. */
export function formatUsd(micros: number): string {
  return (Math.ceil(micros / 10_000) / 100).toFixed(2);
}

/**
 * Whether a question counts as not mentioned (chapter 14, "看板联动"; docs/adr/0079): at least
 * one engine's latest answer neither names the brand nor cites the site — what the panel shows
 * as "not mentioned". Failed requests and engines not asked yet say nothing either way.
 */
export function isUnmentioned(
  latest: readonly { error: string | null; mentioned: boolean; cited: boolean }[],
): boolean {
  return latest.some((result) => !result.error && !result.mentioned && !result.cited);
}
