// The webhook of the one frontend (docs/spec/README.md chapter 18; docs/adr/0022), on the "接入与
// API" page, admins only: its URL and the "allow private addresses" switch, its secret (stored
// encrypted, shown once), the deliveries of the last 30 days, manual resends and test events.
// The events themselves are written by the modules (../../webhooks/outbox.ts).
import { schema, type Database, type Executor, type WebhookAttempt } from '@bluepax/db';
import type { WebhookPayload } from '@bluepax/cms-client';
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { encrypt, randomToken } from '../../security/crypto.ts';
import { webhookPayload, webhooksEnabled, writeDelivery } from '../../webhooks/outbox.ts';
import { WEBHOOK_SECRET_PREFIX } from '../../webhooks/signing.ts';
import { webhookUrl } from '../../webhooks/target.ts';
import { InvalidInputError } from '../site/values.ts';
import { FRONTEND_KEY } from './frontend.ts';
import type { Actor } from './tokens.ts';

/** Deliveries listed on the page. */
export const DELIVERY_LIST_LIMIT = 50;

export interface WebhookState {
  url: string;
  allowPrivate: boolean;
  secretSet: boolean;
  secretChangedAt: Date | null;
  /** URL and secret both set: events are written and sent. */
  configured: boolean;
}

/** Why a resend or test event was refused. */
export type WebhookErrorCode = 'not_found' | 'not_configured' | 'in_progress';

export class WebhookError extends Error {
  override name = 'WebhookError';
  readonly code: WebhookErrorCode;
  constructor(code: WebhookErrorCode) {
    super(code);
    this.code = code;
  }
}

async function frontendRow(db: Executor) {
  const [row] = await db
    .select()
    .from(schema.frontends)
    .where(eq(schema.frontends.key, FRONTEND_KEY));
  return row;
}

export async function webhookState(db: Executor): Promise<WebhookState> {
  const row = await frontendRow(db);
  return {
    url: row?.webhookUrl ?? '',
    allowPrivate: row?.webhookAllowPrivate ?? false,
    secretSet: Boolean(row?.webhookSecret),
    secretChangedAt: row?.webhookSecretChangedAt ?? null,
    configured: Boolean(row?.webhookUrl && row.webhookSecret),
  };
}

/**
 * Saves the webhook URL (empty switches webhooks off) and the "allow private addresses" switch,
 * audited with both values before and after. Only the form is checked here: the host may only
 * resolve on the server, and its addresses are checked before every attempt.
 */
export async function saveWebhookSettings(
  db: Database,
  input: { url: string; allowPrivate: boolean },
  actor: Actor,
): Promise<WebhookState> {
  const trimmed = input.url.trim();
  if (trimmed && !webhookUrl(trimmed)) throw new InvalidInputError(['webhookUrl']);
  const url = trimmed || null;
  return db.transaction(async (tx) => {
    const before = await frontendRow(tx);
    const value = { webhookUrl: url, webhookAllowPrivate: input.allowPrivate };
    await tx
      .insert(schema.frontends)
      .values({ key: FRONTEND_KEY, ...value })
      .onConflictDoUpdate({
        target: schema.frontends.key,
        set: { ...value, updatedAt: sql`now()` },
      });
    const fromUrl = before?.webhookUrl ?? null;
    const fromPrivate = before?.webhookAllowPrivate ?? false;
    const details: Record<string, unknown> = {};
    if (fromUrl !== url) details.url = { from: fromUrl, to: url };
    if (fromPrivate !== input.allowPrivate) {
      details.allowPrivate = { from: fromPrivate, to: input.allowPrivate };
    }
    if (Object.keys(details).length > 0) {
      await audit(tx, {
        action: 'api.webhook_update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'webhook',
        details,
        ip: actor.ip,
      });
    }
    return webhookState(tx);
  });
}

/**
 * Creates or replaces the webhook secret and returns it; this is the only time it is shown.
 * Every attempt from now on, retries included, is signed with the new secret.
 */
export async function rotateWebhookSecret(
  db: Database,
  key: Buffer,
  actor: Actor,
  now = new Date(),
): Promise<string> {
  const secret = WEBHOOK_SECRET_PREFIX + randomToken(32);
  await db.transaction(async (tx) => {
    const value = { webhookSecret: encrypt(secret, key), webhookSecretChangedAt: now };
    const [row] = await tx
      .insert(schema.frontends)
      .values({ key: FRONTEND_KEY, ...value })
      .onConflictDoUpdate({
        target: schema.frontends.key,
        set: { ...value, updatedAt: sql`now()` },
      })
      .returning({ id: schema.frontends.id });
    await audit(tx, {
      action: 'api.webhook_secret_rotate',
      actorId: actor.id,
      targetType: 'frontend',
      targetId: row!.id,
      ip: actor.ip,
    });
  });
  return secret;
}

/** How a delivery shows in the list: `retrying` is pending after a failed attempt. */
export type DeliveryState = 'pending' | 'retrying' | 'delivered' | 'failed';

