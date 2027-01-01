// The list of crawlers in the database (docs/spec/README.md chapters 14 and 17; docs/adr/0057):
// the move of the names robots.txt turned away before 1.1, the built-in rows that follow the
// version, the admins' own crawlers, the ticks, and the daily read of the address ranges —
// with stand-ins for the operators' files. Needs PostgreSQL (TEST_DATABASE_URL).
import { readFile } from 'node:fs/promises';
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
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { listAudit } from '../../audit.ts';
import { initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { InvalidInputError } from '../site/values.ts';
import { BUILT_IN_CRAWLERS } from './crawler-list.ts';
import { builtInRanges } from './crawler-ranges.ts';
import { CrawlerVerifier } from './crawler-verify.ts';
import {
  blockedCrawlers,
  countedCrawlers,
  crawlerRules,
  createCrawler,
  deleteCrawler,
  getCrawler,
  listCrawlers,
  MAX_CUSTOM_CRAWLERS,
  refreshCrawlerRanges,
  saveCrawlerTicks,
  syncBuiltInCrawlers,
  updateCrawler,
  type CrawlerInput,
  type RangesRead,
} from './crawlers.ts';
import { SeoError } from './errors.ts';
import { readRobots, readSeoData, saveRobots } from './settings.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

async function codeOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof SeoError) return error.code;
    throw error;
  }
  throw new Error('expected a SeoError');
}

