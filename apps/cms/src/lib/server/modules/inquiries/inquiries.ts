// The inquiries in the admin (docs/spec/README.md chapter 11, "处理与通知"; docs/adr/0044): the list
// with its filters, the statistics, one inquiry with its notes, and what editors do with it —
// status, notes, assignment, deletion. Audit entries name the inquiry by its ID only and never
// repeat what the visitor wrote, so deleting an inquiry deletes the visitor's data.
import {
  INQUIRY_STATUSES,
  schema,
  type Database,
  type Executor,
  type InquiryStatus,
} from '@bluepax/db';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { instanceSettings } from '../../instance.ts';
import { queueMail } from '../../mail/outbox.ts';
import { InvalidInputError } from '../site/values.ts';
import { ADMIN_ROLE } from '../users/auth.ts';
import type { Actor } from './definitions.ts';
import { INQUIRIES_VIEW } from './manifest.ts';
import { announceInquiry } from './notify.ts';
import { forgetInquiry } from './webhooks/deliveries.ts';
import { routeInquiry, type RoutingResult } from './routing.ts';

const i = schema.inquiries;

export const INQUIRY_PAGE_SIZE = 30;
export const NOTE_MAX = 5000;
/** Days an inquiry stopped by the honeypot is kept (chapter 25). */
export const HONEYPOT_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

export type InquiryRow = typeof schema.inquiries.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Filters, shared by the list and the export

export interface InquiryFilter {
  /** Empty: everything but spam. */
  status: InquiryStatus | 'all' | '';
  businessType: string;
  /** An account's ID, `none` for inquiries nobody has, or empty. */
  assignee: string;
  /** Days in the time zone of who asks (UTC in the Management API), `YYYY-MM-DD`; both included. */
  from: string;
  to: string;
  query: string;
}

/** Days PostgreSQL can work with and inquiries can be from; the year 0 is a date to Zod. */
const day = z.iso.date().refine((value) => value >= '1970-01-01');

/** The filter of a page's query string; what is not a filter value is ignored. */
export function inquiryFilter(params: URLSearchParams): InquiryFilter {
  const get = (name: string) => (params.get(name) ?? '').trim();
  const status = get('status');
  const assignee = get('assignee');
  const date = (name: string) => (day.safeParse(get(name)).success ? get(name) : '');
  return {
    status:
      status === 'all' || (INQUIRY_STATUSES as readonly string[]).includes(status)
        ? (status as InquiryFilter['status'])
        : '',
    businessType: get('type').slice(0, 40),
    assignee: assignee === 'none' || z.uuid().safeParse(assignee).success ? assignee : '',
    from: date('from'),
    to: date('to'),
    query: get('q').slice(0, 200),
  };
}

function conditions(filter: InquiryFilter, timeZone: string): SQL | undefined {
  const parts: (SQL | undefined)[] = [];
  if (filter.status === '') parts.push(ne(i.status, 'spam'));
  else if (filter.status !== 'all') parts.push(eq(i.status, filter.status));
  if (filter.businessType) parts.push(eq(i.businessType, filter.businessType));
  if (filter.assignee === 'none') parts.push(isNull(i.assigneeId));
  else if (filter.assignee) parts.push(eq(i.assigneeId, filter.assignee));
  if (filter.from) {
    parts.push(sql`${i.createdAt} >= (${filter.from}::date::timestamp at time zone ${timeZone})`);
  }
  if (filter.to) {
    parts.push(
      sql`${i.createdAt} < ((${filter.to}::date + 1)::timestamp at time zone ${timeZone})`,
    );
  }
  if (filter.query) {
    const like = `%${filter.query.replace(/[\\%_]/g, '\\$&')}%`;
    parts.push(
      or(
        ...[i.name, i.email, i.phone, i.company, i.city, i.message].map(
          (column) => sql`${column} ilike ${like}`,
        ),
      ),
    );
  }
  return and(...parts);
}

export interface InquiryListItem {
  id: string;
  status: InquiryStatus;
  name: string;
  company: string;
  email: string;
  phone: string;
  /** The start of the message. */
  excerpt: string;
  locale: string;
  businessType: string;
  assigneeId: string | null;
  /** Display name of the account that follows it up. */
  assignee: string | null;
  unverified: boolean;
  createdAt: Date;
}

