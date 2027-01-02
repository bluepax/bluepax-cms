// The redirect table in the admin (docs/spec/README.md chapter 16, docs/adr/0023): list,
// add, edit and delete entries, import a CSV file and export the table as one. Every change
// follows the rules of RedirectPlan in one transaction under the table's lock.
import {
  REDIRECT_SOURCES,
  schema,
  type Database,
  type RedirectSource,
  type RedirectStatus,
} from '@bluepax/db';
import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { writtenPath, writtenTarget } from '#lib/redirect-paths.ts';
import { audit } from '../../audit.ts';
import { contentPaths, currentRouting } from '../../content/routes.ts';
import { escapeLike, isUuid } from '../../content/status.ts';
import { parseCsv } from './csv.ts';
import { SeoError, type CsvRowIssue } from './errors.ts';
import { chainKey, normalizeSource, normalizeTarget } from './paths.ts';
import { RedirectPlan, type RedirectRule } from './plan.ts';
import {
  allEntries,
  applyPlan,
  liveCheck,
  lockRedirects,
  relevantEntries,
  type RedirectActor,
  type RedirectMeta,
} from './store.ts';

export interface RedirectView {
  id: string;
  from: string;
  to: string | null;
  status: RedirectStatus;
  source: RedirectSource;
  contentType: string | null;
  contentId: string | null;
  locale: string | null;
  updatedAt: Date;
  updatedBy: string | null;
}

export interface RedirectFilter {
  /** Part of the source or target. */
  q?: string;
  status?: RedirectStatus;
  source?: RedirectSource;
  page?: number;
  pageSize?: number;
}

export const REDIRECT_PAGE_SIZE = 50;

const r = schema.redirects;

const viewColumns = {
  id: r.id,
  from: r.fromPath,
  to: r.toPath,
  status: r.status,
  source: r.source,
  contentType: r.contentType,
  contentId: r.contentId,
  locale: r.locale,
  updatedAt: r.updatedAt,
  updatedBy: schema.users.displayName,
};

/** Entries, most recently changed first. */
export async function listRedirects(
  db: Database,
  filter: RedirectFilter = {},
): Promise<{ items: RedirectView[]; total: number; page: number; pageSize: number }> {
  const pageSize = Math.min(Math.max(filter.pageSize ?? REDIRECT_PAGE_SIZE, 1), 200);
  const q = filter.q?.trim().toLowerCase();
  const where = and(
    q
      ? (or(ilike(r.fromPath, `%${escapeLike(q)}%`), ilike(r.toPath, `%${escapeLike(q)}%`)) as SQL)
      : undefined,
    filter.status ? eq(r.status, filter.status) : undefined,
    filter.source ? eq(r.source, filter.source) : undefined,
  );
  const [total] = await db.select({ n: count() }).from(r).where(where);
  // Deleting the only entry of the last page leaves the address on a page that is no more.
  const last = Math.max(Math.ceil((total?.n ?? 0) / pageSize), 1);
  const page = Math.min(Math.max(filter.page ?? 1, 1), last);
  const items = await db
    .select(viewColumns)
    .from(r)
    .leftJoin(schema.users, eq(schema.users.id, r.updatedBy))
    .where(where)
    .orderBy(desc(r.updatedAt), asc(r.fromPath))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  return { items, total: total?.n ?? 0, page, pageSize };
}

export async function getRedirect(db: Database, id: string): Promise<RedirectView> {
  if (!isUuid(id)) throw new SeoError('not_found');
  const [row] = await db
    .select(viewColumns)
    .from(r)
    .leftJoin(schema.users, eq(schema.users.id, r.updatedBy))
    .where(eq(r.id, id));
  if (!row) throw new SeoError('not_found');
  return row;
}

export interface RedirectInput {
  from: string;
  to: string;
  /** `301` or `410`; anything else is refused. */
  status: string;
}

/** A form's values in normal form, or the fields that are wrong. */
function parseRule(input: RedirectInput): RedirectRule {
  const fields: string[] = [];
  const status = input.status === '410' ? 410 : input.status === '301' ? 301 : null;
  if (status === null) fields.push('status');
  const from = normalizeSource(input.from);
  if (from === null) fields.push('from');
  let to: string | null = null;
  if (status === 301) {
    to = normalizeTarget(input.to);
    if (to === null) fields.push('to');
  } else if (status === 410 && input.to.trim() !== '') {
    fields.push('to');
  }
  if (fields.length > 0) throw new SeoError('invalid', { fields });
  return { from: from!, to, status: status! };
}

const ISSUE_FIELDS = { loop: 'to', target_gone: 'to', from_live: 'from' } as const;

