// What the frontend reports for the dashboards (docs/spec/README.md chapters 14, 17 and 25;
// docs/adr/0057): visits of crawlers — counted per day without an address, kept one by one for
// 30 days, verified as they come in — and hits of 301 entries; the limits per day, the two
// panels' numbers and the clean-up. The DNS is a stand-in. Needs PostgreSQL (TEST_DATABASE_URL).
import { fileURLToPath } from 'node:url';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { CrawlerVerifier } from '../seo/crawler-verify.ts';
import { listCrawlers, saveCrawlerTicks } from '../seo/crawlers.ts';
import { deleteRedirect, listRedirects, saveRedirect } from '../seo/redirects.ts';
import {
  cleanupCrawlerData,
  COUNTS_KEEP_DAYS,
  crawlerReport,
  eventTime,
  listCrawlerVisits,
  VISITS_LISTED,
  VISITS_PAGES,
  MAX_COMBINATIONS_PER_DAY,
  MAX_VISITS_PER_DAY,
  OVERFLOW_PATH,
  recordCrawlerVisits,
  recordRedirectHits,
  redirectHitsHealth,
  VISITS_KEEP_DAYS,
  VISITS_PAGE_SIZE,
  type CrawlerVisitEvent,
} from './crawler-stats.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

const NOW = new Date('2026-12-24T10:00:00Z');
const DAY = 86_400_000;
/** Inside the ranges shipped for GPTBot and for ClaudeBot. */
const OPENAI_IP = '20.171.206.5';
const ANTHROPIC_IP = '216.73.216.9';
const BING_IP = '203.0.113.10';
const GPTBOT =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)';
const CLAUDEBOT = 'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)';
const BINGBOT = 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)';
const META =
  'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)';

const verifier = new CrawlerVerifier({
  dns: {
    reverse: async (address) => {
      if (address === BING_IP) return ['msnbot-203-0-113-10.search.msn.com'];
      throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
    },
    forward: async (host) => {
      if (host === 'msnbot-203-0-113-10.search.msn.com') return [BING_IP];
      throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
    },
  },
});

describe('eventTime', () => {
  it("uses an event's own time only when it is plausible", () => {
    const at = (value: string | null | undefined) => eventTime(value, NOW).toISOString();
    expect(at('2026-12-24T09:59:00Z')).toBe('2026-12-24T09:59:00.000Z');
    expect(at('2026-12-23T10:00:00.000Z')).toBe('2026-12-23T10:00:00.000Z');
    // Older than a day, or from the future: the time of the report.
    expect(at('2026-12-23T09:59:59Z')).toBe(NOW.toISOString());
    expect(at('2026-12-24T10:06:00Z')).toBe(NOW.toISOString());
    // Clocks differ by a little: not later than now.
    expect(at('2026-12-24T10:03:00Z')).toBe(NOW.toISOString());
    for (const value of [null, undefined, '', 'yesterday'])
      expect(at(value)).toBe(NOW.toISOString());
  });
});

