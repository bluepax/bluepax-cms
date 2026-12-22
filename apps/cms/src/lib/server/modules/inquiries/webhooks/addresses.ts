// The push addresses of "询盘 → 推送" (docs/spec/README.md chapter 11, "推送"; docs/adr/0048), admins
// only: at most 10, each with a template; URLs and secrets stored encrypted and never shown again,
// the record of pushes with resends. The audit log names addresses, never their URL or secret.
import { schema, type Database, type Executor, type InquiryWebhookTemplate } from '@bluepax/db';
import { and, count, desc, eq, gte, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../../audit.ts';
import { encrypt, randomToken } from '../../../security/crypto.ts';
import { WEBHOOK_SECRET_PREFIX } from '../../../webhooks/signing.ts';
import { checked, text } from '../../site/forms.ts';
import { InvalidInputError } from '../../site/values.ts';
import type { Actor } from '../definitions.ts';
import { failWaiting, lockDeliveries } from './deliveries.ts';
import { checkWebhookUrl, urlHint, type PushError } from './platforms.ts';

const w = schema.inquiryWebhooks;
const d = schema.inquiryWebhookDeliveries;

export const MAX_WEBHOOKS = 10;
export const NAME_MAX_LENGTH = 100;
export const SECRET_MAX_LENGTH = 200;
export const PUSH_PAGE_SIZE = 50;

/** Templates whose bots may sign: the admin types the secret the platform shows. */
export const typedSecret = (template: InquiryWebhookTemplate): boolean =>
  template === 'feishu' || template === 'dingtalk';

export interface WebhookView {
  id: string;
  name: string;
  template: InquiryWebhookTemplate;
  urlHint: string;
  enabled: boolean;
  allowPrivate: boolean;
  secretSet: boolean;
  secretChangedAt: Date | null;
  /** The newest push to it, tests left out. */
  last: { status: 'pending' | 'delivered' | 'failed'; error: string | null; at: Date } | null;
}

export async function listWebhooks(db: Executor): Promise<WebhookView[]> {
  const rows = await db.select().from(w).orderBy(w.createdAt, w.id);
  const lasts = await db
    .selectDistinctOn([d.webhookId], {
      webhookId: d.webhookId,
      status: d.status,
      error: d.error,
      at: d.createdAt,
    })
    .from(d)
    .where(and(isNotNull(d.webhookId), eq(d.kind, 'inquiry')))
    .orderBy(d.webhookId, desc(d.createdAt));
  return rows.map((row) => {
    const last = lasts.find((entry) => entry.webhookId === row.id);
    return {
      id: row.id,
      name: row.name,
      template: row.template,
      urlHint: row.urlHint,
      enabled: row.enabled,
      allowPrivate: row.allowPrivate,
      secretSet: row.secret !== null,
      secretChangedAt: row.secretChangedAt,
      last: last ? { status: last.status, error: last.error, at: last.at } : null,
    };
  });
}

export interface WebhookInput {
  name: string;
  template: string;
  url: string;
  /** Typed secret of a Feishu or DingTalk bot; empty keeps the current one. */
  secret: string;
  /** Remove the typed secret: the bot no longer signs. */
  clearSecret: boolean;
  enabled: boolean;
  allowPrivate: boolean;
}

/** The fields of the address form. */
export function webhookInput(form: FormData): WebhookInput {
  return {
    name: text(form, 'name'),
    template: text(form, 'template'),
    url: text(form, 'url'),
    secret: text(form, 'secret').trim(),
    clearSecret: checked(form, 'clearSecret'),
    enabled: checked(form, 'enabled'),
    allowPrivate: checked(form, 'allowPrivate'),
  };
}

function checkName(name: string): string {
  const value = name.trim();
  if (!value || value.length > NAME_MAX_LENGTH || /\p{Cc}/u.test(value)) {
    throw new InvalidInputError(['name']);
  }
  return value;
}

function checkSecret(secret: string): string {
  if (secret.length > SECRET_MAX_LENGTH || /\s|\p{Cc}/u.test(secret)) {
    throw new InvalidInputError(['secret']);
  }
  return secret;
}

function checkUrl(template: InquiryWebhookTemplate, value: string) {
  const checked = checkWebhookUrl(template, value);
  if (!checked.ok) {
    throw new InvalidInputError(
      ['url'],
      'invalid webhook url',
      checked.problem === 'invalid' ? 'url_invalid' : 'not_official',
    );
  }
  return checked.url;
}

const templateOf = (value: string): InquiryWebhookTemplate => {
  const parsed = z.enum(schema.INQUIRY_WEBHOOK_TEMPLATES).safeParse(value);
  if (!parsed.success) throw new InvalidInputError(['template']);
  return parsed.data;
};

const newSecret = () => WEBHOOK_SECRET_PREFIX + randomToken(32);

/**
 * Adds an address. The generic template gets a signing secret made here, returned this once;
 * a bot gets the secret its platform shows, if any.
 */
export async function createWebhook(
  db: Database,
  key: Buffer,
  input: WebhookInput,
  actor: Actor,
): Promise<{ id: string; secret: string | null }> {
  const template = templateOf(input.template);
  const name = checkName(input.name);
  const url = checkUrl(template, input.url);
  const typed = typedSecret(template) && input.secret ? checkSecret(input.secret) : null;
  const secret = template === 'generic' ? newSecret() : typed;
  return db.transaction(async (tx) => {
    // One at a time, so two admins cannot pass the limit together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('inquiry_webhooks'))`);
    const [{ n }] = (await tx.select({ n: count() }).from(w)) as [{ n: number }];
    if (n >= MAX_WEBHOOKS) throw new InvalidInputError(['limit'], 'too many', 'limit');
    const [row] = await tx
      .insert(w)
      .values({
        name,
        template,
        url: encrypt(url.href, key),
        urlHint: urlHint(template, url),
        secret: secret ? encrypt(secret, key) : null,
        secretChangedAt: secret ? sql`now()` : null,
        enabled: input.enabled,
        allowPrivate: template === 'generic' && input.allowPrivate,
      })
      .returning({ id: w.id });
    await audit(tx, {
      action: 'inquiries.webhook_create',
      actorId: actor.id,
      targetType: 'inquiry_webhook',
      targetId: row!.id,
      details: { name, template, enabled: input.enabled, signed: secret !== null },
      ip: actor.ip,
    });
    return { id: row!.id, secret: template === 'generic' ? secret : null };
  });
}

/** Locks rows against deletion (and key changes) until the transaction ends. */
async function keyShare(
  tx: Executor,
  table: typeof schema.inquiryWebhooks | typeof schema.inquiries,
  ids: string[],
): Promise<void> {
  await tx
    .select({ id: table.id })
    .from(table)
    .where(inArray(table.id, ids))
    .orderBy(table.id)
    .for('key share');
}

async function lockWebhook(tx: Executor, id: string) {
  if (!z.uuid().safeParse(id).success) throw new InvalidInputError(['not_found']);
  const [row] = await tx.select().from(w).where(eq(w.id, id)).for('update');
  if (!row) throw new InvalidInputError(['not_found']);
  return row;
}

/**
 * Saves an address. An empty URL or secret keeps the stored one. Switching it off fails its
 * pushes still waiting: none of them is sent any more.
 */
export async function updateWebhook(
  db: Database,
  key: Buffer,
  id: string,
  input: Omit<WebhookInput, 'template'>,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const before = await lockWebhook(tx, id);
    const name = checkName(input.name);
    const url = input.url.trim() ? checkUrl(before.template, input.url) : null;
    const typed = typedSecret(before.template) && input.secret ? checkSecret(input.secret) : null;
    const clear = typedSecret(before.template) && input.clearSecret && !typed;
    const allowPrivate = before.template === 'generic' && input.allowPrivate;
    await tx
      .update(w)
      .set({
        name,
        enabled: input.enabled,
        allowPrivate,
        ...(url && { url: encrypt(url.href, key), urlHint: urlHint(before.template, url) }),
        ...(typed && { secret: encrypt(typed, key), secretChangedAt: sql`now()` }),
        ...(clear && { secret: null, secretChangedAt: sql`now()` }),
        updatedAt: sql`now()`,
      })
      .where(eq(w.id, id));
    let stopped = 0;
    if (before.enabled && !input.enabled) {
      stopped = await failWaiting(tx, eq(d.webhookId, id), 'webhook_disabled');
    }
    const details: Record<string, unknown> = {};
    if (name !== before.name) details.name = { from: before.name, to: name };
    if (input.enabled !== before.enabled)
      details.enabled = { from: before.enabled, to: input.enabled };
    if (allowPrivate !== before.allowPrivate) {
      details.allowPrivate = { from: before.allowPrivate, to: allowPrivate };
    }
    // That they changed, never what they are.
    if (url) details.urlChanged = true;
    if (typed) details.secretChanged = true;
    if (clear && before.secret) details.secretRemoved = true;
    if (stopped) details.stopped = stopped;
    if (Object.keys(details).length === 0) return;
    await audit(tx, {
      action: 'inquiries.webhook_update',
      actorId: actor.id,
      targetType: 'inquiry_webhook',
      targetId: id,
      details: { name, ...details },
      ip: actor.ip,
    });
  });
}

