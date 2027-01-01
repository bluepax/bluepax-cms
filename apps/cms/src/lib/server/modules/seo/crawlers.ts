// The list of crawlers (docs/spec/README.md chapter 14, "AI 爬虫统计"; chapter 17; docs/adr/0057):
// one list behind robots.txt (`blocked`) and the crawler statistics (`tracked`). Built-in rows
// follow the version — every start rewrites their rules from `crawler-list.ts` and keeps the
// admin's two ticks —, the others belong to the admins. The worker refreshes the address
// ranges of the rows verified by ranges once a day while the statistics are on; a file that
// cannot be read changes nothing but the row's note of the failure.
import { schema, type Database, type Executor } from '@bluepax/db';
import type { CrawlerPurpose, CrawlerVerifyMethod } from '@bluepax/db';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { log } from '../../log.ts';
import { fetchChecked, type OutboundResult } from '../../security/outbound.ts';
import { emitSiteUpdated } from '../../webhooks/outbox.ts';
import { parseRanges, type AddressRanges } from '@bluepax/cms-client';
import type { Actor } from '../site/settings.ts';
import { InvalidInputError, parseInput } from '../site/values.ts';
import { BUILT_IN_CRAWLERS, listedRanges } from './crawler-list.ts';
import { isCrawlerRangeList, MAX_RANGES_BYTES, rangesOfDocument } from './crawler-ranges-read.ts';
import { builtInRanges } from './crawler-ranges.ts';
import { SeoError } from './errors.ts';

/** Crawlers an admin may add. */
export const MAX_CUSTOM_CRAWLERS = 50;
/** Host name suffixes of one crawler verified by reverse DNS. */
export const MAX_VERIFY_DOMAINS = 5;
export const CRAWLER_TEXT_MAX = 100;
export const CRAWLER_SOURCE_MAX = 500;

/** The worker reads a file of ranges once a day… */
export const CRAWLER_RANGES_REFRESH_MS = 24 * 60 * 60 * 1000;
/** …looks every hour whether one is due… */
export const CRAWLER_RANGES_CHECK_MS = 60 * 60 * 1000;
/** …and gives the operator this long to answer. */
export const CRAWLER_RANGES_TIMEOUT_MS = 10_000;

/** Rows an admin added come after the built-in ones. */
const CUSTOM_POSITION = 1000;

export interface Crawler {
  id: string;
  token: string;
  operator: string;
  purpose: CrawlerPurpose;
  builtin: boolean;
  uaMatch: string | null;
  verifyMethod: CrawlerVerifyMethod;
  verifySource: string | null;
  verifyDomains: string[];
  /** The ranges visits are judged by now; null when the method is another or none are known. */
  ranges: string[] | null;
  /**
   * `official`: read from the operator's file; `builtin`: that file as shipped with the version;
   * `page`: copied from a page of the operator's, who has no file (`rangesPage`).
   */
  rangesFrom: 'official' | 'builtin' | 'page' | null;
  rangesPage: { url: string; checkedOn: string } | null;
  rangesFetchedAt: Date | null;
  rangesCheckedAt: Date | null;
  rangesError: string | null;
  blocked: boolean;
  tracked: boolean;
}

/** Whether robots.txt can turn it away: search engines' own crawlers go by the indexing switch. */
export function isBlockable(crawler: Pick<Crawler, 'purpose'>): boolean {
  return crawler.purpose !== 'engine';
}

/** Whether its visits can be counted at all (robots.txt-only names have no User-Agent). */
export function isCountable(crawler: Pick<Crawler, 'uaMatch'>): boolean {
  return crawler.uaMatch !== null;
}

type Row = typeof schema.crawlers.$inferSelect;

