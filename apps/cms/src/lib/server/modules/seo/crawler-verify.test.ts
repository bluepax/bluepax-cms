// Verifying a crawler's visit and reading the operators' files of address ranges
// (docs/spec/README.md chapter 14, "AI 爬虫统计"; docs/adr/0057). The DNS is a stand-in here:
// nothing in this file leaves the machine.
import { matchCrawler, parseRanges } from '@bluepax/cms-client';
import { describe, expect, it, vi } from 'vitest';
import { BUILT_IN_CRAWLERS, LEGACY_AI_CRAWLERS, listedRanges } from './crawler-list.ts';
import { isCrawlerRangeList, MAX_CRAWLER_RANGES, rangesOfDocument } from './crawler-ranges-read.ts';
import { builtInRanges } from './crawler-ranges.ts';
import { CrawlerVerifier, type DnsLookups } from './crawler-verify.ts';
import { rangesOfFetch } from './crawlers.ts';

const noName = () => Object.assign(new Error('not found'), { code: 'ENOTFOUND' });

function dnsOf(
  names: Record<string, string[]>,
  addresses: Record<string, string[]>,
): DnsLookups & { reverse: ReturnType<typeof vi.fn>; forward: ReturnType<typeof vi.fn> } {
  return {
    reverse: vi.fn(async (address: string) => {
      const found = names[address];
      if (!found) throw noName();
      return found;
    }),
    forward: vi.fn(async (host: string) => {
      const found = addresses[host];
      if (!found) throw noName();
      return found;
    }),
  };
}

const byRanges = (ranges: string[] | null) => ({
  verifyMethod: 'ip-ranges' as const,
  ranges: ranges ? parseRanges(ranges) : null,
  domains: [],
});
const byDns = (...domains: string[]) => ({
  verifyMethod: 'reverse-dns' as const,
  ranges: null,
  domains,
});