describe.skipIf(!baseUrl)('insights: crawler visits and 301 hits', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let admin: { id: string; ip: string };
  const h = schema.crawlerHitsDaily;
  const v = schema.crawlerVisits;
  const d = schema.redirectHitsDaily;

  const record = (events: CrawlerVisitEvent[], now = NOW) =>
    recordCrawlerVisits(db, events, { now, verifier });
  const visit = (patch: Partial<CrawlerVisitEvent> = {}): CrawlerVisitEvent => ({
    path: '/en/about',
    status: 200,
    userAgent: GPTBOT,
    ip: OPENAI_IP,
    ...patch,
  });
  const counts = async () =>
    (
      await db
        .select({
          day: h.day,
          crawler: h.crawler,
          path: h.path,
          status: h.status,
          verified: h.verified,
          hits: h.hits,
        })
        .from(h)
        .orderBy(asc(h.day), asc(h.crawler), asc(h.path), asc(h.status), asc(h.verified))
    ).map(
      (row) => `${row.day} ${row.crawler} ${row.path} ${row.status} ${row.verified} ${row.hits}`,
    );

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'crawler_stats'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Blog',
      contentLanguages: ['en'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://www.example.com',
    });
    const { adminId } = await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    admin = { id: adminId!, ip: '203.0.113.7' };
  });

  beforeEach(async () => {
    await db.delete(h);
    await db.delete(v);
    await db.delete(d);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('counts the visits of counted crawlers and verifies each', async () => {
    expect(
      await record([
        visit({ path: '/EN/About/?utm_source=x#top', at: '2026-12-24T09:00:00Z' }),
        visit({ at: '2026-12-24T09:30:00Z' }),
        // The same User-Agent from an address that is not OpenAI's: a forged visit.
        visit({ ip: '198.51.100.99' }),
        visit({ ip: null }),
        visit({ path: '/', status: 304, userAgent: CLAUDEBOT, ip: ANTHROPIC_IP }),
        visit({ path: '/en/missing', status: 404, userAgent: BINGBOT, ip: BING_IP }),
        visit({ userAgent: BINGBOT, ip: '203.0.113.99' }),
        // No way to verify this one.
        visit({ userAgent: META, ip: '198.51.100.5' }),
        // Yesterday's visit, reported today.
        visit({ at: '2026-12-23T23:59:00Z' }),
        // Not counted: nobody's User-Agent, no usable path, no status code.
        visit({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0' }),
        visit({ userAgent: null }),
        visit({ path: 'not a path' }),
        visit({ path: '*' }),
        visit({ status: null }),
        visit({ status: 99 }),
      ]),
    ).toBe(9);
    expect(await counts()).toEqual([
      '2026-12-23 GPTBot /en/about 200 true 1',
      '2026-12-24 Bingbot /en/about 200 false 1',
      '2026-12-24 Bingbot /en/missing 404 true 1',
      '2026-12-24 ClaudeBot / 304 true 1',
      '2026-12-24 GPTBot /en/about 200 false 2',
      '2026-12-24 GPTBot /en/about 200 true 2',
      '2026-12-24 Meta-ExternalAgent /en/about 200 false 1',
    ]);
    const [row] = await db
      .select({ last: h.lastSeenAt })
      .from(h)
      .where(sql`${h.day} = '2026-12-24' and ${h.crawler} = 'GPTBot' and ${h.verified}`);
    expect(row!.last.toISOString()).toBe('2026-12-24T09:30:00.000Z');

    const kept = await db.select().from(v).orderBy(asc(v.id));
    expect(kept).toHaveLength(9);
    expect(
      kept.map((entry) => `${entry.crawler} ${entry.ip} ${entry.verified} ${entry.reason}`),
    ).toEqual([
      // The earlier day is written first: days go in their order (docs/adr/0062).
      `GPTBot ${OPENAI_IP} true ip_range`,
      `GPTBot ${OPENAI_IP} true ip_range`,
      `GPTBot ${OPENAI_IP} true ip_range`,
      'GPTBot 198.51.100.99 false not_in_ranges',
      'GPTBot null false no_address',
      `ClaudeBot ${ANTHROPIC_IP} true ip_range`,
      `Bingbot ${BING_IP} true reverse_dns`,
      'Bingbot 203.0.113.99 false dns_mismatch',
      'Meta-ExternalAgent 198.51.100.5 false no_method',
    ]);
    expect(kept[0]!.at.toISOString()).toBe('2026-12-23T23:59:00.000Z');
    expect(kept[1]).toMatchObject({ path: '/en/about', status: 200, userAgent: GPTBOT });
    expect(kept[1]!.at.toISOString()).toBe('2026-12-24T09:00:00.000Z');

    // Another request adds to the same rows.
    expect(await record([visit(), visit({ status: 500 })])).toBe(2);
    expect(await counts()).toContain('2026-12-24 GPTBot /en/about 200 true 3');
    expect(await counts()).toContain('2026-12-24 GPTBot /en/about 500 true 1');
    expect(await record([])).toBe(0);
  });

  it('counts only the crawlers the list counts, and cuts what is too long', async () => {
    const all = await listCrawlers(db);
    const gptbot = all.find((crawler) => crawler.token === 'GPTBot')!;
    const tracked = all.filter((crawler) => crawler.tracked).map((crawler) => crawler.id);
    await saveCrawlerTicks(
      db,
      { tracked: tracked.filter((id) => id !== gptbot.id), blocked: [] },
      admin,
    );
    expect(await record([visit(), visit({ userAgent: CLAUDEBOT, ip: ANTHROPIC_IP })])).toBe(1);
    expect(await counts()).toEqual(['2026-12-24 ClaudeBot /en/about 200 true 1']);
    await saveCrawlerTicks(db, { tracked, blocked: [] }, admin);

    await record([visit({ userAgent: `GPTBot\u0000\n${'x'.repeat(900)}` })]);
    const [long] = await db.select().from(v).where(eq(v.crawler, 'GPTBot'));
    expect(long!.userAgent).toHaveLength(500);
    expect(long!.userAgent).toMatch(/^GPTBot {2}x+$/);
  });

  it('leaves out a path too long for an index, and counts the rest of the batch', async () => {
    // 999 different Han characters: under the limit of 1,000 characters, but 3,000 bytes that
    // do not compress - more than a row of an index holds (docs/adr/0062, D5 of the review).
    const han = Array.from({ length: 999 }, (_, n) => String.fromCodePoint(0x4e00 + n * 17)).join(
      '',
    );
    expect(await record([visit({ path: `/${han}` }), visit()])).toBe(1);
    expect(await counts()).toEqual(['2026-12-24 GPTBot /en/about 200 true 1']);
    expect(await recordRedirectHits(db, [{ path: `/${han}` }], NOW)).toBe(0);
  });

  it('stops adding rows past the limits of a day and still counts', async () => {
    // A day that already holds as many rows of counts as it may.
    await db.execute(sql`
      insert into crawler_hits_daily (day, crawler, path, status, verified, hits)
      select '2026-12-24', 'GPTBot', '/filled/' || n, 200, true, 1
        from generate_series(1, ${MAX_COMBINATIONS_PER_DAY}) n`);
    expect(
      await record([
        visit({ path: '/new-page' }),
        visit({ path: '/new-page' }),
        visit({ path: '/another', userAgent: CLAUDEBOT, ip: ANTHROPIC_IP }),
        // A row the day already has still counts on its own.
        visit({ path: '/filled/7' }),
        // Another day has room.
        visit({ path: '/new-page', at: '2026-12-23T12:00:00Z' }),
      ]),
    ).toBe(5);
    const rows = await db
      .select({ day: h.day, crawler: h.crawler, path: h.path, hits: h.hits })
      .from(h)
      .where(sql`${h.path} not like '/filled/%' or ${h.path} = '/filled/7'`)
      .orderBy(asc(h.day), asc(h.crawler), asc(h.path));
    expect(rows).toEqual([
      { day: '2026-12-23', crawler: 'GPTBot', path: '/new-page', hits: 1 },
      { day: '2026-12-24', crawler: 'ClaudeBot', path: OVERFLOW_PATH, hits: 1 },
      { day: '2026-12-24', crawler: 'GPTBot', path: OVERFLOW_PATH, hits: 2 },
      { day: '2026-12-24', crawler: 'GPTBot', path: '/filled/7', hits: 2 },
    ]);
    const report = await crawlerReport(db, { days: 7, sitemap: async () => [], now: NOW });
    expect(report.overflow).toBe(3);
    expect(report.verified).toBe(MAX_COMBINATIONS_PER_DAY + 5);
    // The rows past the limit do not tell which pages they were.
    expect(report.crawlers.find((row) => row.crawler === 'ClaudeBot')).toMatchObject({
      verified: 1,
      pages: 0,
    });
    expect(report.topPages.map((page) => page.path)).not.toContain(OVERFLOW_PATH);

    // The visits kept one by one: full for today, so only the counts grow.
    await db.delete(v);
    await db.execute(sql`
      insert into crawler_visits (at, crawler, path, status, user_agent, verified, reason)
      select '2026-12-24T01:00:00Z', 'GPTBot', '/x', 200, 'GPTBot', true, 'ip_range'
        from generate_series(1, ${MAX_VISITS_PER_DAY - 1})`);
    await record([
      visit({ path: '/filled/8' }),
      visit({ path: '/filled/8' }),
      visit({ path: '/filled/8', at: '2026-12-23T12:00:00Z' }),
    ]);
    expect(await db.$count(v)).toBe(MAX_VISITS_PER_DAY + 1);
    const [filled] = await db
      .select({ hits: h.hits })
      .from(h)
      .where(sql`${h.day} = '2026-12-24' and ${h.path} = '/filled/8'`);
    expect(filled!.hits).toBe(3);
  });

  it('reads the AI crawlers panel from the counts', async () => {
    await record([
      visit({ path: '/en/about' }),
      visit({ path: '/en/about' }),
      visit({ path: '/en/about', userAgent: CLAUDEBOT, ip: ANTHROPIC_IP }),
      visit({ path: '/en/blog/hello', status: 301 }),
      visit({ path: '/en/gone', status: 404, userAgent: CLAUDEBOT, ip: ANTHROPIC_IP }),
      visit({ path: '/en/broken', status: 503, userAgent: BINGBOT, ip: BING_IP }),
      // Forged: counts as unverified and crawls nothing.
      visit({ path: '/en/pricing', ip: '198.51.100.99' }),
      visit({ path: '/en/pricing', ip: '198.51.100.99' }),
    ]);
    await record([visit({ path: '/en/blog/hello' })], new Date(NOW.getTime() - 2 * DAY));
    // Outside a range of 7 days, inside one of 28.
    await record([visit({ path: '/en/old' })], new Date(NOW.getTime() - 10 * DAY));

    const sitemap = async () => [
      { path: '/en/about', url: 'https://www.example.com/en/about' },
      { path: '/en/blog/hello', url: 'https://www.example.com/en/blog/hello' },
      { path: '/en/pricing', url: 'https://www.example.com/en/pricing' },
      { path: '/en/Contact/', url: 'https://www.example.com/en/Contact/' },
      { path: '/en/old', url: 'https://www.example.com/en/old' },
      { path: '/', url: 'https://www.example.com/' },
    ];
    const report = await crawlerReport(db, { days: 7, sitemap, now: NOW });
    expect(report.days).toEqual([
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
    ]);
    expect(report.dailyVerified).toEqual([0, 0, 0, 0, 1, 0, 6]);
    expect(report.dailyUnverified).toEqual([0, 0, 0, 0, 0, 0, 2]);
    expect(report).toMatchObject({ verified: 7, unverified: 2, overflow: 0 });
    expect(
      report.crawlers.map((row) => [row.crawler, row.verified, row.unverified, row.pages]),
    ).toEqual([
      ['GPTBot', 4, 2, 3],
      ['ClaudeBot', 2, 0, 2],
      ['Bingbot', 1, 0, 1],
    ]);
    expect(report.crawlers[0]!.lastSeenAt.toISOString()).toBe(NOW.toISOString());
    expect(report.topPages.map((page) => [page.path, page.hits, page.crawlers])).toEqual([
      ['/en/about', 3, 2],
      ['/en/blog/hello', 2, 1],
      ['/en/broken', 1, 1],
      ['/en/gone', 1, 1],
    ]);
    expect(report.statuses).toEqual({ '2xx': 6, '3xx': 1, '4xx': 1, '5xx': 1, other: 0 });
    expect(report.uncrawled).toEqual({
      total: 4,
      sitemap: 6,
      listed: [
        { path: '/', url: 'https://www.example.com/' },
        { path: '/en/contact', url: 'https://www.example.com/en/Contact/' },
        { path: '/en/old', url: 'https://www.example.com/en/old' },
        { path: '/en/pricing', url: 'https://www.example.com/en/pricing' },
      ],
    });

    const month = await crawlerReport(db, { days: 28, sitemap, now: NOW });
    expect(month.days).toHaveLength(28);
    expect(month.verified).toBe(8);
    expect(month.uncrawled.listed.map((entry) => entry.path)).toEqual([
      '/',
      '/en/contact',
      '/en/pricing',
    ]);
    const empty = await crawlerReport(db, {
      days: 7,
      sitemap: async () => [],
      now: new Date(NOW.getTime() + 60 * DAY),
    });
    expect(empty).toMatchObject({
      verified: 0,
      unverified: 0,
      crawlers: [],
      topPages: [],
      uncrawled: { total: 0, listed: [], sitemap: 0 },
    });
  });

  it('lists the recent visits for the admins, newest first', async () => {
    for (let i = 0; i < VISITS_PAGE_SIZE + 5; i += 1) {
      await record([visit({ path: `/p/${i}` })], new Date(NOW.getTime() - i * 60_000));
    }
    await record([
      visit({ path: '/forged', ip: '198.51.100.99' }),
      visit({ path: '/claude', userAgent: CLAUDEBOT, ip: ANTHROPIC_IP }),
    ]);
    const first = await listCrawlerVisits(db);
    expect(first).toMatchObject({
      total: VISITS_PAGE_SIZE + 7,
      page: 1,
      pageSize: VISITS_PAGE_SIZE,
      crawlers: ['ClaudeBot', 'GPTBot'],
    });
    expect(first.items).toHaveLength(VISITS_PAGE_SIZE);
    expect(first.items[0]).toMatchObject({ path: '/claude', ip: ANTHROPIC_IP, verified: true });
    expect((await listCrawlerVisits(db, { page: 2 })).items).toHaveLength(7);
    expect((await listCrawlerVisits(db, { page: 99 })).items).toEqual([]);
    expect((await listCrawlerVisits(db, { page: -3 })).page).toBe(1);
    const forged = await listCrawlerVisits(db, { verified: false });
    expect(forged.items).toMatchObject([
      { path: '/forged', ip: '198.51.100.99', reason: 'not_in_ranges', crawler: 'GPTBot' },
    ]);
    expect(forged.total).toBe(1);
    expect(await listCrawlerVisits(db, { crawler: 'ClaudeBot', verified: true })).toMatchObject({
      total: 1,
      crawlers: ['ClaudeBot', 'GPTBot'],
    });
    expect((await listCrawlerVisits(db, { crawler: 'Nobody' })).total).toBe(0);

    // A full table is never read as a whole: the list goes to the latest 10,000 that match,
    // and the count stops there.
    await db.execute(sql`
      insert into crawler_visits (at, crawler, path, status, ip, user_agent, verified, reason)
      select ${NOW.toISOString()}::timestamptz - (g || ' seconds')::interval, 'Bingbot',
             '/bulk/' || g, 200, null, 'bingbot', false, 'no_address'
      from generate_series(1, ${VISITS_LISTED + 500}) g`);
    const bulk = await listCrawlerVisits(db, { crawler: 'Bingbot' });
    expect(bulk).toMatchObject({ total: VISITS_LISTED, more: true });
    expect(bulk.crawlers).toEqual(['Bingbot', 'ClaudeBot', 'GPTBot']);
    expect((await listCrawlerVisits(db, { crawler: 'GPTBot' })).more).toBe(false);
    const last = await listCrawlerVisits(db, { crawler: 'Bingbot', page: 99_999 });
    expect(last.page).toBe(VISITS_PAGES);
    expect(last.items).toHaveLength(VISITS_PAGE_SIZE);
    expect(last.items.at(-1)!.path).toBe(`/bulk/${VISITS_LISTED}`);
    // The plans use the indexes: no pass over the whole table.
    await db.execute(sql`analyze crawler_visits`);
    const plan = async (query: ReturnType<typeof sql>) =>
      (await db.execute<{ 'QUERY PLAN': string }>(sql`explain ${query}`)).rows
        .map((row) => row['QUERY PLAN'])
        .join('\n');
    const newest = await plan(
      sql`select * from crawler_visits order by at desc nulls last, id desc limit 50`,
    );
    expect(newest).toContain('crawler_visits_at_idx');
    expect(newest).not.toContain('Seq Scan');
    const byCrawler = await plan(
      sql`select count(*) from (select 1 from crawler_visits where crawler = 'GPTBot' limit 10001) m`,
    );
    expect(byCrawler).toContain('crawler_visits_crawler_at_idx');
  });

  it('counts the hits of 301 entries, and of nothing else', async () => {
    await saveRedirect(db, null, { from: '/old-about', to: '/en/about', status: '301' }, admin);
    await saveRedirect(db, null, { from: '/old-blog', to: '/en/blog', status: '301' }, admin);
    await saveRedirect(db, null, { from: '/never', to: '/en', status: '301' }, admin);
    await saveRedirect(db, null, { from: '/closed', to: '', status: '410' }, admin);
    expect(
      await recordRedirectHits(
        db,
        [
          { path: '/Old-About/?utm=1', at: '2026-12-24T08:00:00Z' },
          { path: '/old-about', at: '2026-12-24T09:00:00Z' },
          { path: '/old-blog' },
          { path: '/old-about', at: '2026-12-23T22:00:00Z' },
          // Not a 301 entry: a 410, a made-up path, no path at all.
          { path: '/closed' },
          { path: '/made-up' },
          { path: 'nothing' },
        ],
        NOW,
      ),
    ).toBe(4);
    expect(await recordRedirectHits(db, [{ path: '/made-up' }], NOW)).toBe(0);
    expect(await recordRedirectHits(db, [], NOW)).toBe(0);
    const rows = await db
      .select({ day: d.day, path: d.path, hits: d.hits, last: d.lastHitAt })
      .from(d)
      .orderBy(asc(d.day), asc(d.path));
    expect(rows.map((row) => `${row.day} ${row.path} ${row.hits}`)).toEqual([
      '2026-12-23 /old-about 1',
      '2026-12-24 /old-about 2',
      '2026-12-24 /old-blog 1',
    ]);
    expect(rows[1]!.last.toISOString()).toBe('2026-12-24T09:00:00.000Z');

    const health = await redirectHitsHealth(db, 7, NOW);
    expect(health).toMatchObject({ hits: 4, rules: 3, neverHit: 1 });
    expect(health.daily).toHaveLength(7);
    expect(health.daily.slice(-2)).toEqual([
      { day: '2026-12-23', count: 1 },
      { day: '2026-12-24', count: 3 },
    ]);
    const { items } = await listRedirects(db, {});
    const idOf = (from: string) => items.find((item) => item.from === from)!.id;
    expect(health.top.map((row) => [row.path, row.hits, row.redirect])).toEqual([
      ['/old-about', 3, { id: idOf('/old-about'), to: '/en/about' }],
      ['/old-blog', 1, { id: idOf('/old-blog'), to: '/en/blog' }],
    ]);
    expect(health.top[0]!.lastHitAt.toISOString()).toBe('2026-12-24T09:00:00.000Z');

    // An entry that was removed keeps its hits and no longer counts among the rules.
    await deleteRedirect(db, idOf('/old-blog'), admin);
    const after = await redirectHitsHealth(db, 7, NOW);
    expect(after).toMatchObject({ hits: 4, rules: 2, neverHit: 1 });
    expect(after.top[1]).toMatchObject({ path: '/old-blog', redirect: null });
    expect(await redirectHitsHealth(db, 7, new Date(NOW.getTime() + 30 * DAY))).toMatchObject({
      hits: 0,
      top: [],
      rules: 2,
      // Hit while the counts are kept, though not in this range.
      neverHit: 1,
    });
  });

  it('removes counts after 400 days and visits after 30', async () => {
    const day = (back: number) => new Date(NOW.getTime() - back * DAY).toISOString().slice(0, 10);
    await db.insert(h).values(
      [0, COUNTS_KEEP_DAYS - 1, COUNTS_KEEP_DAYS, COUNTS_KEEP_DAYS + 30].map((back) => ({
        day: day(back),
        crawler: 'GPTBot',
        path: '/a',
        status: 200,
        verified: true,
        hits: 1,
      })),
    );
    await db.insert(d).values(
      [0, COUNTS_KEEP_DAYS - 1, COUNTS_KEEP_DAYS].map((back) => ({
        day: day(back),
        path: '/old-about',
        hits: 1,
      })),
    );
    const minute = 60_000;
    await db.insert(v).values(
      [0, VISITS_KEEP_DAYS * DAY - minute, VISITS_KEEP_DAYS * DAY + minute, 90 * DAY].map(
        (age) => ({
          at: new Date(NOW.getTime() - age),
          crawler: 'GPTBot',
          path: '/a',
          status: 200,
          userAgent: 'GPTBot',
          verified: true,
          reason: 'ip_range',
        }),
      ),
    );
    expect(await cleanupCrawlerData(db, NOW)).toEqual({
      crawlerCounts: 2,
      crawlerVisits: 2,
      redirectHits: 1,
    });
    expect((await db.select({ day: h.day }).from(h).orderBy(asc(h.day))).map((r) => r.day)).toEqual(
      [day(COUNTS_KEEP_DAYS - 1), day(0)],
    );
    expect(await db.$count(v)).toBe(2);
    expect(await cleanupCrawlerData(db, NOW)).toEqual({
      crawlerCounts: 0,
      crawlerVisits: 0,
      redirectHits: 0,
    });
  });
  it('takes batches that name the same pages in another order side by side', async () => {
    // Two frontend instances report the same pages at the same moment, in their own order:
    // unsorted, each upsert locks a row the other waits for and PostgreSQL ends one of them.
    const paths = Array.from({ length: 3000 }, (_, i) => `/order/${i}`);
    const batch = (list: string[]) => list.map((path) => visit({ path }));
    await record(batch(paths));
    for (let round = 0; round < 6; round += 1) {
      await Promise.all([record(batch(paths)), record(batch([...paths].reverse()))]);
    }
    const [sum] = await db.select({ hits: sql<number>`sum(${h.hits})::int` }).from(h);
    expect(sum!.hits).toBe(3000 * 13);

    await db.insert(schema.redirects).values(
      paths.map((path) => ({
        fromPath: path,
        toPath: '/en',
        status: 301 as const,
        source: 'manual' as const,
        createdBy: admin.id,
      })),
    );
    const hits = (list: string[]) => list.map((path) => ({ path }));
    await recordRedirectHits(db, hits(paths), NOW);
    for (let round = 0; round < 6; round += 1) {
      await Promise.all([
        recordRedirectHits(db, hits(paths), NOW),
        recordRedirectHits(db, hits([...paths].reverse()), NOW),
      ]);
    }
    const [total] = await db.select({ hits: sql<number>`sum(${d.hits})::int` }).from(d);
    expect(total!.hits).toBe(3000 * 13);
    await db.delete(schema.redirects).where(sql`${schema.redirects.fromPath} like '/order/%'`);
  });
});