function crawlerOf(row: Row): Crawler {
  const byRanges = row.verifyMethod === 'ip-ranges';
  const stored = byRanges && isCrawlerRangeList(row.ranges) ? row.ranges : null;
  const shipped = byRanges && stored === null ? builtInRanges(row.verifySource) : null;
  const listed =
    byRanges && row.builtin && row.verifySource === null ? listedRanges(row.token) : null;
  return {
    id: row.id,
    token: row.token,
    operator: row.operator,
    purpose: row.purpose,
    builtin: row.builtin,
    uaMatch: row.uaMatch,
    verifyMethod: row.verifyMethod,
    verifySource: row.verifySource,
    verifyDomains: Array.isArray(row.verifyDomains) ? row.verifyDomains : [],
    ranges: stored ?? shipped ?? listed?.ranges ?? null,
    rangesFrom: stored ? 'official' : shipped ? 'builtin' : listed ? 'page' : null,
    rangesPage: listed && { url: listed.page, checkedOn: listed.checkedOn },
    rangesFetchedAt: stored ? row.rangesFetchedAt : null,
    rangesCheckedAt: row.rangesCheckedAt,
    rangesError: row.rangesError,
    blocked: row.blocked,
    tracked: row.tracked,
  };
}

const LOCK = sql`select pg_advisory_xact_lock(hashtext('bluepax.crawlers'))`;

/**
 * Brings the built-in rows in line with this version: new ones are added (not blocked,
 * counted), known ones get the version's rules and place while `blocked` and `tracked` stay as
 * the admin left them, and a row the version no longer knows becomes the admin's. A crawler
 * the admin had added under the name of a new built-in one becomes built-in the same way —
 * except a search engine's that the admin turns away: a built-in one cannot be, so the row
 * stays the admin's and robots.txt stays as it was (docs/adr/0085). Idempotent.
 */
export async function syncBuiltInCrawlers(db: Database): Promise<void> {
  const c = schema.crawlers;
  await db.transaction(async (tx) => {
    // One sync at a time, so two processes starting together do not both insert.
    await tx.execute(LOCK);
    const rows = await tx.select().from(c);
    const byToken = new Map(rows.map((row) => [row.token.toLowerCase(), row]));
    const known = new Set<string>();
    for (const [index, crawler] of BUILT_IN_CRAWLERS.entries()) {
      known.add(crawler.token.toLowerCase());
      const { verify } = crawler;
      const rules = {
        token: crawler.token,
        operator: crawler.operator,
        purpose: crawler.purpose,
        builtin: true,
        uaMatch: crawler.uaMatch,
        verifyMethod: verify.method === 'listed-ranges' ? 'ip-ranges' : verify.method,
        verifySource: verify.method === 'ip-ranges' ? verify.source : null,
        verifyDomains: verify.method === 'reverse-dns' ? [...verify.domains] : [],
        position: index + 1,
      };
      const row = byToken.get(crawler.token.toLowerCase());
      if (!row) {
        await tx.insert(c).values(rules);
        continue;
      }
      if (!row.builtin && row.blocked && rules.purpose === 'engine') continue;
      const same =
        row.token === rules.token &&
        row.operator === rules.operator &&
        row.purpose === rules.purpose &&
        row.builtin &&
        row.uaMatch === rules.uaMatch &&
        row.verifyMethod === rules.verifyMethod &&
        row.verifySource === rules.verifySource &&
        JSON.stringify(row.verifyDomains) === JSON.stringify(rules.verifyDomains) &&
        row.position === rules.position;
      if (same) continue;
      // Ranges read from another file say nothing about the new one.
      const moved = row.verifySource !== rules.verifySource;
      await tx
        .update(c)
        .set({
          ...rules,
          ...(moved && {
            ranges: null,
            rangesFetchedAt: null,
            rangesCheckedAt: null,
            rangesError: null,
          }),
          // A search engine's crawler is never turned away one by one.
          ...(rules.purpose === 'engine' && { blocked: false }),
          updatedAt: sql`now()`,
        })
        .where(eq(c.id, row.id));
    }
    const retired = rows.filter((row) => row.builtin && !known.has(row.token.toLowerCase()));
    if (retired.length > 0) {
      await tx
        .update(c)
        .set({ builtin: false, purpose: 'other', position: CUSTOM_POSITION, updatedAt: sql`now()` })
        .where(
          inArray(
            c.id,
            retired.map((row) => row.id),
          ),
        );
    }
  });
}