describe.skipIf(!baseUrl)('seo: the list of crawlers', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let admin: { id: string; ip: string };
  const c = schema.crawlers;

  const input = (patch: Partial<CrawlerInput> = {}): CrawlerInput => ({
    token: 'ExampleBot',
    operator: 'Example Corp',
    uaMatch: '',
    verifyMethod: 'none',
    verifySource: '',
    verifyDomains: [],
    blocked: false,
    tracked: true,
    ...patch,
  });
  const byToken = async (token: string) =>
    (await listCrawlers(db)).find((crawler) => crawler.token === token)!;
  const ticks = async () => {
    const all = await listCrawlers(db);
    return {
      tracked: all.filter((crawler) => crawler.tracked).map((crawler) => crawler.id),
      blocked: all.filter((crawler) => crawler.blocked).map((crawler) => crawler.id),
    };
  };

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'crawlers'), 4);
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

  afterAll(async () => {
    await pool?.end();
  });

  it('moves the names robots.txt turned away before 1.1 onto the list', async () => {
    // What an instance of 1.0 holds when migration seo/0001 reaches its last statements: the
    // names in the setting, one of them unknown to any version (the form never wrote such).
    await db.delete(c);
    await db
      .insert(schema.settings)
      .values({
        key: 'seo.robots',
        value: {
          index: true,
          extra: 'User-agent: ExampleBot\nDisallow: /private',
          blockedAiCrawlers: ['CCBot', 'GPTBot', 'NotACrawler', 'Google-Extended'],
        },
      })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: { value: sql`excluded.value` },
      });
    const file = await readFile(`${migrations}/seo/0001_crawlers.sql`, 'utf8');
    const statements = file.split('--> statement-breakpoint').map((part) => part.trim());
    const move = statements.filter((part) => /^(--[^\n]*\n)*(INSERT|UPDATE) /.test(part));
    expect(move).toHaveLength(2);
    for (const statement of move) await db.execute(sql.raw(statement));
    // Running them again changes nothing.
    for (const statement of move) await db.execute(sql.raw(statement));

    expect(await readSeoData(db, 'seo.robots')).toEqual({
      index: true,
      extra: 'User-agent: ExampleBot\nDisallow: /private',
    });
    const [stored] = await db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, 'seo.robots'));
    expect(stored!.value).not.toHaveProperty('blockedAiCrawlers');
    const moved = await db.select().from(c);
    expect(moved.map((row) => row.token).sort()).toEqual(['CCBot', 'GPTBot', 'Google-Extended']);
    expect(moved.every((row) => row.builtin && row.blocked && row.tracked)).toBe(true);

    // The start that follows fills in the rules; robots.txt lists them in the list's order.
    await syncBuiltInCrawlers(db);
    const all = await listCrawlers(db);
    expect(all.map((crawler) => crawler.token)).toEqual(
      BUILT_IN_CRAWLERS.map((crawler) => crawler.token),
    );
    expect(all.filter((crawler) => crawler.blocked).map((crawler) => crawler.token)).toEqual([
      'GPTBot',
      'Google-Extended',
      'CCBot',
    ]);
    expect(await readRobots(db)).toEqual({
      index: true,
      blockedAiCrawlers: ['GPTBot', 'Google-Extended', 'CCBot'],
      extra: 'User-agent: ExampleBot\nDisallow: /private',
    });
    await saveRobots(db, { index: true, blockedAiCrawlers: [], extra: '' }, admin);
  });

  it('keeps the built-in rows in line with the version and the ticks with the admin', async () => {
    const gptbot = await byToken('GPTBot');
    expect(gptbot).toMatchObject({
      builtin: true,
      operator: 'OpenAI',
      purpose: 'training',
      uaMatch: 'GPTBot',
      verifyMethod: 'ip-ranges',
      verifySource: 'https://openai.com/gptbot.json',
      rangesFrom: 'builtin',
      rangesFetchedAt: null,
      blocked: false,
      tracked: true,
    });
    expect(gptbot.ranges).toEqual(builtInRanges('https://openai.com/gptbot.json'));
    expect(await byToken('Bingbot')).toMatchObject({
      purpose: 'engine',
      verifyMethod: 'reverse-dns',
      ranges: null,
      rangesFrom: null,
    });
    expect((await byToken('Bingbot')).verifyDomains.length).toBeGreaterThan(0);
    expect(await byToken('Google-Extended')).toMatchObject({ uaMatch: null, verifyMethod: 'none' });

    // An older version's rules, a row the version no longer knows, and the admin's ticks.
    await db
      .update(c)
      .set({
        operator: 'Somebody',
        uaMatch: 'gpt',
        verifySource: 'https://old.example.com/gptbot.json',
        ranges: ['198.51.100.0/24'],
        rangesFetchedAt: new Date(),
        position: 77,
        blocked: true,
        tracked: false,
      })
      .where(eq(c.id, gptbot.id));
    await db.insert(c).values({ token: 'RetiredBot', builtin: true, blocked: true, position: 3 });
    await db.update(c).set({ blocked: true }).where(eq(c.token, 'Googlebot'));
    await db.delete(c).where(eq(c.token, 'ClaudeBot'));
    await syncBuiltInCrawlers(db);

    expect(await byToken('GPTBot')).toMatchObject({
      operator: 'OpenAI',
      uaMatch: 'GPTBot',
      verifySource: 'https://openai.com/gptbot.json',
      // Ranges read from the other file are gone.
      rangesFrom: 'builtin',
      blocked: true,
      tracked: false,
    });
    expect(await byToken('ClaudeBot')).toMatchObject({ builtin: true, blocked: false });
    expect(await byToken('RetiredBot')).toMatchObject({
      builtin: false,
      purpose: 'other',
      blocked: true,
    });
    const all = await listCrawlers(db);
    expect(all.map((crawler) => crawler.token)).toEqual([
      ...BUILT_IN_CRAWLERS.map((crawler) => crawler.token),
      'RetiredBot',
    ]);
    // A search engine's crawler is never turned away one by one.
    expect(await blockedCrawlers(db)).toEqual(['GPTBot', 'RetiredBot']);

    const before = await db.select().from(c);
    await syncBuiltInCrawlers(db);
    expect(await db.select().from(c)).toEqual(before);

    await deleteCrawler(db, (await byToken('RetiredBot')).id, admin);
    const { tracked } = await ticks();
    await saveCrawlerTicks(db, { tracked: [...tracked, gptbot.id], blocked: [] }, admin);
    await db.update(c).set({ blocked: false }).where(eq(c.token, 'Googlebot'));
  });

  it('takes over crawlers of the admins that the version now knows, decisions included', async () => {
    // As an instance of an older version has them: the admin's own rows, no built-in ones.
    const names = ['KimiBot', 'Baiduspider', 'PetalBot', 'YandexBot'];
    await db.delete(c).where(inArray(c.token, names));
    const own = { builtin: false, purpose: 'other' as const, position: 1000 };
    await db.insert(c).values([
      { ...own, token: 'kimibot', uaMatch: 'kimi', blocked: true, tracked: false },
      {
        ...own,
        token: 'Baiduspider',
        uaMatch: 'baidu',
        verifyMethod: 'ip-ranges',
        verifySource: 'https://example.com/baidu.json',
        ranges: ['198.51.100.0/24'],
      },
      { ...own, token: 'petalbot', uaMatch: 'petalbot', blocked: true },
    ]);
    const robots = await blockedCrawlers(db);
    expect(robots).toEqual(['kimibot', 'petalbot']);
    await syncBuiltInCrawlers(db);

    // The rules are the version's, the ticks the admin's.
    expect(await byToken('KimiBot')).toMatchObject({
      builtin: true,
      purpose: 'training',
      uaMatch: 'KimiBot',
      blocked: true,
      tracked: false,
    });
    expect(await byToken('Baiduspider')).toMatchObject({
      builtin: true,
      purpose: 'engine',
      uaMatch: 'Baiduspider',
      verifyMethod: 'reverse-dns',
      verifySource: null,
      ranges: null,
    });
    // One that was not there is added: counted, not blocked.
    expect(await byToken('YandexBot')).toMatchObject({
      builtin: true,
      blocked: false,
      tracked: true,
    });
    // A search engine the admin turns away stays turned away, as the admin's own row.
    expect(await byToken('PetalBot')).toBeUndefined();
    expect(await byToken('petalbot')).toMatchObject({ builtin: false, blocked: true });
    expect((await blockedCrawlers(db)).map((token) => token.toLowerCase())).toEqual(robots);
    const before = await db.select().from(c);
    await syncBuiltInCrawlers(db);
    expect(await db.select().from(c)).toEqual(before);

    // Once it is allowed again, the next start makes it the built-in one.
    await db.update(c).set({ blocked: false }).where(eq(c.token, 'petalbot'));
    await syncBuiltInCrawlers(db);
    expect(await byToken('PetalBot')).toMatchObject({ builtin: true, purpose: 'engine' });
    await db.update(c).set({ blocked: false, tracked: true }).where(eq(c.token, 'KimiBot'));
    expect((await listCrawlers(db)).map((crawler) => crawler.token)).toEqual(
      BUILT_IN_CRAWLERS.map((crawler) => crawler.token),
    );
  });

  it('verifies by the ranges an operator lists on a page, without a file to read', async () => {
    const spider = await byToken('360Spider');
    expect(spider).toMatchObject({
      verifyMethod: 'ip-ranges',
      verifySource: null,
      rangesFrom: 'page',
      rangesPage: { url: 'https://www.so.com/help/spider_ip.html', checkedOn: '2027-01-01' },
      rangesFetchedAt: null,
    });
    expect(spider.ranges).toContain('180.163.220.0/24');
    const counted = (await countedCrawlers(db)).find((crawler) => crawler.token === 'Bytespider')!;
    const verifier = new CrawlerVerifier();
    expect(await verifier.verify(counted, '110.249.201.20')).toEqual({
      verified: true,
      reason: 'ip_range',
    });
    expect(await verifier.verify(counted, '203.0.113.7')).toEqual({
      verified: false,
      reason: 'not_in_ranges',
    });
  });

  it('saves the ticks of the list with one audit entry', async () => {
    const gptbot = await byToken('GPTBot');
    const ccbot = await byToken('CCBot');
    const googlebot = await byToken('Googlebot');
    const extended = await byToken('Google-Extended');
    const now = await ticks();
    expect(now.blocked).toEqual([]);
    expect(
      await saveCrawlerTicks(
        db,
        {
          tracked: now.tracked.filter((id) => id !== ccbot.id && id !== extended.id),
          // A search engine's crawler cannot be turned away; the tick is ignored.
          blocked: [gptbot.id, googlebot.id, extended.id],
        },
        admin,
      ),
    ).toEqual({ changed: 3 });
    expect(await byToken('CCBot')).toMatchObject({ tracked: false, blocked: false });
    expect(await byToken('Googlebot')).toMatchObject({ blocked: false });
    // A name without a User-Agent cannot be counted; its tick stays as it was.
    expect(await byToken('Google-Extended')).toMatchObject({ tracked: true, blocked: true });
    const [latest] = await listAudit(db, { limit: 1 });
    expect(latest).toMatchObject({
      action: 'seo.update',
      targetId: 'seo.crawlers',
      details: {
        counted: [],
        notCounted: ['CCBot'],
        blocked: ['GPTBot', 'Google-Extended'],
        allowed: [],
      },
    });
    expect((await readRobots(db)).blockedAiCrawlers).toEqual(['GPTBot', 'Google-Extended']);
    const rules = await crawlerRules(db);
    expect(rules).toContainEqual({ token: 'GPTBot', match: 'GPTBot' });
    expect(rules.map((rule) => rule.token)).not.toContain('CCBot');
    expect(rules.map((rule) => rule.token)).not.toContain('Google-Extended');

    const audits = (await listAudit(db, { limit: 500 })).length;
    expect(await saveCrawlerTicks(db, await ticks(), admin)).toEqual({ changed: 0 });
    expect((await listAudit(db, { limit: 500 })).length).toBe(audits);

    // The robots form sets exactly the names it sends, and knows the list only.
    await saveRobots(db, { index: true, blockedAiCrawlers: ['ccbot'], extra: '' }, admin);
    expect(await blockedCrawlers(db)).toEqual(['CCBot']);
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'seo.update',
      details: { 'seo.robots': ['blockedAiCrawlers'] },
    });
    await expect(
      saveRobots(db, { index: true, blockedAiCrawlers: ['NotACrawler'], extra: '' }, admin),
    ).rejects.toThrow(InvalidInputError);
    await expect(
      saveRobots(db, { index: true, blockedAiCrawlers: ['Googlebot'], extra: '' }, admin),
    ).rejects.toThrow(InvalidInputError);
    expect(await blockedCrawlers(db)).toEqual(['CCBot']);
    const all = await ticks();
    await saveCrawlerTicks(db, { tracked: [...all.tracked, ccbot.id], blocked: [] }, admin);
  });

  it("adds, changes and removes the admins' own crawlers", async () => {
    const { id } = await createCrawler(db, input({ blocked: true }), admin);
    expect(await getCrawler(db, id)).toMatchObject({
      token: 'ExampleBot',
      operator: 'Example Corp',
      builtin: false,
      purpose: 'other',
      // Empty: the name itself.
      uaMatch: 'ExampleBot',
      verifyMethod: 'none',
      blocked: true,
      tracked: true,
    });
    expect((await listCrawlers(db)).at(-1)!.id).toBe(id);
    expect(await blockedCrawlers(db)).toEqual(['ExampleBot']);
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'seo.crawler_create',
      targetId: id,
      details: { token: 'ExampleBot', verifyMethod: 'none', blocked: true },
    });

    // Names are compared ignoring case, the built-in ones included.
    expect(await codeOf(createCrawler(db, input({ token: 'examplebot' }), admin))).toBe(
      'crawler_exists',
    );
    expect(await codeOf(createCrawler(db, input({ token: 'gptbot' }), admin))).toBe(
      'crawler_exists',
    );
    for (const bad of [
      input({ token: 'Two Words' }),
      input({ token: '' }),
      input({ token: 'ab' }),
      input({ token: 'OtherBot', uaMatch: 'ob' }),
      input({ token: 'OtherBot', operator: 'line\nbreak' }),
      input({ token: 'OtherBot', verifyMethod: 'ip-ranges', verifySource: 'http://x.example/a' }),
      input({ token: 'OtherBot', verifyMethod: 'ip-ranges', verifySource: 'not a url' }),
      input({ token: 'OtherBot', verifyMethod: 'reverse-dns', verifyDomains: [] }),
      input({ token: 'OtherBot', verifyMethod: 'reverse-dns', verifyDomains: ['com'] }),
      input({ token: 'OtherBot', verifyMethod: 'reverse-dns', verifyDomains: ['bad domain.com'] }),
      input({
        token: 'OtherBot',
        verifyMethod: 'reverse-dns',
        verifyDomains: [
          'a.example',
          'b.example',
          'c.example',
          'd.example',
          'e.example',
          'f.example',
        ],
      }),
    ]) {
      await expect(createCrawler(db, bad, admin), JSON.stringify(bad)).rejects.toThrow(
        InvalidInputError,
      );
    }

    await updateCrawler(
      db,
      id,
      input({
        token: 'ExampleBot',
        uaMatch: 'examplebot/',
        verifyMethod: 'reverse-dns',
        verifyDomains: ['Crawl.Example.com', '.crawl.example.com', ' ', '.bot.example.net'],
        blocked: false,
      }),
      admin,
    );
    expect(await getCrawler(db, id)).toMatchObject({
      uaMatch: 'examplebot/',
      verifyMethod: 'reverse-dns',
      verifyDomains: ['.crawl.example.com', '.bot.example.net'],
      verifySource: null,
      blocked: false,
    });
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'seo.crawler_update',
      details: {
        token: 'ExampleBot',
        fields: ['uaMatch', 'verifyMethod', 'blocked', 'verifyDomains'],
      },
    });
    const audits = (await listAudit(db, { limit: 500 })).length;
    await updateCrawler(
      db,
      id,
      input({
        uaMatch: 'examplebot/',
        verifyMethod: 'reverse-dns',
        verifyDomains: ['.crawl.example.com', '.bot.example.net'],
      }),
      admin,
    );
    expect((await listAudit(db, { limit: 500 })).length).toBe(audits);

    // Ranges read for one file do not outlive a change of the file.
    await updateCrawler(
      db,
      id,
      input({ verifyMethod: 'ip-ranges', verifySource: 'https://example.com/a.json' }),
      admin,
    );
    await db
      .update(c)
      .set({ ranges: ['198.51.100.0/24'], rangesFetchedAt: new Date() })
      .where(eq(c.id, id));
    expect(await getCrawler(db, id)).toMatchObject({
      ranges: ['198.51.100.0/24'],
      rangesFrom: 'official',
    });
    await updateCrawler(
      db,
      id,
      input({ verifyMethod: 'ip-ranges', verifySource: 'https://example.com/b.json' }),
      admin,
    );
    expect(await getCrawler(db, id)).toMatchObject({ ranges: null, rangesFrom: null });

    // The built-in ones follow the version: no change, no removal.
    const gptbot = await byToken('GPTBot');
    expect(await codeOf(updateCrawler(db, gptbot.id, input({ token: 'GPTBot' }), admin))).toBe(
      'not_found',
    );
    expect(await codeOf(deleteCrawler(db, gptbot.id, admin))).toBe('not_found');
    expect(await codeOf(deleteCrawler(db, 'not-an-id', admin))).toBe('not_found');
    expect(await getCrawler(db, 'not-an-id')).toBeNull();
    const other = await createCrawler(db, input({ token: 'OtherBot' }), admin);
    expect(await codeOf(updateCrawler(db, other.id, input({ token: 'EXAMPLEBOT' }), admin))).toBe(
      'crawler_exists',
    );

    await deleteCrawler(db, other.id, admin);
    await deleteCrawler(db, id, admin);
    expect(await getCrawler(db, id)).toBeNull();
    expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
      action: 'seo.crawler_delete',
      details: { token: 'ExampleBot' },
    });
  });

  it('takes fifty crawlers of the admins and no more', async () => {
    await db.insert(c).values(
      Array.from({ length: MAX_CUSTOM_CRAWLERS }, (_, i) => ({
        token: `FillBot${i}`,
        uaMatch: `FillBot${i}`,
        position: 1000,
      })),
    );
    expect(await codeOf(createCrawler(db, input(), admin))).toBe('too_many_crawlers');
    await db.delete(c).where(eq(c.builtin, false));
    const { id } = await createCrawler(db, input(), admin);
    await deleteCrawler(db, id, admin);
  });

  it('gives the Event API the counted crawlers, renewed when the list changes', async () => {
    const first = await countedCrawlers(db);
    expect(first.map((crawler) => crawler.token)).toEqual(
      BUILT_IN_CRAWLERS.filter((crawler) => crawler.uaMatch !== null).map((c) => c.token),
    );
    expect(first.find((crawler) => crawler.token === 'GPTBot')!.ranges).not.toBeNull();
    expect(first.find((crawler) => crawler.token === 'Bingbot')).toMatchObject({
      verifyMethod: 'reverse-dns',
      ranges: null,
    });
    // The same list while nothing changes.
    expect(await countedCrawlers(db)).toBe(first);
    const { id } = await createCrawler(db, input(), admin);
    const second = await countedCrawlers(db);
    expect(second).not.toBe(first);
    expect(second.at(-1)).toMatchObject({ token: 'ExampleBot', match: 'ExampleBot', ranges: null });
    const now = await ticks();
    await saveCrawlerTicks(db, { ...now, tracked: now.tracked.filter((t) => t !== id) }, admin);
    expect((await countedCrawlers(db)).map((crawler) => crawler.token)).not.toContain('ExampleBot');
    await deleteCrawler(db, id, admin);
  });

  it("reads the operators' files once a day and keeps the earlier ranges on a failure", async () => {
    const day = 24 * 60 * 60 * 1000;
    const t0 = new Date('2026-12-24T03:00:00Z');
    const answers = new Map<string, RangesRead>();
    const read = vi.fn(
      async (source: string): Promise<RangesRead> =>
        answers.get(source) ?? { ok: false, error: 'unreachable' },
    );
    const OPENAI = 'https://openai.com/gptbot.json';
    const ANTHROPIC = 'https://claude.com/crawling/bots.json';
    answers.set(OPENAI, { ok: true, ranges: ['198.51.100.0/24'] });
    answers.set(ANTHROPIC, { ok: true, ranges: ['203.0.113.0/24'] });
    const sources = new Set(
      BUILT_IN_CRAWLERS.flatMap((crawler) =>
        crawler.verify.method === 'ip-ranges' ? [crawler.verify.source] : [],
      ),
    );

    // A crawler that is not counted needs no ranges.
    const ccbot = await byToken('CCBot');
    const now = await ticks();
    await saveCrawlerTicks(
      db,
      { ...now, tracked: now.tracked.filter((id) => id !== ccbot.id) },
      admin,
    );
    const result = await refreshCrawlerRanges(db, { now: t0, read });
    // Each file once, though three crawlers share Anthropic's.
    expect(read).toHaveBeenCalledTimes(sources.size - 1);
    expect(read.mock.calls.map(([source]) => source)).not.toContain(
      'https://index.commoncrawl.org/ccbot.json',
    );
    expect(result).toEqual({ updated: 2, failed: sources.size - 3 });
    expect(await byToken('GPTBot')).toMatchObject({
      ranges: ['198.51.100.0/24'],
      rangesFrom: 'official',
      rangesFetchedAt: t0,
      rangesCheckedAt: t0,
      rangesError: null,
    });
    for (const token of ['ClaudeBot', 'Claude-SearchBot', 'Claude-User']) {
      expect(await byToken(token)).toMatchObject({ ranges: ['203.0.113.0/24'] });
    }
    // A file that cannot be read: the shipped ranges stay, the reason is noted.
    const perplexity = await byToken('PerplexityBot');
    expect(perplexity).toMatchObject({
      rangesFrom: 'builtin',
      rangesFetchedAt: null,
      rangesCheckedAt: t0,
      rangesError: 'unreachable',
    });
    expect(perplexity.ranges).toEqual(builtInRanges(perplexity.verifySource));
    expect(await byToken('CCBot')).toMatchObject({ rangesCheckedAt: null, rangesError: null });
    const gptbot = (await countedCrawlers(db)).find((crawler) => crawler.token === 'GPTBot')!;
    expect(gptbot.ranges).not.toBeNull();

    // Within a day nothing is read again, unless an admin asks.
    read.mockClear();
    expect(
      await refreshCrawlerRanges(db, { now: new Date(t0.getTime() + day - 1000), read }),
    ).toEqual({ updated: 0, failed: 0 });
    expect(read).not.toHaveBeenCalled();
    answers.set(OPENAI, { ok: false, error: 'not_ranges' });
    const t1 = new Date(t0.getTime() + 2 * 60 * 60 * 1000);
    await refreshCrawlerRanges(db, { now: t1, read, force: true });
    expect(read).toHaveBeenCalledTimes(sources.size - 1);
    // The ranges read earlier stay in use.
    expect(await byToken('GPTBot')).toMatchObject({
      ranges: ['198.51.100.0/24'],
      rangesFrom: 'official',
      rangesFetchedAt: t0,
      rangesCheckedAt: t1,
      rangesError: 'not_ranges',
    });

    // A day later every file is due again; a read that throws does not get out.
    read.mockClear();
    read.mockRejectedValueOnce(new Error('boom'));
    expect(await refreshCrawlerRanges(db, { now: new Date(t1.getTime() + day), read })).toEqual({
      updated: 0,
      failed: 0,
    });
    expect(read).toHaveBeenCalled();
    await saveCrawlerTicks(db, now, admin);
  });
});