export async function listInquiries(
  db: Executor,
  filter: InquiryFilter,
  timeZone: string,
  page = 1,
  /**
   * Rows a page; the admin's by default. The admin shows the last page for a page past it, the
   * Management API an empty one (`exact`).
   */
  options: { pageSize?: number; exact?: boolean } = {},
) {
  const pageSize = options.pageSize ?? INQUIRY_PAGE_SIZE;
  const where = conditions(filter, timeZone);
  const [counted] = await db.select({ n: count() }).from(i).where(where);
  const total = counted?.n ?? 0;
  const last = Math.max(1, Math.ceil(total / pageSize));
  const asked = Math.max(1, Number.isInteger(page) ? page : 1);
  const current = options.exact ? asked : Math.min(asked, last);
  const items: InquiryListItem[] = await db
    .select({
      id: i.id,
      status: i.status,
      name: i.name,
      company: i.company,
      email: i.email,
      phone: i.phone,
      excerpt: sql<string>`left(${i.message}, 160)`,
      locale: i.locale,
      businessType: i.businessType,
      assigneeId: i.assigneeId,
      assignee: schema.users.displayName,
      unverified: sql<boolean>`${i.turnstile} = 'unverified'`,
      createdAt: i.createdAt,
    })
    .from(i)
    .leftJoin(schema.users, eq(schema.users.id, i.assigneeId))
    .where(where)
    .orderBy(desc(i.createdAt), desc(i.id))
    .limit(pageSize)
    .offset((current - 1) * pageSize);
  return { items, total, page: current, pageSize };
}