const synced = new WeakMap<object, Promise<void>>();

/**
 * The built-in rows exist: once per process and database. The start does it (`startup`); the
 * functions below ask again so that nothing depends on the order things start in.
 */
export function builtInCrawlersReady(db: Database): Promise<void> {
  let ready = synced.get(db);
  if (!ready) {
    ready = syncBuiltInCrawlers(db).catch((error: unknown) => {
      synced.delete(db);
      throw error;
    });
    synced.set(db, ready);
  }
  return ready;
}

/** Every crawler, built-in ones first in the version's order, then the admins' by name. */
export async function listCrawlers(db: Database): Promise<Crawler[]> {
  await builtInCrawlersReady(db);
  const c = schema.crawlers;
  const rows = await db
    .select()
    .from(c)
    .orderBy(asc(c.position), asc(sql`lower(${c.token})`));
  return rows.map(crawlerOf);
}

export async function getCrawler(db: Database, id: string): Promise<Crawler | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const [row] = await db.select().from(schema.crawlers).where(eq(schema.crawlers.id, id));
  return row ? crawlerOf(row) : null;
}

/** The names robots.txt turns away, in the order of the list. */
export async function blockedCrawlers(db: Database): Promise<string[]> {
  await builtInCrawlersReady(db);
  const c = schema.crawlers;
  const rows = await db
    .select({ token: c.token })
    .from(c)
    .where(and(eq(c.blocked, true), ne(c.purpose, 'engine')))
    .orderBy(asc(c.position), asc(sql`lower(${c.token})`));
  return rows.map((row) => row.token);
}

/**
 * Sets which crawlers robots.txt turns away to exactly `tokens` (the robots form). Unknown
 * names and search engines' crawlers are refused. Returns whether anything changed; the caller
 * writes the audit entry and announces the change. The built-in rows must exist
 * (`builtInCrawlersReady`) before the caller's transaction starts.
 */
export async function setBlockedCrawlers(
  tx: Executor,
  tokens: readonly string[],
): Promise<boolean> {
  const c = schema.crawlers;
  const rows = await tx
    .select({ id: c.id, token: c.token, blocked: c.blocked, purpose: c.purpose })
    .from(c)
    .for('update');
  const wanted = new Set(tokens.map((token) => token.toLowerCase()));
  const blockable = new Set(
    rows.filter((row) => row.purpose !== 'engine').map((row) => row.token.toLowerCase()),
  );
  if ([...wanted].some((token) => !blockable.has(token))) {
    throw new InvalidInputError(['blockedAiCrawlers']);
  }
  const block = rows.filter((row) => !row.blocked && wanted.has(row.token.toLowerCase()));
  const allow = rows.filter((row) => row.blocked && !wanted.has(row.token.toLowerCase()));
  const set = async (ids: string[], blocked: boolean) => {
    if (ids.length === 0) return;
    await tx
      .update(c)
      .set({ blocked, updatedAt: sql`now()` })
      .where(inArray(c.id, ids));
  };
  await set(
    block.map((row) => row.id),
    true,
  );
  await set(
    allow.map((row) => row.id),
    false,
  );
  return block.length + allow.length > 0;
}

/** The crawlers the frontend looks for: counted ones that have a User-Agent. */
export async function crawlerRules(db: Database): Promise<{ token: string; match: string }[]> {
  return (await listCrawlers(db)).flatMap((crawler) =>
    crawler.tracked && crawler.uaMatch !== null
      ? [{ token: crawler.token, match: crawler.uaMatch }]
      : [],
  );
}