describe('the built-in crawlers', () => {
  it('are forty-two, the fourteen of before 1.1 first and in their old order', () => {
    expect(BUILT_IN_CRAWLERS).toHaveLength(42);
    expect(LEGACY_AI_CRAWLERS).toHaveLength(14);
    // The names migration seo/0001 moves from the old setting.
    expect(LEGACY_AI_CRAWLERS).toEqual([
      'GPTBot',
      'OAI-SearchBot',
      'ChatGPT-User',
      'ClaudeBot',
      'Claude-SearchBot',
      'Claude-User',
      'PerplexityBot',
      'Perplexity-User',
      'Google-Extended',
      'Applebot-Extended',
      'Meta-ExternalAgent',
      'Amazonbot',
      'Bytespider',
      'CCBot',
    ]);
    const tokens = BUILT_IN_CRAWLERS.map((crawler) => crawler.token.toLowerCase());
    expect(new Set(tokens).size).toBe(42);
    // Search engines' own crawlers are never turned away one by one.
    expect(
      BUILT_IN_CRAWLERS.filter((crawler) => crawler.purpose === 'engine').map((c) => c.token),
    ).toEqual([
      'Googlebot',
      'Bingbot',
      'Applebot',
      'Baiduspider',
      'Sogou web spider',
      '360Spider',
      'YisouSpider',
      'PetalBot',
      'YandexBot',
      'DuckDuckBot',
      'BraveSearchBot',
    ]);
  });

  it('ship usable ranges for every crawler verified by ranges', () => {
    for (const crawler of BUILT_IN_CRAWLERS) {
      if (crawler.verify.method === 'ip-ranges') {
        expect(crawler.verify.source).toMatch(/^https:\/\//);
        const ranges = builtInRanges(crawler.verify.source);
        expect(isCrawlerRangeList(ranges), crawler.token).toBe(true);
        expect(() => parseRanges(ranges!)).not.toThrow();
      }
      if (crawler.verify.method === 'listed-ranges') {
        expect(crawler.verify.page).toMatch(/^https:\/\//);
        expect(crawler.verify.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(isCrawlerRangeList(listedRanges(crawler.token)?.ranges), crawler.token).toBe(true);
      }
      if (crawler.verify.method === 'reverse-dns') {
        expect(crawler.verify.domains.length).toBeGreaterThan(0);
        for (const domain of crawler.verify.domains) expect(domain).toMatch(/^\.[a-z0-9.-]+$/);
      }
      // A name that exists in robots.txt only cannot be verified.
      if (crawler.uaMatch === null) expect(crawler.verify.method).toBe('none');
    }
    expect(builtInRanges('https://example.com/unknown.json')).toBeNull();
    expect(builtInRanges(null)).toBeNull();
    expect(listedRanges('GPTBot')).toBeNull();
    expect(listedRanges('unknown')).toBeNull();
  });

  // The strings are those of the operators' pages, or of the kind they describe (docs/adr/0085).
  it.each([
    [
      'Baiduspider',
      'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
    ],
    [
      'Baiduspider',
      'Mozilla/5.0 (compatible; Baiduspider-render/2.0; +http://www.baidu.com/search/spider.html)',
    ],
    ['Sogou web spider', 'Sogou web spider/4.0'],
    ['360Spider', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Safari/537.36; 360Spider'],
    ['YisouSpider', 'Mozilla/5.0 (Windows NT 6.1) Chrome/69.0 YisouSpider/5.0 Safari/537.36'],
    [
      'PetalBot',
      'Mozilla/5.0 (compatible;PetalBot;+https://webmaster.petalsearch.com/site/petalbot)',
    ],
    ['YandexBot', 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)'],
    ['DuckDuckBot', 'DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)'],
    ['DuckAssistBot', 'DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)'],
    ['BraveSearchBot', 'BraveSearchBot/1.0 (+https://search.brave.com/help/brave-search-crawler)'],
    ['KimiBot', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; KimiBot/1.0'],
    ['Kimi-SearchBot', 'Mozilla/5.0 AppleWebKit/537.36; compatible; Kimi-SearchBot/1.0'],
    ['Kimi-User', 'Mozilla/5.0 AppleWebKit/537.36; compatible; Kimi-User/1.0'],
    ['HySpider', 'Mozilla/5.0 AppleWebKit/537.36; compatible; HySpider/1.0'],
    ['GoogleOther', 'Mozilla/5.0 (compatible; GoogleOther) Chrome/140.0 Safari/537.36'],
    ['GoogleOther', 'GoogleOther-Image/1.0'],
    ['Googlebot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'],
    ['Google-CloudVertexBot', 'Mozilla/5.0 (compatible; Google-CloudVertexBot)'],
    [
      'Google-Agent',
      'Mozilla/5.0 (X11; Linux x86_64) (KHTML, like Gecko; compatible; Google-Agent)',
    ],
    ['Google-GeminiNotebook', 'Mozilla/5.0 (X11) (compatible; Google-GeminiNotebook)'],
    ['Amzn-SearchBot', 'Mozilla/5.0 (KHTML, like Gecko; compatible; Amzn-SearchBot/0.1)'],
    ['Amzn-User', 'Mozilla/5.0 (KHTML, like Gecko; compatible; Amzn-User/0.1)'],
    ['OAI-SearchBot', 'Mozilla/5.0 (compatible; OAI-SearchBot/1.3; +https://openai.com/searchbot)'],
    ['MistralAI-Index', 'Mozilla/5.0 (compatible; MistralAI-Index/1.0)'],
    ['MistralAI-Training', 'Mozilla/5.0 (compatible; MistralAI-Training/1.0)'],
    ['MistralAI-User', 'Mozilla/5.0 (compatible; MistralAI-User/1.0)'],
    ['Meta-WebIndexer', 'meta-webindexer/1.1'],
    ['Claude-Agent', 'Mozilla/5.0 (X11) (KHTML, like Gecko; compatible; Claude-Agent/1.0)'],
  ])('tell %s from the others by %s', (token, userAgent) => {
    const rules = BUILT_IN_CRAWLERS.flatMap((crawler) =>
      crawler.uaMatch === null ? [] : [{ token: crawler.token, match: crawler.uaMatch }],
    );
    expect(matchCrawler(userAgent, rules)?.token).toBe(token);
  });
});

describe('reading a file of address ranges', () => {
  it('takes ranges and single addresses wherever the document keeps them', () => {
    expect(
      rangesOfDocument({
        creationTime: '2026-12-24T00:00:00.000000',
        prefixes: [
          { ipv4Prefix: '198.51.100.0/24' },
          { ipv6Prefix: '2001:DB8:1::/48' },
          { ipv4Prefix: '198.51.100.0/24' },
        ],
      }),
    ).toEqual(['198.51.100.0/24', '2001:db8:1::/48']);
    // Amazon's shape: single addresses, no mask.
    expect(rangesOfDocument({ prefixes: [{ ip_prefix: '203.0.113.7' }, '2001:db8::1'] })).toEqual([
      '203.0.113.7/32',
      '2001:db8::1/128',
    ]);
  });

  it('refuses a file without ranges, with too many, or with one too wide', () => {
    expect(rangesOfDocument({ note: 'nothing here', version: '1.2' })).toBeNull();
    expect(rangesOfDocument([])).toBeNull();
    expect(rangesOfDocument({ prefixes: ['198.51.100.0/24', '0.0.0.0/0'] })).toBeNull();
    expect(rangesOfDocument({ prefixes: ['10.0.0.0/7'] })).toBeNull();
    expect(rangesOfDocument({ prefixes: ['::/0'] })).toBeNull();
    expect(rangesOfDocument({ prefixes: ['2001:db8::/15'] })).toBeNull();
    const many = Array.from(
      { length: MAX_CRAWLER_RANGES + 1 },
      (_, i) => `198.${Math.floor(i / 256) % 256}.${i % 256}.1`,
    );
    expect(rangesOfDocument(many)).toBeNull();
    expect(rangesOfDocument(many.slice(0, 10))).toHaveLength(10);
  });

  it('judges a stored list the same way', () => {
    expect(isCrawlerRangeList(['198.51.100.0/24', '2001:db8::/32'])).toBe(true);
    expect(isCrawlerRangeList([])).toBe(false);
    expect(isCrawlerRangeList(['0.0.0.0/0'])).toBe(false);
    expect(isCrawlerRangeList(['198.51.100.7'])).toBe(false);
    expect(isCrawlerRangeList('198.51.100.0/24')).toBe(false);
    expect(isCrawlerRangeList([1, 2])).toBe(false);
  });

  it('says why an answer cannot be used', () => {
    const answer = (status: number, body: string, truncated = false) =>
      rangesOfFetch({
        ok: true,
        response: { status, headers: {}, body: Buffer.from(body), truncated },
      } as never);
    expect(answer(200, '{"prefixes":[{"ipv4Prefix":"198.51.100.0/24"}]}')).toEqual({
      ok: true,
      ranges: ['198.51.100.0/24'],
    });
    expect(answer(404, 'gone')).toEqual({ ok: false, error: 'http_error' });
    expect(answer(200, '{"prefixes":[', true)).toEqual({ ok: false, error: 'too_large' });
    expect(answer(200, '<html>')).toEqual({ ok: false, error: 'not_json' });
    expect(answer(200, '{"prefixes":[]}')).toEqual({ ok: false, error: 'not_ranges' });
    expect(rangesOfFetch({ ok: false, error: 'timeout' } as never)).toEqual({
      ok: false,
      error: 'timeout',
    });
    expect(rangesOfFetch({ ok: false, error: 'address_not_allowed' } as never)).toEqual({
      ok: false,
      error: 'address_not_allowed',
    });
    expect(rangesOfFetch({ ok: false, error: 'network' } as never)).toEqual({
      ok: false,
      error: 'unreachable',
    });
  });
});

describe('verifying a visit', () => {
  it('goes by the published ranges', async () => {
    const verifier = new CrawlerVerifier({ dns: dnsOf({}, {}) });
    const crawler = byRanges(['198.51.100.0/24', '2001:db8:1::/48']);
    expect(await verifier.verify(crawler, '198.51.100.7')).toEqual({
      verified: true,
      reason: 'ip_range',
    });
    expect(await verifier.verify(crawler, '2001:DB8:1::5')).toMatchObject({ verified: true });
    expect(await verifier.verify(crawler, '203.0.113.7')).toEqual({
      verified: false,
      reason: 'not_in_ranges',
    });
    expect(await verifier.verify(byRanges(null), '198.51.100.7')).toEqual({
      verified: false,
      reason: 'no_ranges',
    });
  });

  it('never verifies without a method or without an address', async () => {
    const verifier = new CrawlerVerifier({ dns: dnsOf({}, {}) });
    const none = { verifyMethod: 'none' as const, ranges: null, domains: [] };
    expect(await verifier.verify(none, '198.51.100.7')).toEqual({
      verified: false,
      reason: 'no_method',
    });
    for (const address of [null, undefined, '', 'not an address', '198.51.100.7, 10.0.0.1']) {
      expect(await verifier.verify(byRanges(['198.51.100.0/24']), address)).toEqual({
        verified: false,
        reason: 'no_address',
      });
    }
  });

  it('asks the DNS both ways for a crawler verified by host name', async () => {
    const dns = dnsOf(
      {
        '203.0.113.10': ['msnbot-203-0-113-10.search.msn.com.'],
        // The name is under the suffix but leads elsewhere: a forged PTR record.
        '203.0.113.20': ['fake.search.msn.com'],
        // A name of somebody else.
        '203.0.113.30': ['host.example.net', 'search.msn.com.example.net'],
        '2001:db8::10': ['v6.search.msn.com'],
      },
      {
        'msnbot-203-0-113-10.search.msn.com': ['203.0.113.10'],
        'fake.search.msn.com': ['198.51.100.99'],
        'v6.search.msn.com': ['2001:DB8:0::10'],
      },
    );
    const verifier = new CrawlerVerifier({ dns });
    const bing = byDns('.search.msn.com');
    expect(await verifier.verify(bing, '203.0.113.10')).toEqual({
      verified: true,
      reason: 'reverse_dns',
    });
    expect(await verifier.verify(bing, '2001:db8::10')).toMatchObject({ verified: true });
    expect(dns.forward).toHaveBeenLastCalledWith('v6.search.msn.com', 6);
    expect(await verifier.verify(bing, '203.0.113.20')).toEqual({
      verified: false,
      reason: 'dns_mismatch',
    });
    expect(await verifier.verify(bing, '203.0.113.30')).toMatchObject({ reason: 'dns_mismatch' });
    // No PTR record at all.
    expect(await verifier.verify(bing, '203.0.113.40')).toMatchObject({ reason: 'dns_mismatch' });
    expect(await verifier.verify(byDns(), '203.0.113.10')).toMatchObject({
      reason: 'dns_mismatch',
    });
  });

  it('keeps what the DNS said, a failure only briefly, and asks once for the same address', async () => {
    let now = 1_000_000;
    const dns = dnsOf(
      { '203.0.113.10': ['a.search.msn.com'] },
      { 'a.search.msn.com': ['203.0.113.10'] },
    );
    const verifier = new CrawlerVerifier({ dns, now: () => now });
    const bing = byDns('.search.msn.com');
    const both = await Promise.all([
      verifier.verify(bing, '203.0.113.10'),
      verifier.verify(bing, '203.0.113.10'),
    ]);
    expect(both.every((verdict) => verdict.verified)).toBe(true);
    expect(dns.reverse).toHaveBeenCalledTimes(1);
    now += 5 * 60 * 60 * 1000;
    await verifier.verify(bing, '203.0.113.10');
    expect(dns.reverse).toHaveBeenCalledTimes(1);
    now += 2 * 60 * 60 * 1000;
    await verifier.verify(bing, '203.0.113.10');
    expect(dns.reverse).toHaveBeenCalledTimes(2);

    dns.reverse.mockRejectedValueOnce(Object.assign(new Error('fail'), { code: 'ESERVFAIL' }));
    expect(await verifier.verify(bing, '203.0.113.50')).toEqual({
      verified: false,
      reason: 'dns_failed',
    });
    const calls = dns.reverse.mock.calls.length;
    await verifier.verify(bing, '203.0.113.50');
    expect(dns.reverse).toHaveBeenCalledTimes(calls);
    now += 61 * 1000;
    expect(await verifier.verify(bing, '203.0.113.50')).toMatchObject({ reason: 'dns_mismatch' });
    expect(dns.reverse).toHaveBeenCalledTimes(calls + 1);
  });

  it('gives up after the time allowed', async () => {
    const dns: DnsLookups = {
      reverse: () => new Promise(() => {}),
      forward: async () => [],
    };
    const verifier = new CrawlerVerifier({ dns, timeoutMs: 20 });
    const started = Date.now();
    expect(await verifier.verify(byDns('.search.msn.com'), '203.0.113.10')).toEqual({
      verified: false,
      reason: 'dns_timeout',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
