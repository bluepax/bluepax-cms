import { describe, expect, it, vi } from 'vitest';
import { createCrawlerMatcher, matchCrawler, type CrawlerMatchRule } from './crawlers.ts';
import { CRAWLERS_TTL_MS } from './seo-constants.ts';

const RULES: CrawlerMatchRule[] = [
  { token: 'GPTBot', match: 'GPTBot' },
  { token: 'Bingbot', match: 'bingbot' },
  { token: 'Applebot', match: 'Applebot' },
  { token: 'Applebot-Extended', match: 'Applebot-Extended' },
];
const GPTBOT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3)';

describe('matchCrawler', () => {
  it('finds the crawler whose text the User-Agent contains, ignoring case', () => {
    expect(matchCrawler(GPTBOT, RULES)?.token).toBe('GPTBot');
    expect(matchCrawler('mozilla/5.0 (compatible; gptbot/1.3)', RULES)?.token).toBe('GPTBot');
    expect(
      matchCrawler('Mozilla/5.0 (compatible; BingBot/2.0; +http://www.bing.com/bingbot.htm)', RULES)
        ?.token,
    ).toBe('Bingbot');
    expect(matchCrawler('Mozilla/5.0 (Windows NT 10.0) Chrome/140.0', RULES)).toBeNull();
  });

  it('lets the longest text win', () => {
    expect(matchCrawler('Mozilla/5.0 (Applebot-Extended/0.1)', RULES)?.token).toBe(
      'Applebot-Extended',
    );
    expect(matchCrawler('Mozilla/5.0 (Applebot/0.1)', RULES)?.token).toBe('Applebot');
    expect(matchCrawler('Mozilla/5.0 (Applebot-Extended/0.1)', [...RULES].reverse())?.token).toBe(
      'Applebot-Extended',
    );
  });

  it('matches nothing without a User-Agent or with an empty rule', () => {
    expect(matchCrawler(null, RULES)).toBeNull();
    expect(matchCrawler(undefined, RULES)).toBeNull();
    expect(matchCrawler('', RULES)).toBeNull();
    expect(matchCrawler(GPTBOT, [])).toBeNull();
    expect(matchCrawler(GPTBOT, [{ token: 'Empty', match: '' }])).toBeNull();
  });
});

describe('createCrawlerMatcher', () => {
  const source = (answers: (() => Promise<unknown>)[]) => {
    const getCrawlers = vi.fn(() => {
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      return next() as Promise<{ reporting: boolean; crawlers: CrawlerMatchRule[] }>;
    });
    return { getCrawlers };
  };

  it('reads the list once an hour and for requests arriving together once', async () => {
    let now = 1_000_000;
    const cms = source([async () => ({ reporting: true, crawlers: RULES })]);
    const crawlers = createCrawlerMatcher(cms, { now: () => now });
    const [first, second] = await Promise.all([crawlers.match(GPTBOT), crawlers.match('Chrome')]);
    expect(first).toEqual({ token: 'GPTBot', match: 'GPTBot' });
    expect(second).toBeNull();
    expect(await crawlers.reporting()).toBe(true);
    expect(cms.getCrawlers).toHaveBeenCalledTimes(1);
    now += CRAWLERS_TTL_MS - 1;
    await crawlers.match(GPTBOT);
    expect(cms.getCrawlers).toHaveBeenCalledTimes(1);
    now += 1;
    await crawlers.match(GPTBOT);
    expect(cms.getCrawlers).toHaveBeenCalledTimes(2);
  });

  it('matches nothing while the CMS does not record visits', async () => {
    let now = 0;
    const cms = source([
      async () => ({ reporting: false, crawlers: RULES }),
      async () => ({ reporting: true, crawlers: RULES }),
    ]);
    const crawlers = createCrawlerMatcher(cms, { now: () => now, ttlMs: 1000 });
    expect(await crawlers.match(GPTBOT)).toBeNull();
    expect(await crawlers.reporting()).toBe(false);
    now += 1000;
    expect(await crawlers.match(GPTBOT)).toMatchObject({ token: 'GPTBot' });
  });

  it('never throws: nothing matches until a read succeeds, and a list read earlier stays', async () => {
    let now = 0;
    const cms = source([
      // A CMS older than 1.1 has no such endpoint.
      async () => {
        throw new Error('404');
      },
      async () => ({ reporting: true, crawlers: [...RULES, { token: 7 }, null] }),
      async () => {
        throw new Error('unreachable');
      },
      async () => ({ nonsense: true }),
    ]);
    const crawlers = createCrawlerMatcher(cms, { now: () => now, ttlMs: 1000, retryMs: 100 });
    expect(await crawlers.match(GPTBOT)).toBeNull();
    expect(await crawlers.reporting()).toBe(false);
    // Not asked again before the retry time.
    now += 99;
    await crawlers.match(GPTBOT);
    expect(cms.getCrawlers).toHaveBeenCalledTimes(1);
    now += 1;
    expect(await crawlers.match(GPTBOT)).toMatchObject({ token: 'GPTBot' });
    // Entries that are no rules are left out.
    expect(await crawlers.match('7')).toBeNull();
    now += 1000;
    expect(await crawlers.match(GPTBOT)).toMatchObject({ token: 'GPTBot' });
    expect(cms.getCrawlers).toHaveBeenCalledTimes(3);
    now += 100;
    expect(await crawlers.match(GPTBOT)).toMatchObject({ token: 'GPTBot' });
    expect(cms.getCrawlers).toHaveBeenCalledTimes(4);
  });
});