/** A counted crawler as the Event API judges a visit by it. */
export interface CountedCrawler {
  token: string;
  /** What the User-Agent contains. */
  match: string;
  verifyMethod: CrawlerVerifyMethod;
  /** Ready for matching; null when the method is another or no ranges are known. */
  ranges: AddressRanges | null;
  /** Host name suffixes, each with its leading dot. */
  domains: string[];
}

const counted = new WeakMap<object, { mark: string; list: CountedCrawler[] }>();

/**
 * The counted crawlers with their ranges ready for matching. Kept per process until the list
 * changes: every change of a row moves its `updated_at`, so one small query tells.
 */
export async function countedCrawlers(db: Database): Promise<CountedCrawler[]> {
  await builtInCrawlersReady(db);
  const c = schema.crawlers;
  const [state] = await db
    .select({
      n: sql<number>`count(*)::int`,
      latest: sql<string>`coalesce(max(${c.updatedAt}), 'epoch')::text`,
    })
    .from(c);
  const mark = `${state?.n ?? 0}/${state?.latest ?? ''}`;
  const kept = counted.get(db);
  if (kept?.mark === mark) return kept.list;
  const list = (await listCrawlers(db)).flatMap((crawler): CountedCrawler[] => {
    if (!crawler.tracked || crawler.uaMatch === null) return [];
    return [
      {
        token: crawler.token,
        match: crawler.uaMatch,
        verifyMethod: crawler.verifyMethod,
        ranges: crawler.ranges ? parseRanges(crawler.ranges) : null,
        domains: crawler.verifyDomains,
      },
    ];
  });
  counted.set(db, { mark, list });
  return list;
}

/**
 * The ticks of the list page: exactly the crawlers in `tracked` are counted (among those that
 * have a User-Agent) and exactly those in `blocked` are turned away by robots.txt (among those
 * that can be). One audit entry names the crawlers whose ticks changed; a change of `blocked`
 * changes robots.txt and is announced.
 */
export async function saveCrawlerTicks(
  db: Database,
  input: { tracked: readonly string[]; blocked: readonly string[] },
  actor: Actor,
): Promise<{ changed: number }> {
  await builtInCrawlersReady(db);
  const c = schema.crawlers;
  const tracked = new Set(input.tracked);
  const blocked = new Set(input.blocked);
  return db.transaction(async (tx) => {
    // In the order of the list, so the audit entry names the crawlers the way the page does.
    const rows = await tx
      .select()
      .from(c)
      .orderBy(asc(c.position), asc(sql`lower(${c.token})`))
      .for('update');
    const details: Record<string, string[]> = {
      counted: [],
      notCounted: [],
      blocked: [],
      allowed: [],
    };
    let changed = 0;
    for (const row of rows) {
      const wantTracked = row.uaMatch === null ? row.tracked : tracked.has(row.id);
      const wantBlocked = row.purpose === 'engine' ? false : blocked.has(row.id);
      if (wantTracked === row.tracked && wantBlocked === row.blocked) continue;
      changed += 1;
      if (wantTracked !== row.tracked) {
        details[wantTracked ? 'counted' : 'notCounted']!.push(row.token);
      }
      if (wantBlocked !== row.blocked)
        details[wantBlocked ? 'blocked' : 'allowed']!.push(row.token);
      await tx
        .update(c)
        .set({ tracked: wantTracked, blocked: wantBlocked, updatedAt: sql`now()` })
        .where(eq(c.id, row.id));
    }
    if (changed > 0) {
      await audit(tx, {
        action: 'seo.update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'seo.crawlers',
        details,
        ip: actor.ip,
      });
      if (details.blocked!.length + details.allowed!.length > 0) await emitSiteUpdated(tx);
    }
    return { changed };
  });
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    // Control characters belong in none of these fields.
    .regex(/^\P{Cc}*$/u);

/** A host name suffix such as `.search.msn.com`: at least two labels, written with the dot. */
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => (value.startsWith('.') ? value : `.${value}`))
  .pipe(
    z
      .string()
      .max(253)
      .regex(/^(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?){2,}$/),
  );