/**
 * Adds an entry (`id` null) or changes one. Refused: a source another entry has
 * (`from_taken`), the address of published content (`from_live`), a loop and a target that is
 * a 410 entry. Entries that led to the source follow the new entry.
 */
export async function saveRedirect(
  db: Database,
  id: string | null,
  input: RedirectInput,
  actor: RedirectActor,
): Promise<string> {
  if (id !== null && !isUuid(id)) throw new SeoError('not_found');
  const rule = parseRule(input);
  return db.transaction(async (tx) => {
    await lockRedirects(tx);
    const [existing] = id
      ? await tx
          .select({
            id: r.id,
            from: r.fromPath,
            to: r.toPath,
            status: r.status,
            contentType: r.contentType,
            contentId: r.contentId,
            locale: r.locale,
          })
          .from(r)
          .where(eq(r.id, id))
      : [];
    if (id && !existing) throw new SeoError('not_found');
    const [taken] = await tx.select({ id: r.id }).from(r).where(eq(r.fromPath, rule.from));
    if (taken && taken.id !== id) throw new SeoError('from_taken', { fields: ['from'] });

    const setup = await currentRouting(tx);
    const live = await liveCheck(tx, setup, [rule.from]);
    const key = rule.to === null ? null : chainKey(rule.to);
    const plan = new RedirectPlan<RedirectMeta>(
      await relevantEntries(tx, [
        rule.from,
        ...(existing ? [existing.from] : []),
        ...(key ? [key] : []),
      ]),
    );
    if (existing && existing.from !== rule.from) plan.remove(existing.from);
    const meta: RedirectMeta = {
      source: 'manual',
      contentType: existing?.contentType ?? null,
      contentId: existing?.contentId ?? null,
      locale: existing?.locale ?? null,
    };
    const issue = plan.set(rule, meta, live);
    if (issue) throw new SeoError(issue, { fields: [ISSUE_FIELDS[issue]] });
    const { changes } = await applyPlan(tx, plan, actor);
    const [row] = await tx.select({ id: r.id }).from(r).where(eq(r.fromPath, rule.from));
    const saved = plan.get(rule.from)!;
    await audit(tx, {
      action: existing ? 'seo.redirect_update' : 'seo.redirect_create',
      actorId: actor.id,
      targetType: 'redirect',
      targetId: row!.id,
      details: {
        from: saved.from,
        to: saved.to,
        status: saved.status,
        ...(existing && {
          before: { from: existing.from, to: existing.to, status: existing.status },
        }),
        followed: changes.followed.map((f) => f.from).slice(0, 50),
      },
      ip: actor.ip,
    });
    return row!.id;
  });
}