export interface DeliverySummary {
  id: string;
  event: string;
  state: DeliveryState;
  attemptCount: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: Date;
  lastAttemptAt: Date | null;
  resendOf: string | null;
}

export interface DeliveryDetail extends DeliverySummary {
  payload: WebhookPayload;
  attempts: WebhookAttempt[];
  deliveredAt: Date | null;
  failedAt: Date | null;
  createdByName: string | null;
}

const stateOf = (row: { status: string; attemptCount: number }): DeliveryState =>
  row.status === 'pending'
    ? row.attemptCount > 0
      ? 'retrying'
      : 'pending'
    : (row.status as DeliveryState);

const summaryColumns = {
  id: schema.webhookDeliveries.id,
  event: schema.webhookDeliveries.event,
  status: schema.webhookDeliveries.status,
  attemptCount: schema.webhookDeliveries.attemptCount,
  responseStatus: schema.webhookDeliveries.responseStatus,
  error: schema.webhookDeliveries.error,
  createdAt: schema.webhookDeliveries.createdAt,
  lastAttemptAt: schema.webhookDeliveries.lastAttemptAt,
  resendOf: schema.webhookDeliveries.resendOf,
};

function summary(row: {
  id: string;
  event: string;
  status: string;
  attemptCount: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: Date;
  lastAttemptAt: Date | null;
  resendOf: string | null;
}): DeliverySummary {
  const { status, ...rest } = row;
  return { ...rest, state: stateOf({ status, attemptCount: row.attemptCount }) };
}

/** The latest deliveries, newest first; only failed ones with `failedOnly`. */
export async function listDeliveries(
  db: Executor,
  options: { failedOnly?: boolean; limit?: number } = {},
): Promise<DeliverySummary[]> {
  const d = schema.webhookDeliveries;
  const rows = await db
    .select(summaryColumns)
    .from(d)
    .where(options.failedOnly ? eq(d.status, 'failed') : undefined)
    .orderBy(desc(d.createdAt), desc(d.id))
    .limit(Math.min(options.limit ?? DELIVERY_LIST_LIMIT, 200));
  return rows.map(summary);
}

export async function getDelivery(db: Executor, id: string): Promise<DeliveryDetail | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const d = schema.webhookDeliveries;
  const [row] = await db
    .select({
      ...summaryColumns,
      payload: d.payload,
      attempts: d.attempts,
      deliveredAt: d.deliveredAt,
      failedAt: d.failedAt,
      createdByName: schema.users.displayName,
    })
    .from(d)
    .leftJoin(schema.users, eq(schema.users.id, d.createdBy))
    .where(eq(d.id, id));
  if (!row) return null;
  const { payload, attempts, deliveredAt, failedAt, createdByName, ...rest } = row;
  return {
    ...summary(rest),
    payload: payload as unknown as WebhookPayload,
    attempts,
    deliveredAt,
    failedAt,
    createdByName,
  };
}

/**
 * Sends a finished delivery again as a new delivery (a new delivery ID: receivers drop an ID
 * they have handled) with the same payload, `occurredAt` included. Returns the new ID.
 */
export async function resendDelivery(db: Database, id: string, actor: Actor): Promise<string> {
  if (!z.uuid().safeParse(id).success) throw new WebhookError('not_found');
  return db.transaction(async (tx) => {
    const d = schema.webhookDeliveries;
    const [original] = await tx
      .select({ id: d.id, status: d.status, payload: d.payload })
      .from(d)
      .where(eq(d.id, id))
      .for('update');
    if (!original) throw new WebhookError('not_found');
    if (original.status === 'pending') throw new WebhookError('in_progress');
    if (!(await webhooksEnabled(tx))) throw new WebhookError('not_configured');
    const resent = await writeDelivery(tx, original.payload as unknown as WebhookPayload, {
      createdBy: actor.id,
      resendOf: original.id,
    });
    await audit(tx, {
      action: 'api.webhook_resend',
      actorId: actor.id,
      targetType: 'webhook_delivery',
      targetId: resent,
      details: { deliveryId: resent, resendOf: original.id },
      ip: actor.ip,
    });
    return resent;
  });
}

/** Writes a `webhook.test` delivery, sent like any other; returns its ID. */
export async function sendTestEvent(db: Database, actor: Actor): Promise<string> {
  return db.transaction(async (tx) => {
    if (!(await webhooksEnabled(tx))) throw new WebhookError('not_configured');
    const id = await writeDelivery(
      tx,
      webhookPayload('webhook.test', {
        contentType: null,
        contentId: null,
        locale: null,
        paths: [],
        allPaths: false,
        pathChange: null,
      }),
      { createdBy: actor.id },
    );
    await audit(tx, {
      action: 'api.webhook_test',
      actorId: actor.id,
      targetType: 'webhook_delivery',
      targetId: id,
      ip: actor.ip,
    });
    return id;
  });
}

/** Whether a delivery can be resent from the list. */
export const resendable = (state: DeliveryState) => state === 'delivered' || state === 'failed';