const crawlerInput = z
  .strictObject({
    /** A robots.txt product token: letters, digits and `-_.`, no spaces. */
    token: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
    operator: text(CRAWLER_TEXT_MAX),
    /** Empty: the token itself. */
    uaMatch: text(CRAWLER_TEXT_MAX),
    verifyMethod: z.enum(['ip-ranges', 'reverse-dns', 'none']),
    verifySource: z.string().trim().max(CRAWLER_SOURCE_MAX),
    verifyDomains: z.array(z.string()).max(50),
    blocked: z.boolean(),
    tracked: z.boolean(),
  })
  .transform((value, ctx) => {
    const uaMatch = value.uaMatch === '' ? value.token : value.uaMatch;
    // One or two letters would match half the Web's user agents.
    if (uaMatch.length < 3) ctx.addIssue({ code: 'custom', path: ['uaMatch'], message: 'short' });
    let verifySource: string | null = null;
    let verifyDomains: string[] = [];
    if (value.verifyMethod === 'ip-ranges') {
      const ok = URL.canParse(value.verifySource) && /^https:\/\//i.test(value.verifySource);
      if (!ok) ctx.addIssue({ code: 'custom', path: ['verifySource'], message: 'https URL' });
      verifySource = value.verifySource;
    }
    if (value.verifyMethod === 'reverse-dns') {
      const lines = value.verifyDomains.map((line) => line.trim()).filter(Boolean);
      const parsed = z.array(domain).min(1).max(MAX_VERIFY_DOMAINS).safeParse(lines);
      if (!parsed.success) {
        ctx.addIssue({ code: 'custom', path: ['verifyDomains'], message: 'host suffixes' });
      } else {
        verifyDomains = [...new Set(parsed.data)];
      }
    }
    return { ...value, uaMatch, verifySource, verifyDomains };
  });

export type CrawlerInput = z.input<typeof crawlerInput>;

async function tokenTaken(tx: Executor, token: string, exceptId?: string): Promise<boolean> {
  const c = schema.crawlers;
  const rows = await tx
    .select({ id: c.id })
    .from(c)
    .where(sql`lower(${c.token}) = ${token.toLowerCase()}`);
  return rows.some((row) => row.id !== exceptId);
}

/** Adds a crawler of the admin's own. */
export async function createCrawler(
  db: Database,
  input: unknown,
  actor: Actor,
): Promise<{ id: string }> {
  await builtInCrawlersReady(db);
  const value = parseInput(crawlerInput, input);
  const c = schema.crawlers;
  return db.transaction(async (tx) => {
    await tx.execute(LOCK);
    if (await tokenTaken(tx, value.token)) throw new SeoError('crawler_exists');
    const [counted] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(c)
      .where(eq(c.builtin, false));
    if ((counted?.n ?? 0) >= MAX_CUSTOM_CRAWLERS) throw new SeoError('too_many_crawlers');
    const [row] = await tx
      .insert(c)
      .values({
        token: value.token,
        operator: value.operator,
        purpose: 'other',
        builtin: false,
        uaMatch: value.uaMatch,
        verifyMethod: value.verifyMethod,
        verifySource: value.verifySource,
        verifyDomains: value.verifyDomains,
        blocked: value.blocked,
        tracked: value.tracked,
        position: CUSTOM_POSITION,
      })
      .returning({ id: c.id });
    await audit(tx, {
      action: 'seo.crawler_create',
      actorId: actor.id,
      targetType: 'crawler',
      targetId: row!.id,
      details: { token: value.token, verifyMethod: value.verifyMethod, blocked: value.blocked },
      ip: actor.ip,
    });
    // robots.txt changes with a blocked crawler.
    if (value.blocked) await emitSiteUpdated(tx);
    return { id: row!.id };
  });
}

