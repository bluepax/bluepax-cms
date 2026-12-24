// Recognising crawlers on a frontend (docs/spec/README.md chapter 14, "AI 爬虫统计";
// docs/adr/0057). The CMS keeps the list of crawlers and hands out the ones it counts
// (`GET /seo/crawlers`); the frontend compares each request's User-Agent with it and reports
// the requests that match (`crawlerVisitEvent`, `reportCrawlerVisit`). The CMS verifies them
// itself, so nothing here judges whether a crawler is genuine. No runtime dependency.
import { CRAWLERS_TTL_MS } from './seo-constants.ts';

/** A crawler as `GET /seo/crawlers` lists it. */
export interface CrawlerMatchRule {
  /** The name of the crawler, e.g. `GPTBot`. */
  token: string;
  /** The text a User-Agent of the crawler contains; compared ignoring case. */
  match: string;
}

/**
 * The crawler a User-Agent belongs to, or null. When several rules match, the longest wins, so
 * a rule for `Foo-Extended` beats one for `Foo`.
 */
export function matchCrawler<T extends CrawlerMatchRule>(
  userAgent: string | null | undefined,
  crawlers: readonly T[],
): T | null {
  if (!userAgent) return null;
  const agent = userAgent.toLowerCase();
  let found: T | null = null;
  for (const crawler of crawlers) {
    const match = crawler.match.toLowerCase();
    if (match === '' || !agent.includes(match)) continue;
    if (found === null || match.length > found.match.length) found = crawler;
  }
  return found;
}

/** What the matcher reads the list from: a `CmsClient`, or anything with its `getCrawlers`. */
export interface CrawlerSource {
  getCrawlers(): Promise<{ reporting: boolean; crawlers: CrawlerMatchRule[] }>;
}

export interface CrawlerMatcherOptions {
  /** How long the list read from the CMS is used before asking again; one hour unless given. */
  ttlMs?: number;
  /** After a failed read, how long until the next try; five minutes unless given. */
  retryMs?: number;
  /** The clock; tests pass their own. */
  now?: () => number;
}

export interface CrawlerMatcher {
  /**
   * The crawler a request belongs to; null when it is none, and also while the CMS does not
   * record crawler visits — so a non-null answer always means "report this request".
   */
  match(userAgent: string | null | undefined): Promise<CrawlerMatchRule | null>;
  /** Whether the CMS records `crawler_visit` and `redirect_hit` events now. */
  reporting(): Promise<boolean>;
}

/**
 * Makes the functions a frontend server calls per request to learn whether it comes from a
 * crawler the CMS counts. The list is read from the CMS (`GET /seo/crawlers`), kept for an hour
 * and reused whenever the CMS cannot be reached; until the first read succeeds nothing matches
 * and nothing is to be reported (a CMS older than 1.1 has no such list). It never throws.
 *
 * ```ts
 * const crawlers = createCrawlerMatcher(cms);
 * const crawler = await crawlers.match(request.headers.get('user-agent'));
 * if (crawler) queue(crawlerVisitEvent({ path, status, userAgent, ip }));
 * ```
 */
export function createCrawlerMatcher(
  client: CrawlerSource,
  options: CrawlerMatcherOptions = {},
): CrawlerMatcher {
  const { ttlMs = CRAWLERS_TTL_MS, retryMs = 5 * 60 * 1000, now = Date.now } = options;
  let list: { reporting: boolean; crawlers: CrawlerMatchRule[] } = {
    reporting: false,
    crawlers: [],
  };
  let nextRead = 0;
  let reading: Promise<void> | null = null;
  const read = async () => {
    try {
      const answer = await client.getCrawlers();
      if (typeof answer.reporting !== 'boolean' || !Array.isArray(answer.crawlers)) {
        throw new TypeError('not a list of crawlers');
      }
      list = {
        reporting: answer.reporting,
        crawlers: answer.crawlers.filter(
          (rule) => typeof rule?.token === 'string' && typeof rule?.match === 'string',
        ),
      };
      nextRead = now() + ttlMs;
    } catch {
      nextRead = now() + retryMs;
    } finally {
      reading = null;
    }
  };
  const current = async () => {
    if (now() >= nextRead) await (reading ??= read());
    return list;
  };
  return {
    async match(userAgent) {
      const { reporting, crawlers } = await current();
      return reporting ? matchCrawler(userAgent, crawlers) : null;
    },
    async reporting() {
      return (await current()).reporting;
    },
  };
}