/** Deletes an address; its pushes still waiting fail, the record keeps its name. */
export async function deleteWebhook(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const before = await lockWebhook(tx, id);
    // All its pushes, which the foreign key then updates as well.
    await lockDeliveries(tx, eq(d.webhookId, id));
    const stopped = await failWaiting(tx, eq(d.webhookId, id), 'webhook_deleted');
    await tx.delete(w).where(eq(w.id, id));
    await audit(tx, {
      action: 'inquiries.webhook_delete',
      actorId: actor.id,
      targetType: 'inquiry_webhook',
      targetId: id,
      details: { name: before.name, template: before.template, ...(stopped && { stopped }) },
      ip: actor.ip,
    });
  });
}

/** A new signing secret for a generic address, returned this once; the old one stops at once. */
export async function rotateWebhookSecret(
  db: Database,
  key: Buffer,
  id: string,
  actor: Actor,
): Promise<string> {
  return db.transaction(async (tx) => {
    const before = await lockWebhook(tx, id);
    if (before.template !== 'generic') throw new InvalidInputError(['template']);
    const secret = newSecret();
    await tx
      .update(w)
      .set({ secret: encrypt(secret, key), secretChangedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(w.id, id));
    await audit(tx, {
      action: 'inquiries.webhook_secret_rotate',
      actorId: actor.id,
      targetType: 'inquiry_webhook',
      targetId: id,
      details: { name: before.name },
      ip: actor.ip,
    });
    return secret;
  });
}

// --- The record --------------------------------------------------------------------------------

export type PushState = 'pending' | 'retrying' | 'delivered' | 'failed';

export interface PushView {
  id: string;
  kind: 'inquiry' | 'test';
  webhookName: string;
  template: InquiryWebhookTemplate;
  /** Null once the inquiry is deleted. */
  inquiryId: string | null;
  state: PushState;
  attemptCount: number;
  responseStatus: number | null;
  error: PushError | null;
  errorDetail: string | null;
  createdAt: Date;
  resendOf: string | null;
  resendable: boolean;
}

/**
 * A later push of the same inquiry to the same address that is waiting or arrived. Drizzle writes
 * a column without its table, which inside a subquery would name the subquery's own row: the
 * outer row is named in full.
 */
const resentSql = sql`exists (select 1 from inquiry_webhook_deliveries as later
  where later.inquiry_id = inquiry_webhook_deliveries.inquiry_id
    and later.webhook_id = inquiry_webhook_deliveries.webhook_id
    and later.created_at > inquiry_webhook_deliveries.created_at
    and later.kind = 'inquiry' and later.status in ('pending', 'delivered'))`;

/** A row that may be sent again: an inquiry push, finished, its inquiry and address still there. */
const resendableSql = sql<boolean>`(inquiry_webhook_deliveries.kind = 'inquiry'
  and inquiry_webhook_deliveries.status <> 'pending'
  and inquiry_webhook_deliveries.inquiry_id is not null
  and exists (select 1 from inquiry_webhooks as target
    where target.id = inquiry_webhook_deliveries.webhook_id and target.enabled)
  and not ${resentSql})`;

export async function listPushes(
  db: Executor,
  options: { failedOnly?: boolean; page?: number } = {},
): Promise<{ rows: PushView[]; total: number; page: number; pages: number }> {
  const where = options.failedOnly ? eq(d.status, 'failed') : undefined;
  const [{ total }] = (await db.select({ total: count() }).from(d).where(where)) as [
    { total: number },
  ];
  const pages = Math.max(1, Math.ceil(total / PUSH_PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.trunc(options.page ?? 1) || 1), pages);
  const rows = await db
    .select({
      id: d.id,
      kind: d.kind,
      webhookName: d.webhookName,
      template: d.template,
      inquiryId: d.inquiryId,
      status: d.status,
      attemptCount: d.attemptCount,
      responseStatus: d.responseStatus,
      error: d.error,
      errorDetail: d.errorDetail,
      createdAt: d.createdAt,
      resendOf: d.resendOf,
      resendable: resendableSql,
    })
    .from(d)
    .where(where)
    .orderBy(desc(d.createdAt), desc(d.id))
    .limit(PUSH_PAGE_SIZE)
    .offset((page - 1) * PUSH_PAGE_SIZE);
  return {
    rows: rows.map(({ status, ...row }) => ({
      ...row,
      error: row.error as PushError | null,
      state: status === 'pending' && row.attemptCount > 0 ? 'retrying' : status,
    })),
    total,
    page,
    pages,
  };
}

/** Why a resend was refused. */
export type ResendRefusal = 'not_found' | 'not_resendable';

/** Sends a push again as a new row (a new delivery ID); the content is the inquiry as it is now. */
export async function resendPush(db: Database, id: string, actor: Actor): Promise<string> {
  if (!z.uuid().safeParse(id).success) throw new InvalidInputError(['not_found']);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('inquiry_webhook_resend'))`);
    // Its address and inquiry are locked against deletion first; one deleted meanwhile makes the
    // row below not resendable instead of failing the foreign key.
    const [refs] = await tx
      .select({ webhookId: d.webhookId, inquiryId: d.inquiryId })
      .from(d)
      .where(eq(d.id, id));
    if (refs?.webhookId) await keyShare(tx, w, [refs.webhookId]);
    if (refs?.inquiryId) await keyShare(tx, schema.inquiries, [refs.inquiryId]);
    const [row] = await tx
      .select({
        id: d.id,
        webhookId: d.webhookId,
        webhookName: d.webhookName,
        template: d.template,
        inquiryId: d.inquiryId,
        resendable: resendableSql,
      })
      .from(d)
      .where(eq(d.id, id));
    if (!row) throw new InvalidInputError(['not_found']);
    if (!row.resendable)
      throw new InvalidInputError(['resend'], 'not resendable', 'not_resendable');
    const [target] = await tx.select({ name: w.name }).from(w).where(eq(w.id, row.webhookId!));
    const [created] = await tx
      .insert(d)
      .values({
        webhookId: row.webhookId,
        webhookName: target?.name ?? row.webhookName,
        template: row.template,
        inquiryId: row.inquiryId,
        resendOf: row.id,
        createdBy: actor.id,
      })
      .returning({ id: d.id });
    await audit(tx, {
      action: 'inquiries.webhook_resend',
      actorId: actor.id,
      targetType: 'inquiry_webhook_delivery',
      targetId: created!.id,
      details: { resendOf: row.id, webhook: target?.name ?? row.webhookName },
      ip: actor.ip,
    });
    return created!.id;
  });
}

/**
 * Sends again every failed push of the last 30 days that may be sent again: one row per inquiry
 * and address, however often it failed. Returns how many.
 */
export async function resendAllFailed(db: Database, actor: Actor): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('inquiry_webhook_resend'))`);
    // As for one resend: what is deleted meanwhile is left out, the rest goes.
    await tx.execute(sql`select id from ${w} where enabled order by id for key share`);
    await tx.execute(sql`select id from ${schema.inquiries} where id in (
      select inquiry_id from ${d} where kind = 'inquiry' and status = 'failed'
        and created_at > now() - interval '30 days')
      order by id for key share`);
    const result = await tx.execute<{ id: string }>(sql`
      insert into ${d} (webhook_id, webhook_name, template, inquiry_id, resend_of, created_by)
      select distinct on (f.inquiry_id, f.webhook_id)
        f.webhook_id, t.name, f.template, f.inquiry_id, f.id, ${actor.id}::uuid
      from ${d} as f join ${w} as t on t.id = f.webhook_id and t.enabled
      where f.kind = 'inquiry' and f.status = 'failed' and f.inquiry_id is not null
        and f.created_at > now() - interval '30 days'
        and not exists (select 1 from ${d} as later where later.inquiry_id = f.inquiry_id
          and later.webhook_id = f.webhook_id and later.created_at > f.created_at
          and later.kind = 'inquiry' and later.status in ('pending', 'delivered'))
      order by f.inquiry_id, f.webhook_id, f.created_at desc
      returning id`);
    const queued = result.rows.length;
    await audit(tx, {
      action: 'inquiries.webhook_resend_all',
      actorId: actor.id,
      targetType: 'inquiry_webhook_delivery',
      details: { queued },
      ip: actor.ip,
    });
    return queued;
  });
}