/** Changes a crawler of the admin's own; a built-in one is refused. */
export async function updateCrawler(
  db: Database,
  id: string,
  input: unknown,
  actor: Actor,
): Promise<void> {
  const value = parseInput(crawlerInput, input);
  const c = schema.crawlers;
  await db.transaction(async (tx) => {
    await tx.execute(LOCK);
    const [before] = z.uuid().safeParse(id).success
      ? await tx.select().from(c).where(eq(c.id, id)).for('update')
      : [];
    if (!before || before.builtin) throw new SeoError('not_found');
    if (await tokenTaken(tx, value.token, id)) throw new SeoError('crawler_exists');
    const moved =
      before.verifyMethod !== value.verifyMethod || before.verifySource !== value.verifySource;
    await tx
      .update(c)
      .set({
        token: value.token,
        operator: value.operator,
        uaMatch: value.uaMatch,
        verifyMethod: value.verifyMethod,
        verifySource: value.verifySource,
        verifyDomains: value.verifyDomains,
        blocked: value.blocked,
        tracked: value.tracked,
        ...(moved && {
          ranges: null,
          rangesFetchedAt: null,
          rangesCheckedAt: null,
          rangesError: null,
        }),
        updatedAt: sql`now()`,
      })
      .where(eq(c.id, id));
    const fields: string[] = (
      [
        'token',
        'operator',
        'uaMatch',
        'verifyMethod',
        'verifySource',
        'blocked',
        'tracked',
      ] as const
    ).filter((field) => before[field] !== value[field]);
    if (JSON.stringify(before.verifyDomains) !== JSON.stringify(value.verifyDomains)) {
      fields.push('verifyDomains');
    }
    if (fields.length === 0) return;
    await audit(tx, {
      action: 'seo.crawler_update',
      actorId: actor.id,
      targetType: 'crawler',
      targetId: id,
      details: { token: value.token, fields },
      ip: actor.ip,
    });
    const inRobots = before.blocked || value.blocked;
    if (inRobots && (before.blocked !== value.blocked || before.token !== value.token)) {
      await emitSiteUpdated(tx);
    }
  });
}

/** Removes a crawler of the admin's own; its counts stay (they carry the name, not a key). */
export async function deleteCrawler(db: Database, id: string, actor: Actor): Promise<void> {
  const c = schema.crawlers;
  await db.transaction(async (tx) => {
    const [before] = z.uuid().safeParse(id).success
      ? await tx.select().from(c).where(eq(c.id, id)).for('update')
      : [];
    if (!before || before.builtin) throw new SeoError('not_found');
    await tx.delete(c).where(eq(c.id, id));
    await audit(tx, {
      action: 'seo.crawler_delete',
      actorId: actor.id,
      targetType: 'crawler',
      targetId: id,
      details: { token: before.token },
      ip: actor.ip,
    });
    if (before.blocked) await emitSiteUpdated(tx);
  });
}

// ---------------------------------------------------------------------------------------------
// The daily read of the operators' files

/** Why a file could not be used; the list page shows it as `seo_crawler_ranges_error_<code>`. */
export const RANGES_ERRORS = [
  'unreachable',
  'timeout',
  'address_not_allowed',
  'http_error',
  'too_large',
  'not_json',
  'not_ranges',
] as const;
export type RangesError = (typeof RANGES_ERRORS)[number];

export type RangesRead = { ok: true; ranges: string[] } | { ok: false; error: RangesError };

export interface RangesRefreshOptions {
  now?: Date;
  /** Reads a file; tests pass their own. */
  read?: (source: string) => Promise<RangesRead>;
  /** BLUEPAX_CRAWLER_RANGES_ENDPOINT (development and tests). */
  endpoint?: string | undefined;
  /** Reads even files read less than a day ago. */
  force?: boolean;
}

