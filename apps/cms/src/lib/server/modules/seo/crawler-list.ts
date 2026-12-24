// The crawlers every instance knows (docs/spec/README.md chapter 14, "AI 爬虫统计";
// docs/adr/0057). The list follows the version: each start rewrites the rules of these rows
// (`syncBuiltInCrawlers`), so an admin cannot change them and only decides, per crawler,
// whether robots.txt turns it away and whether its visits are counted.
//
// Every entry was checked against its operator's own documentation on 2026-12-24 (the pages
// are listed in docs/adr/0057): the token as it appears in the User-Agent, and how the
// operator lets a site verify a visit — a published file of address ranges, a reverse DNS
// suffix, or neither. Where an operator documents both, the address ranges are used: they need
// no DNS lookup while an event is taken in. Bing's file has not changed since 2024-01, so
// Bingbot uses reverse DNS.
import type { CrawlerPurpose } from '@bluepax/db';

export type CrawlerVerification =
  | { method: 'ip-ranges'; source: string }
  | { method: 'reverse-dns'; domains: readonly string[] }
  | { method: 'none' };

export interface BuiltInCrawler {
  /** The product token: robots.txt's `User-agent` and the name shown in the admin. */
  token: string;
  operator: string;
  purpose: CrawlerPurpose;
  /**
   * What its User-Agent contains; null for names that exist in robots.txt only and never
   * appear in a request (they cannot be counted).
   */
  uaMatch: string | null;
  verify: CrawlerVerification;
}

const OPENAI = 'OpenAI';
const ANTHROPIC = 'Anthropic';
/** One file for Anthropic's three crawlers: the addresses do not tell them apart. */
const ANTHROPIC_RANGES = 'https://claude.com/crawling/bots.json';

/**
 * In the order of the list: first the fourteen robots.txt could turn away before 1.1, in their
 * old order — robots.txt lists the blocked ones in this order, so it reads the same after the
 * upgrade — then the ones 1.1 added.
 */
export const BUILT_IN_CRAWLERS: readonly BuiltInCrawler[] = [
  {
    token: 'GPTBot',
    operator: OPENAI,
    purpose: 'training',
    uaMatch: 'GPTBot',
    verify: { method: 'ip-ranges', source: 'https://openai.com/gptbot.json' },
  },
  {
    token: 'OAI-SearchBot',
    operator: OPENAI,
    purpose: 'search',
    uaMatch: 'OAI-SearchBot',
    verify: { method: 'ip-ranges', source: 'https://openai.com/searchbot.json' },
  },
  {
    token: 'ChatGPT-User',
    operator: OPENAI,
    purpose: 'user',
    uaMatch: 'ChatGPT-User',
    verify: { method: 'ip-ranges', source: 'https://openai.com/chatgpt-user.json' },
  },
  {
    token: 'ClaudeBot',
    operator: ANTHROPIC,
    purpose: 'training',
    uaMatch: 'ClaudeBot',
    verify: { method: 'ip-ranges', source: ANTHROPIC_RANGES },
  },
  {
    token: 'Claude-SearchBot',
    operator: ANTHROPIC,
    purpose: 'search',
    uaMatch: 'Claude-SearchBot',
    verify: { method: 'ip-ranges', source: ANTHROPIC_RANGES },
  },
  {
    token: 'Claude-User',
    operator: ANTHROPIC,
    purpose: 'user',
    uaMatch: 'Claude-User',
    verify: { method: 'ip-ranges', source: ANTHROPIC_RANGES },
  },
  {
    token: 'PerplexityBot',
    operator: 'Perplexity',
    purpose: 'search',
    uaMatch: 'PerplexityBot',
    verify: { method: 'ip-ranges', source: 'https://www.perplexity.ai/perplexitybot.json' },
  },
  {
    token: 'Perplexity-User',
    operator: 'Perplexity',
    purpose: 'user',
    uaMatch: 'Perplexity-User',
    verify: { method: 'ip-ranges', source: 'https://www.perplexity.ai/perplexity-user.json' },
  },
  // A robots.txt name only: Google crawls with Googlebot whatever this says.
  {
    token: 'Google-Extended',
    operator: 'Google',
    purpose: 'training',
    uaMatch: null,
    verify: { method: 'none' },
  },
  // A robots.txt name only: "Applebot-Extended does not crawl webpages".
  {
    token: 'Applebot-Extended',
    operator: 'Apple',
    purpose: 'training',
    uaMatch: null,
    verify: { method: 'none' },
  },
  // Meta publishes neither a file of ranges nor a reverse DNS suffix.
  {
    token: 'Meta-ExternalAgent',
    operator: 'Meta',
    purpose: 'training',
    uaMatch: 'meta-externalagent',
    verify: { method: 'none' },
  },
  {
    token: 'Amazonbot',
    operator: 'Amazon',
    purpose: 'training',
    uaMatch: 'Amazonbot',
    verify: {
      method: 'ip-ranges',
      source: 'https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json',
    },
  },
  // No documentation of ByteDance's own was found.
  {
    token: 'Bytespider',
    operator: 'ByteDance',
    purpose: 'training',
    uaMatch: 'Bytespider',
    verify: { method: 'none' },
  },
  {
    token: 'CCBot',
    operator: 'Common Crawl',
    purpose: 'training',
    uaMatch: 'CCBot',
    verify: { method: 'ip-ranges', source: 'https://index.commoncrawl.org/ccbot.json' },
  },
  {
    token: 'DuckAssistBot',
    operator: 'DuckDuckGo',
    purpose: 'user',
    uaMatch: 'DuckAssistBot',
    verify: { method: 'ip-ranges', source: 'https://duckduckgo.com/duckassistbot.json' },
  },
  {
    token: 'MistralAI-User',
    operator: 'Mistral AI',
    purpose: 'user',
    uaMatch: 'MistralAI-User',
    verify: { method: 'ip-ranges', source: 'https://mistral.ai/mistralai-user-ips.json' },
  },
  {
    token: 'Meta-ExternalFetcher',
    operator: 'Meta',
    purpose: 'user',
    uaMatch: 'meta-externalfetcher',
    verify: { method: 'none' },
  },
  {
    token: 'Googlebot',
    operator: 'Google',
    purpose: 'engine',
    uaMatch: 'Googlebot',
    verify: {
      method: 'ip-ranges',
      source: 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json',
    },
  },
  {
    token: 'Bingbot',
    operator: 'Microsoft',
    purpose: 'engine',
    uaMatch: 'bingbot',
    verify: { method: 'reverse-dns', domains: ['.search.msn.com'] },
  },
  {
    token: 'Applebot',
    operator: 'Apple',
    purpose: 'engine',
    uaMatch: 'Applebot',
    verify: { method: 'ip-ranges', source: 'https://search.developer.apple.com/applebot.json' },
  },
];

/** The names robots.txt could turn away before 1.1 (the migration moves these from the settings). */
export const LEGACY_AI_CRAWLERS = BUILT_IN_CRAWLERS.slice(0, 14).map((crawler) => crawler.token);