export async function deleteRedirect(
  db: Database,
  id: string,
  actor: RedirectActor,
): Promise<void> {
  if (!isUuid(id)) throw new SeoError('not_found');
  await db.transaction(async (tx) => {
    await lockRedirects(tx);
    const [row] = await tx
      .select({ from: r.fromPath, to: r.toPath, status: r.status })
      .from(r)
      .where(eq(r.id, id));
    if (!row) throw new SeoError('not_found');
    const plan = new RedirectPlan<RedirectMeta>([row]);
    plan.remove(row.from);
    await applyPlan(tx, plan, actor);
    await audit(tx, {
      action: 'seo.redirect_delete',
      actorId: actor.id,
      targetType: 'redirect',
      targetId: id,
      details: { from: row.from, to: row.to, status: row.status },
      ip: actor.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// CSV (chapter 16): UTF-8, a byte order mark allowed, the header `from,to,status`.

/** Larger files are refused before they are read. */
export const CSV_MAX_BYTES = 2 * 1024 * 1024;
export const CSV_MAX_ROWS = 20_000;
const CSV_COLUMNS = ['from', 'to', 'status'] as const;
/** At most this many problems are reported. */
const MAX_ISSUES = 200;

export interface ImportResult {
  rows: number;
  created: number;
  updated: number;
  /** Entries that followed an imported one. */
  followed: number;
}

/**
 * Imports a CSV file as a whole: every row is checked (form, duplicates, loops, targets that
 * are 410, addresses of published content) and any problem refuses the whole file with every
 * row's problem; otherwise all rows are written, an existing source is overwritten.
 */
export async function importRedirects(
  db: Database,
  bytes: Uint8Array,
  actor: RedirectActor,
): Promise<ImportResult> {
  if (bytes.byteLength > CSV_MAX_BYTES) throw new SeoError('csv', { file: 'too_large' });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new SeoError('csv', { file: 'encoding' });
  }
  const records = parseCsv(text);
  const [header] = records;
  if (!header) throw new SeoError('csv', { file: 'empty' });
  // Cell by cell: one quoted cell `"from,to,status"` is no header of three columns.
  const names = header.cells.map((c) => c.trim().toLowerCase());
  if (
    header.malformed ||
    names.length !== CSV_COLUMNS.length ||
    CSV_COLUMNS.some((name, i) => names[i] !== name)
  ) {
    throw new SeoError('csv', { file: 'header' });
  }
  const rows = records
    .slice(1)
    .filter((record) => record.malformed || record.cells.some((c) => c.trim() !== ''));
  if (rows.length === 0) throw new SeoError('csv', { file: 'empty' });
  if (rows.length > CSV_MAX_ROWS) throw new SeoError('csv', { file: 'too_many_rows' });

  const issues: CsvRowIssue[] = [];
  const rules: { line: number; rule: RedirectRule }[] = [];
  const seen = new Set<string>();
  for (const { line, cells, malformed } of rows) {
    if (malformed) {
      issues.push({ line, code: 'quotes' });
      continue;
    }
    if (cells.length !== 3) {
      issues.push({ line, code: 'columns' });
      continue;
    }
    const [from, to, status] = cells.map((c) => c.trim()) as [string, string, string];
    const code = status === '' ? 301 : status === '301' ? 301 : status === '410' ? 410 : null;
    const source = normalizeSource(from);
    if (code === null) issues.push({ line, code: 'status' });
    if (source === null) issues.push({ line, code: 'from' });
    let target: string | null = null;
    if (code === 301) {
      target = normalizeTarget(to);
      if (target === null) issues.push({ line, code: 'to' });
    } else if (code === 410 && to !== '') {
      issues.push({ line, code: 'to_not_allowed' });
    }
    if (source === null || code === null || (code === 301 && target === null)) continue;
    if (seen.has(source)) {
      issues.push({ line, code: 'duplicate' });
      continue;
    }
    seen.add(source);
    rules.push({ line, rule: { from: source, to: target, status: code } });
  }

  return db.transaction(async (tx) => {
    await lockRedirects(tx);
    const live = await contentPaths(tx, await currentRouting(tx));
    const before = await allEntries(tx);
    const existing = new Set(before.map((e) => e.from));
    const plan = new RedirectPlan<RedirectMeta>(before);
    const meta: RedirectMeta = {
      source: 'import',
      contentType: null,
      contentId: null,
      locale: null,
    };
    for (const { line, rule } of rules) {
      const issue = plan.set(rule, meta, (path) => live.has(path));
      if (issue) issues.push({ line, code: issue });
    }
    if (issues.length > 0) {
      issues.sort((a, b) => a.line - b.line);
      throw new SeoError('csv', { rows: issues.slice(0, MAX_ISSUES) });
    }
    const { changes } = await applyPlan(tx, plan, actor);
    const created = rules.filter(({ rule }) => !existing.has(rule.from)).length;
    const result: ImportResult = {
      rows: rules.length,
      created,
      updated: rules.length - created,
      followed: changes.followed.length,
    };
    await audit(tx, {
      action: 'seo.redirects_import',
      actorId: actor.id,
      targetType: 'redirects',
      details: { ...result },
      ip: actor.ip,
    });
    return result;
  });
}

/** A CSV cell, quoted when it has to be. */
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * The whole table as a CSV file that `importRedirects` reads back as the same table, sources in
 * order: paths are written so that decoding them gives what is stored (docs/adr/0090).
 */
export async function exportRedirects(db: Database): Promise<string> {
  const rows = await db
    .select({ from: r.fromPath, to: r.toPath, status: r.status })
    .from(r)
    .orderBy(asc(r.fromPath));
  const lines = rows.map((row) =>
    [writtenPath(row.from), row.to === null ? '' : writtenTarget(row.to), String(row.status)]
      .map(csvCell)
      .join(','),
  );
  return `from,to,status\r\n${lines.map((l) => `${l}\r\n`).join('')}`;
}

/** Counts by status, for the overview. */
export async function redirectCounts(
  db: Database,
): Promise<{ total: number; moved: number; gone: number; external: number }> {
  const [row] = await db
    .select({
      total: count(),
      moved: sql<number>`count(*) filter (where ${r.status} = 301)::int`,
      gone: sql<number>`count(*) filter (where ${r.status} = 410)::int`,
      external: sql<number>`count(*) filter (where ${r.toPath} ~* '^https?://')::int`,
    })
    .from(r);
  return {
    total: row?.total ?? 0,
    moved: row?.moved ?? 0,
    gone: row?.gone ?? 0,
    external: row?.external ?? 0,
  };
}

export { REDIRECT_SOURCES };
