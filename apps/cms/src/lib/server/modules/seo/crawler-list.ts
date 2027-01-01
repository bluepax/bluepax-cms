// The crawlers every instance knows (docs/spec/README.md chapter 14, "AI 爬虫统计";
// docs/adr/0057). The list follows the version: each start rewrites the rules of these rows
// (`syncBuiltInCrawlers`), so an admin cannot change them and only decides, per crawler,
// whether robots.txt turns it away and whether its visits are counted.
//
// Every entry was checked against its operator's own documentation: the first twenty on
// 2026-12-24 (the pages are listed in docs/adr/0057), the others and Bytespider on 2027-01-01
// (docs/adr/0085). A name only third parties report is not listed. Checked were the token as it appears in the User-Agent, and how the
// operator lets a site verify a visit — a published file of address ranges, a reverse DNS
// suffix, or neither. Where an operator documents both, the address ranges are used: they need
// no DNS lookup while an event is taken in. Bing's file has not changed since 2024-01, so
// Bingbot uses reverse DNS.
import type { CrawlerPurpose } from '@bluepax/db';

export type CrawlerVerification =
  | { method: 'ip-ranges'; source: string }
  /** Ranges the operator lists on a page for people, not in a file: copied, never refreshed. */
  | { method: 'listed-ranges'; page: string; checkedOn: string; ranges: readonly string[] }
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
const MOONSHOT = 'Moonshot AI';
/** One file for Anthropic's three crawlers: the addresses do not tell them apart. */
const ANTHROPIC_RANGES = 'https://claude.com/crawling/bots.json';