/**
 * Pushes that failed since `since` (by default in the last 24 hours) and can be sent again, not
 * sent again since: the notice of the inquiry list and of the dashboard, and the warning of the
 * system status. What an admin stopped (an address disabled or deleted, an inquiry deleted) is no
 * failure to be told about.
 */
export async function failedInquiryDeliveries(
  db: Executor,
  since = new Date(Date.now() - 24 * 60 * 60 * 1000),
): Promise<number> {
  const [{ n }] = (await db
    .select({ n: count() })
    .from(d)
    .where(and(eq(d.status, 'failed'), gte(d.createdAt, since), resendableSql))) as [{ n: number }];
  return n;
}

/** Status counts of the last 24 hours (tests left out) and enabled addresses: system status. */
export async function pushCounts(db: Executor, since: Date) {
  const [rows, enabled] = await Promise.all([
    db
      .select({ status: d.status, n: sql<number>`count(*)::int` })
      .from(d)
      .where(and(gte(d.createdAt, since), ne(d.kind, 'test')))
      .groupBy(d.status),
    db.select({ n: count() }).from(w).where(eq(w.enabled, true)),
  ]);
  const addresses = enabled[0]?.n ?? 0;
  const last24h = { delivered: 0, failed: 0, pending: 0 };
  for (const row of rows) last24h[row.status] = row.n;
  return { addresses, last24h };
}