/**
 * The worker's read of the files of ranges: every file that counted crawlers are verified by
 * and that was not tried within a day. A file that cannot be read, or does not hold what can
 * pass for a crawler's ranges, leaves the earlier ranges in use — the stored ones, else those
 * shipped with the version — and only notes the reason on its rows; it is tried again a day
 * later. Never throws.
 */
export async function refreshCrawlerRanges(
  db: Database,
  options: RangesRefreshOptions = {},
): Promise<{ updated: number; failed: number }> {
  const now = options.now ?? new Date();
  const read = options.read ?? ((source) => readRangesFile(source, options.endpoint));
  const c = schema.crawlers;
  let updated = 0;
  let failed = 0;
  try {
    await builtInCrawlersReady(db);
    const rows = await db
      .select({ source: c.verifySource, checkedAt: c.rangesCheckedAt })
      .from(c)
      .where(and(eq(c.verifyMethod, 'ip-ranges'), eq(c.tracked, true)));
    const due = new Set<string>();
    for (const row of rows) {
      if (!row.source) continue;
      const fresh =
        row.checkedAt !== null &&
        now.getTime() - row.checkedAt.getTime() < CRAWLER_RANGES_REFRESH_MS;
      if (options.force || !fresh) due.add(row.source);
    }
    // Side by side: one slow operator does not hold up the others.
    const results = await Promise.all(
      [...due].map(async (source) => ({ source, result: await read(source) })),
    );
    for (const { source, result } of results) {
      const where = and(eq(c.verifyMethod, 'ip-ranges'), eq(c.verifySource, source));
      if (result.ok) {
        updated += 1;
        await db
          .update(c)
          .set({
            ranges: result.ranges,
            rangesFetchedAt: now,
            rangesCheckedAt: now,
            rangesError: null,
            updatedAt: sql`now()`,
          })
          .where(where);
      } else {
        failed += 1;
        await db
          .update(c)
          .set({ rangesCheckedAt: now, rangesError: result.error, updatedAt: sql`now()` })
          .where(where);
        log('warn', 'could not update the address ranges of a crawler; the earlier ones stay', {
          source,
          error: result.error,
        });
      }
    }
    if (updated > 0) log('info', 'crawler address ranges updated', { files: updated });
  } catch (error) {
    log('warn', 'could not update the address ranges of the crawlers', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { updated, failed };
}

/** What an answer of an operator's server is worth. */
export function rangesOfFetch(result: OutboundResult): RangesRead {
  if (!result.ok) {
    if (result.error === 'timeout' || result.error === 'address_not_allowed') {
      return { ok: false, error: result.error };
    }
    return { ok: false, error: 'unreachable' };
  }
  const { response } = result;
  if (response.status !== 200) return { ok: false, error: 'http_error' };
  if (response.truncated) return { ok: false, error: 'too_large' };
  let document: unknown;
  try {
    document = JSON.parse(response.body.toString('utf8'));
  } catch {
    return { ok: false, error: 'not_json' };
  }
  const ranges = rangesOfDocument(document);
  return ranges ? { ok: true, ranges } : { ok: false, error: 'not_ranges' };
}

/** Reads one file of ranges; never throws. */
export async function readRangesFile(source: string, endpoint?: string): Promise<RangesRead> {
  // Development and tests: every file is asked from one local address instead.
  const url = endpoint
    ? `${endpoint}${endpoint.includes('?') ? '&' : '?'}source=${encodeURIComponent(source)}`
    : source;
  const result = await fetchChecked(url, {
    allowPrivate: Boolean(endpoint),
    timeoutMs: CRAWLER_RANGES_TIMEOUT_MS,
    maxBytes: MAX_RANGES_BYTES,
    headers: { accept: 'application/json' },
  });
  return rangesOfFetch(result);
}