/**
 * In the order of the list: first the fourteen robots.txt could turn away before 1.1, in their
 * old order — robots.txt lists the blocked ones in this order, so it reads the same after the
 * upgrade — then the ones 1.1 added, then those of 2027-01-01. New ones go to the end.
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
  // Documented as the crawler of Toutiao Search. Its host names do not resolve back, so the
  // ranges on the page are used; visits from elsewhere under its name stay unverified.
  {
    token: 'Bytespider',
    operator: 'ByteDance',
    purpose: 'training',
    uaMatch: 'Bytespider',
    verify: {
      method: 'listed-ranges',
      page: 'https://zhanzhang.toutiao.com/docs/intro/26899',
      checkedOn: '2027-01-01',
      ranges: [
        '60.8.123.0/24',
        '60.8.151.0/24',
        '110.249.201.0/24',
        '110.249.202.0/24',
        '111.225.148.0/24',
        '111.225.149.0/24',
        '220.243.135.0/24',
        '220.243.136.0/24',
        '220.243.188.0/24',
        '220.243.189.0/24',
      ],
    },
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
  // The list grew on 2027-01-01 (docs/adr/0085). Its variants (`Baiduspider-render`, `-image`, …)
  // contain the name and count with it.
  {
    token: 'Baiduspider',
    operator: 'Baidu',
    purpose: 'engine',
    uaMatch: 'Baiduspider',
    verify: { method: 'reverse-dns', domains: ['.baidu.com', '.baidu.jp'] },
  },
  // Sogou documents a reverse lookup only: its host names do not resolve back to the address, and
  // whoever owns an address can name it anything, so that alone verifies nothing.
  {
    token: 'Sogou web spider',
    operator: 'Sogou',
    purpose: 'engine',
    uaMatch: 'Sogou web spider',
    verify: { method: 'none' },
  },
  {
    token: '360Spider',
    operator: '360',
    purpose: 'engine',
    uaMatch: '360Spider',
    verify: {
      method: 'listed-ranges',
      page: 'https://www.so.com/help/spider_ip.html',
      checkedOn: '2027-01-01',
      ranges: [
        '42.236.10.0/24',
        '42.236.12.0/24',
        '42.236.17.0/24',
        '42.236.101.0/24',
        '180.153.236.0/24',
        '180.163.220.0/24',
      ],
    },
  },
  // Shenma names the crawler but no way to verify it; the host names of its addresses are in its own
  // domain and resolve back, which is what a reverse DNS check asks for.
  {
    token: 'YisouSpider',
    operator: 'Shenma (Alibaba)',
    purpose: 'engine',
    uaMatch: 'yisouspider',
    verify: { method: 'reverse-dns', domains: ['.crawl.sm.cn'] },
  },
  // Some of its addresses do not resolve back and count as unverified.
  {
    token: 'PetalBot',
    operator: 'Huawei',
    purpose: 'engine',
    uaMatch: 'PetalBot',
    verify: { method: 'reverse-dns', domains: ['.petalsearch.com'] },
  },
  {
    token: 'YandexBot',
    operator: 'Yandex',
    purpose: 'engine',
    uaMatch: 'YandexBot',
    verify: { method: 'reverse-dns', domains: ['.yandex.ru', '.yandex.net', '.yandex.com'] },
  },
  {
    token: 'DuckDuckBot',
    operator: 'DuckDuckGo',
    purpose: 'engine',
    uaMatch: 'DuckDuckBot',
    verify: { method: 'ip-ranges', source: 'https://duckduckgo.com/duckduckbot.json' },
  },
  {
    token: 'BraveSearchBot',
    operator: 'Brave',
    purpose: 'engine',
    uaMatch: 'BraveSearchBot',
    verify: { method: 'ip-ranges', source: 'https://search.brave.com/crawler/bravesearchbot.json' },
  },
  // Kimi's page names the files on www.kimi.com, which redirects to www.kimi.ai outside China;
  // ranges are read without following redirects.
  {
    token: 'KimiBot',
    operator: MOONSHOT,
    purpose: 'training',
    uaMatch: 'KimiBot',
    verify: { method: 'ip-ranges', source: 'https://www.kimi.ai/policies/kimibot.json' },
  },
  {
    token: 'Kimi-SearchBot',
    operator: MOONSHOT,
    purpose: 'search',
    uaMatch: 'Kimi-SearchBot',
    verify: { method: 'ip-ranges', source: 'https://www.kimi.ai/policies/kimi-searchbot.json' },
  },
  {
    token: 'Kimi-User',
    operator: MOONSHOT,
    purpose: 'user',
    uaMatch: 'Kimi-User',
    verify: { method: 'ip-ranges', source: 'https://www.kimi.ai/policies/kimi-user.json' },
  },
  {
    token: 'HySpider',
    operator: 'Tencent',
    purpose: 'training',
    uaMatch: 'HySpider',
    verify: { method: 'ip-ranges', source: 'https://hy.tencent.com/policy/hyspider.json' },
  },
  // Used by product teams for research and development, training included: no single purpose.
  {
    token: 'GoogleOther',
    operator: 'Google',
    purpose: 'other',
    uaMatch: 'GoogleOther',
    verify: {
      method: 'ip-ranges',
      source: 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json',
    },
  },
  // Crawls a site at the request of its owner, who builds an agent with Vertex AI.
  {
    token: 'Google-CloudVertexBot',
    operator: 'Google',
    purpose: 'other',
    uaMatch: 'Google-CloudVertexBot',
    verify: {
      method: 'ip-ranges',
      source: 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json',
    },
  },
  {
    token: 'Google-Agent',
    operator: 'Google',
    purpose: 'user',
    uaMatch: 'Google-Agent',
    verify: {
      method: 'ip-ranges',
      source: 'https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json',
    },
  },
  // Google does not say which of its two files of user-triggered fetchers holds its addresses.
  {
    token: 'Google-GeminiNotebook',
    operator: 'Google',
    purpose: 'user',
    uaMatch: 'Google-GeminiNotebook',
    verify: { method: 'none' },
  },
  {
    token: 'Amzn-SearchBot',
    operator: 'Amazon',
    purpose: 'search',
    uaMatch: 'Amzn-SearchBot',
    verify: {
      method: 'ip-ranges',
      source: 'https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json',
    },
  },
  {
    token: 'Amzn-User',
    operator: 'Amazon',
    purpose: 'user',
    uaMatch: 'Amzn-User',
    verify: {
      method: 'ip-ranges',
      source: 'https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json',
    },
  },
  {
    token: 'MistralAI-Index',
    operator: 'Mistral AI',
    purpose: 'search',
    uaMatch: 'MistralAI-Index',
    verify: { method: 'ip-ranges', source: 'https://mistral.ai/mistralai-index-ips.json' },
  },
  {
    token: 'MistralAI-Training',
    operator: 'Mistral AI',
    purpose: 'training',
    uaMatch: 'MistralAI-Training',
    verify: { method: 'none' },
  },
  {
    token: 'Meta-WebIndexer',
    operator: 'Meta',
    purpose: 'search',
    uaMatch: 'meta-webindexer',
    verify: { method: 'none' },
  },
  // Its addresses are published as TOML (https://claude.com/.well-known/sail), which is not read.
  {
    token: 'Claude-Agent',
    operator: ANTHROPIC,
    purpose: 'user',
    uaMatch: 'Claude-Agent',
    verify: { method: 'none' },
  },
];

/** The ranges the version carries for a built-in crawler whose operator has no file of them. */
export function listedRanges(
  token: string,
): { ranges: string[]; page: string; checkedOn: string } | null {
  const verify = BUILT_IN_CRAWLERS.find((crawler) => crawler.token === token)?.verify;
  return verify?.method === 'listed-ranges'
    ? { ranges: [...verify.ranges], page: verify.page, checkedOn: verify.checkedOn }
    : null;
}

/** The names robots.txt could turn away before 1.1 (the migration moves these from the settings). */
export const LEGACY_AI_CRAWLERS = BUILT_IN_CRAWLERS.slice(0, 14).map((crawler) => crawler.token);