/** Rows for the export, oldest first, read in batches so a long list never sits in memory. */
export async function* exportRows(
  db: Executor,
  filter: InquiryFilter,
  timeZone: string,
  batch = 500,
): AsyncGenerator<(InquiryRow & { assignee: string | null })[]> {
  const where = conditions(filter, timeZone);
  let after: { at: string; id: string } | null = null;
  for (;;) {
    const rows: { row: InquiryRow; assignee: string | null; at: string }[] = await db
      // The timestamp as text: a Date would lose its microseconds and repeat or skip rows.
      .select({ row: i, assignee: schema.users.displayName, at: sql<string>`${i.createdAt}::text` })
      .from(i)
      .leftJoin(schema.users, eq(schema.users.id, i.assigneeId))
      .where(
        and(
          where,
          after
            ? sql`(${i.createdAt}, ${i.id}) > (${after.at}::timestamptz, ${after.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(i.createdAt), asc(i.id))
      .limit(batch);
    if (rows.length === 0) return;
    yield rows.map(({ row, assignee }) => ({ ...row, assignee }));
    if (rows.length < batch) return;
    const last = rows.at(-1)!;
    after = { at: last.at, id: last.row.id };
  }
}

export async function countInquiries(
  db: Executor,
  filter: InquiryFilter,
  timeZone: string,
): Promise<number> {
  const [row] = await db.select({ n: count() }).from(i).where(conditions(filter, timeZone));
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------------------------
// One inquiry

export interface InquiryNote {
  id: string;
  body: string;
  author: string | null;
  createdAt: Date;
}

const isId = (id: string) => z.uuid().safeParse(id).success;

export async function getInquiry(
  db: Executor,
  id: string,
): Promise<{ inquiry: InquiryRow; notes: InquiryNote[] } | null> {
  if (!isId(id)) return null;
  const [inquiry] = await db.select().from(i).where(eq(i.id, id));
  if (!inquiry) return null;
  const n = schema.inquiryNotes;
  const notes = await db
    .select({
      id: n.id,
      body: n.body,
      author: schema.users.displayName,
      createdAt: n.createdAt,
    })
    .from(n)
    .leftJoin(schema.users, eq(schema.users.id, n.authorId))
    .where(eq(n.inquiryId, id))
    .orderBy(asc(n.createdAt), asc(n.id));
  return { inquiry, notes };
}

/** Accounts an inquiry can be assigned to: in use, and allowed to see inquiries. */
export async function assignees(db: Executor): Promise<{ id: string; name: string }[]> {
  const { users, roles, rolePermissions } = schema;
  return db
    .select({ id: users.id, name: users.displayName })
    .from(users)
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(
      and(
        isNull(users.disabledAt),
        or(
          eq(roles.key, ADMIN_ROLE),
          inArray(
            roles.id,
            db
              .select({ id: rolePermissions.roleId })
              .from(rolePermissions)
              .where(eq(rolePermissions.permission, INQUIRIES_VIEW)),
          ),
        ),
      ),
    )
    .orderBy(asc(users.displayName), asc(users.id));
}

async function lock(tx: Executor, id: string): Promise<InquiryRow> {
  if (!isId(id)) throw new InvalidInputError(['not_found']);
  const [row] = await tx.select().from(i).where(eq(i.id, id)).for('update');
  if (!row) throw new InvalidInputError(['not_found']);
  return row;
}

interface Handling {
  status: string;
  /** Account ID; empty for nobody. */
  assigneeId: string;
}

export interface InquiryUpdate extends Handling {
  /**
   * What the page showed when it was opened: only what differs from it is written, and only
   * while nobody else has changed the same thing since (`changed_since`). Left out: both are set.
   */
  seen?: Handling;
}

/** The rule of an inquiry that is stored already, from what was kept of it. */
async function routeStored(tx: Executor, inquiry: InquiryRow): Promise<RoutingResult> {
  const { catalogItems, catalogTypes } = schema;
  let catalogTypeId: string | null = null;
  // Without the copy the catalog was off or there was no such item when it came in.
  if (inquiry.catalogItem) {
    const [item] = await tx
      .select({ typeId: catalogItems.catalogTypeId })
      .from(catalogItems)
      .where(eq(catalogItems.id, inquiry.catalogItemId!));
    const [type] = item
      ? []
      : await tx
          .select({ id: catalogTypes.id })
          .from(catalogTypes)
          .where(eq(catalogTypes.key, inquiry.catalogItem.type));
    catalogTypeId = item?.typeId ?? type?.id ?? null;
  }
  const { languages } = await instanceSettings(tx);
  return routeInquiry(
    tx,
    { businessType: inquiry.businessType, catalogTypeId, fields: inquiry.fields },
    languages.primary,
  );
}

/**
 * Sets the status and who follows up. Assigning is open to anyone who may edit; the new assignee
 * gets a mail, unless they took the inquiry themselves.
 *
 * The first time an inquiry of the honeypot leaves the spam it is treated like a new one: it is
 * routed and its recipients are told, once (docs/adr/0046). Whoever it is assigned to in the same
 * step gets the mail about that only, since both say the same.
 */
export async function updateInquiry(
  db: Database,
  id: string,
  input: InquiryUpdate,
  actor: Actor,
): Promise<void> {
  const wanted = INQUIRY_STATUSES.find((s) => s === input.status);
  if (!wanted) throw new InvalidInputError(['status']);
  await db.transaction(async (tx) => {
    const before = await lock(tx, id);
    const { seen } = input;
    const current: Handling = { status: before.status, assigneeId: before.assigneeId ?? '' };
    const changed = (['status', 'assigneeId'] as const).filter(
      (name) => !seen || input[name] !== seen[name],
    );
    const overtaken = changed.filter(
      (name) => seen && current[name] !== seen[name] && current[name] !== input[name],
    );
    if (overtaken.length > 0) {
      throw new InvalidInputError(overtaken, 'changed by someone else', 'changed_since');
    }
    const status = changed.includes('status') ? wanted : before.status;
    const assigneeId = changed.includes('assigneeId')
      ? input.assigneeId || null
      : before.assigneeId;
    if (assigneeId !== before.assigneeId && assigneeId !== null) {
      const allowed = await assignees(tx);
      if (!allowed.some((user) => user.id === assigneeId)) {
        throw new InvalidInputError(['assigneeId']);
      }
    }
    if (status === before.status && assigneeId === before.assigneeId) return;
    const released =
      before.honeypotAt !== null &&
      before.releasedAt === null &&
      before.status === 'spam' &&
      status !== 'spam';
    const route = released ? await routeStored(tx, before) : null;
    await tx
      .update(i)
      .set({
        status,
        assigneeId,
        updatedAt: sql`now()`,
        ...(route && {
          releasedAt: sql`now()`,
          legalEntityId: route.entity?.id ?? null,
          legalEntity: route.entity && { name: route.entity.name },
        }),
      })
      .where(eq(i.id, id));
    let told: string | undefined;
    if (assigneeId && assigneeId !== before.assigneeId && assigneeId !== actor.id) {
      const { users } = schema;
      const [user] = await tx
        .select({ email: users.email, locale: users.locale })
        .from(users)
        .where(eq(users.id, assigneeId));
      if (user) {
        await queueMail(tx, {
          kind: 'inquiry_assigned',
          to: user.email,
          locale: user.locale === 'zh' ? 'zh' : 'en',
          params: { inquiryId: id, by: actor.id },
        });
        told = user.email;
      }
    }
    if (route) await announceInquiry(tx, id, route, told);
    await audit(tx, {
      action: 'inquiries.update',
      actorId: actor.id,
      targetType: 'inquiry',
      targetId: id,
      details: {
        ...(status !== before.status && { status: { from: before.status, to: status } }),
        ...(assigneeId !== before.assigneeId && {
          assignee: { from: before.assigneeId, to: assigneeId },
        }),
        ...(released && { released: true }),
      },
      ip: actor.ip,
    });
  });
}

export async function addNote(db: Database, id: string, body: string, actor: Actor): Promise<void> {
  const text = body.trim();
  if (text === '' || text.length > NOTE_MAX) throw new InvalidInputError(['note']);
  await db.transaction(async (tx) => {
    await lock(tx, id);
    await tx.insert(schema.inquiryNotes).values({ inquiryId: id, authorId: actor.id, body: text });
  });
}

/** Deletes an inquiry for good with its notes; the audit entry says which one, not whose. */
export async function deleteInquiry(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx, id);
    // Its pushes keep its ID only; the answers of receivers go too (docs/adr/0048).
    await forgetInquiry(tx, id);
    await tx.delete(i).where(eq(i.id, id));
    await audit(tx, {
      action: 'inquiries.delete',
      actorId: actor.id,
      targetType: 'inquiry',
      targetId: id,
      ip: actor.ip,
    });
  });
}

/**
 * Daily: what the honeypot stopped more than 30 days ago and nobody ever took out of the spam.
 * One that is taken out at this very moment is locked: the delete waits and looks again.
 */
export async function cleanupHoneypot(db: Executor, now = new Date()): Promise<number> {
  const result = await db
    .delete(i)
    .where(
      and(
        eq(i.status, 'spam'),
        isNull(i.releasedAt),
        lt(i.honeypotAt, new Date(now.getTime() - HONEYPOT_DAYS * DAY)),
      ),
    );
  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Statistics

export const STATS_DAYS = [7, 30, 90, 365] as const;
const TOP = 10;

export interface Tally {
  key: string;
  n: number;
}

export interface InquiryStats {
  /** Without spam, like every list below except `byStatus`. */
  total: number;
  byStatus: Record<InquiryStatus, number>;
  byBusinessType: Tally[];
  byLocale: Tally[];
  byCountry: Tally[];
  /** UTM source, else the host the visitor came from; empty for a direct visit. */
  bySource: Tally[];
  byPage: Tally[];
  byItem: Tally[];
}

/** Counts of the inquiries of the last `days` days, or of all. */
export async function inquiryStats(
  db: Executor,
  days: number | null,
  now = new Date(),
): Promise<InquiryStats> {
  const since = days === null ? undefined : gte(i.createdAt, new Date(now.getTime() - days * DAY));
  const statuses = await db
    .select({ key: i.status, n: count() })
    .from(i)
    .where(since)
    .groupBy(i.status);
  const byStatus = Object.fromEntries(
    INQUIRY_STATUSES.map((status) => [status, statuses.find((row) => row.key === status)?.n ?? 0]),
  ) as InquiryStats['byStatus'];
  const tally = async (key: SQL<string>, limit?: number): Promise<Tally[]> => {
    const query = db
      .select({ key: sql<string>`${key}`.as('key'), n: sql<number>`count(*)::int`.as('n') })
      .from(i)
      .where(and(since, ne(i.status, 'spam')))
      .groupBy(sql`1`)
      .orderBy(sql`2 desc`, sql`1`);
    return limit ? query.limit(limit) : query;
  };
  return {
    total: byStatus.new + byStatus.in_progress + byStatus.done,
    byStatus,
    byBusinessType: await tally(sql<string>`${i.businessType}`),
    byLocale: await tally(sql<string>`${i.locale}`),
    byCountry: await tally(sql<string>`${i.country}`, TOP),
    bySource: await tally(
      sql<string>`lower(coalesce(nullif(${i.utmSource}, ''), ${i.referrerDomain}))`,
      TOP,
    ),
    // Without the query string, so a page counts once however visitors got there.
    byPage: await tally(sql<string>`split_part(split_part(${i.sourceUrl}, '#', 1), '?', 1)`, TOP),
    byItem: await tally(
      sql<string>`coalesce(nullif(${i.catalogItem} ->> 'model', ''), ${i.catalogItem} ->> 'name', '')`,
      TOP,
    ),
  };
}
