// Pushes of inquiries (docs/spec/README.md chapter 11, "推送"; docs/adr/0048): written with the
// mails of an inquiry in `announceInquiry`, handed to the `inquiry-webhook` queue by the worker,
// and sent one attempt per job. Every attempt writes the message anew from the inquiry and signs it
// with the time it is sent; rows keep IDs and the outcome only.
import { schema, type Database, type Executor, type WebhookAttempt } from '@bluepax/db';
import { WEBHOOK_RETRY_LIMIT, WEBHOOK_TIMEOUT_SECONDS, type Jobs } from '@bluepax/jobs';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { m } from '#lib/paraglide/messages.js';
import { audit } from '../../../audit.ts';
import { defaultAdminLocale, enabledOptionalModules, instanceSettings } from '../../../instance.ts';
import { log } from '../../../log.ts';
import { cleanupOutbox, relayOutbox, type OutboxCleanup } from '../../../outbox.ts';
import { decrypt } from '../../../security/crypto.ts';
import { postWebhook, type PostResult } from '../../../webhooks/deliver.ts';
import { resolveTarget, systemResolver, type Resolver } from '../../../webhooks/target.ts';
import type { Actor } from '../definitions.ts';
import { inquiryFacts } from '../mail.ts';
import { fieldValues } from '../values.ts';
import { textIn } from '../form.ts';
import {
  buildRequest,
  checkWebhookUrl,
  INQUIRY_EVENT,
  interpret,
  isFinal,
  redact,
  urlSecrets,
  type BuiltRequest,
  type Outcome,
  type PushContent,
  type PushError,
} from './platforms.ts';

const d = schema.inquiryWebhookDeliveries;
const w = schema.inquiryWebhooks;

/** Days a finished push is kept, as webhook deliveries (chapter 25). */
export const PUSH_RETENTION_DAYS = 30;
/** How often the worker looks for new pushes. */
export const PUSH_RELAY_INTERVAL_MS = 2_000;
/** Bytes of an answer read to find the platform's code. */
export const ANSWER_BYTES = 4096;
/** Characters of an answer kept for the admin. */
export const KEPT_ANSWER_CHARACTERS = 300;

// --- Writing -----------------------------------------------------------------------------------

/**
 * Writes a push of the inquiry to every enabled address, in the transaction that stores it or
 * takes it out of the spam (only through `announceInquiry`). Nothing without enabled addresses.
 */
export async function queueInquiryWebhooks(tx: Executor, inquiryId: string): Promise<number> {
  // Locked against deletion until the inquiry is stored: an address deleted meanwhile is skipped
  // once that commits, instead of failing the foreign key and with it the whole inquiry. A
  // disabling waits as well, then stops the pushes written here.
  const targets = await tx
    .select({ id: w.id, name: w.name, template: w.template })
    .from(w)
    .where(eq(w.enabled, true))
    .orderBy(w.id)
    .for('key share');
  if (targets.length === 0) return 0;
  const rows = await tx
    .insert(d)
    .values(
      targets.map((target) => ({
        webhookId: target.id,
        webhookName: target.name,
        template: target.template,
        inquiryId,
      })),
    )
    // Pushed once per address: should the same inquiry come through here twice, nothing doubles.
    .onConflictDoNothing()
    .returning({ id: d.id });
  return rows.length;
}

/** Hands pending pushes to the queue; returns how many. */
export const relayInquiryWebhooks = (db: Database, jobs: Pick<Jobs, 'send'>): Promise<number> =>
  relayOutbox(db, d, (id) => jobs.send('inquiry-webhook', { deliveryId: id }, { id }));

/** Daily: finished pushes after 30 days; pushes still pending a day after the hand-over. */
export const cleanupInquiryWebhooks = (db: Executor, now = new Date()): Promise<OutboxCleanup> =>
  cleanupOutbox(db, d, { retentionDays: PUSH_RETENTION_DAYS, abandonAfterHours: 24 }, now);

/**
 * In the transaction that deletes an inquiry: its pushes keep nothing a receiver may have echoed
 * of it, and those still waiting fail (the foreign key then forgets the inquiry's ID).
 */
export async function forgetInquiry(tx: Executor, inquiryId: string): Promise<void> {
  await lockDeliveries(tx, eq(d.inquiryId, inquiryId));
  await tx
    .update(d)
    .set({
      attempts: sql`(select coalesce(jsonb_agg(jsonb_set(a, '{body}', 'null'::jsonb)), '[]'::jsonb) from jsonb_array_elements(${d.attempts}) a)`,
      errorDetail: null,
    })
    .where(eq(d.inquiryId, inquiryId));
  await failWaiting(tx, eq(d.inquiryId, inquiryId), 'inquiry_gone');
}

/**
 * Locks the pushes `where` picks in the order of their IDs: a deletion of an address and one of an
 * inquiry share rows (resends too), and taking them in one order keeps them from deadlocking.
 */
export async function lockDeliveries(tx: Executor, where: SQL | undefined): Promise<void> {
  await tx.select({ id: d.id }).from(d).where(where).orderBy(d.id).for('update');
}

/** Fails the pending pushes `where` picks: the worker sends none of them any more. */
export async function failWaiting(
  tx: Executor,
  where: SQL | undefined,
  error: PushError,
): Promise<number> {
  await lockDeliveries(tx, and(eq(d.status, 'pending'), where));
  const rows = await tx
    .update(d)
    .set({ status: 'failed', error, failedAt: sql`now()` })
    .where(and(eq(d.status, 'pending'), where))
    .returning({ id: d.id });
  return rows.length;
}

// --- The message -------------------------------------------------------------------------------

interface ContentContext {
  db: Executor;
  locale: 'zh' | 'en';
  origin: string | undefined;
}

const separatorOf = (locale: 'zh' | 'en') => (locale === 'zh' ? '：' : ': ');

/** The push of an inquiry; null once it is deleted. */
export async function inquiryContent(
  inquiryId: string,
  context: ContentContext,
): Promise<PushContent | null> {
  const facts = await inquiryFacts(inquiryId, context);
  if (!facts) return null;
  const [inquiry] = await context.db
    .select()
    .from(schema.inquiries)
    .where(eq(schema.inquiries.id, inquiryId));
  if (!inquiry) return null;
  const say = { locale: context.locale };
  const { inquiries: config, languages } = await instanceSettings(context.db);
  const primary = languages.primary;
  const type = config.businessTypes.find((entry) => entry.key === inquiry.businessType);
  const title = m.inquiries_mail_new_subject({ from: facts.from }, say);
  return {
    text: {
      title,
      rows: facts.rows,
      notes: facts.unverified ? [m.inquiries_mail_unverified({}, say)] : [],
      link: facts.adminUrl ? { label: m.inquiries_mail_open({}, say), url: facts.adminUrl } : null,
    },
    separator: separatorOf(context.locale),
    truncated: m.inquiries_push_truncated({}, say),
    // The webhook payload of chapter 18, so `verifyWebhook()` takes it, and the inquiry: what the
    // visitor sent, named, without their address or browser.
    payload: {
      event: INQUIRY_EVENT,
      occurredAt: inquiry.createdAt.toISOString(),
      contentType: 'inquiry',
      contentId: inquiry.id,
      locale: inquiry.locale,
      paths: [],
      allPaths: false,
      pathChange: null,
      inquiry: {
        id: inquiry.id,
        receivedAt: inquiry.createdAt.toISOString(),
        locale: inquiry.locale,
        name: inquiry.name,
        company: inquiry.company,
        email: inquiry.email,
        phone: inquiry.phone,
        country: inquiry.country,
        city: inquiry.city,
        businessType: inquiry.businessType
          ? {
              key: inquiry.businessType,
              name: type ? textIn(type.name, primary, primary, type.key) : inquiry.businessType,
            }
          : null,
        message: inquiry.message,
        fields: fieldValues(config, inquiry.fields, primary).map((field) => ({
          key: field.key,
          label: field.label,
          value: inquiry.fields[field.key] ?? null,
          text: field.text,
        })),
        catalogItem: inquiry.catalogItem,
        office: inquiry.office,
        legalEntity: inquiry.legalEntity,
        sourceUrl: inquiry.sourceUrl,
        attribution: {
          utmSource: inquiry.utmSource,
          utmMedium: inquiry.utmMedium,
          utmCampaign: inquiry.utmCampaign,
          utmTerm: inquiry.utmTerm,
          utmContent: inquiry.utmContent,
          clickIds: inquiry.clickIds,
          landingUrl: inquiry.landingUrl,
          referrerDomain: inquiry.referrerDomain,
        },
        humanCheck: inquiry.turnstile,
        adminUrl: facts.adminUrl,
        text: { title, rows: facts.rows },
      },
    },
  };
}

/** The test message of the admin's button. */
export function testContent(context: Omit<ContentContext, 'db'>, now: Date): PushContent {
  const say = { locale: context.locale };
  const title = m.inquiries_push_test_title({}, say);
  const url = context.origin ? new URL('/inquiries/webhooks', context.origin).href : null;
  return {
    text: {
      title,
      rows: [
        { label: m.inquiries_push_test_label({}, say), value: m.inquiries_push_test_body({}, say) },
      ],
      notes: [],
      link: url ? { label: m.inquiries_mail_open({}, say), url } : null,
    },
    separator: separatorOf(context.locale),
    truncated: m.inquiries_push_truncated({}, say),
    payload: {
      event: 'webhook.test',
      occurredAt: now.toISOString(),
      contentType: null,
      contentId: null,
      locale: null,
      paths: [],
      allPaths: false,
      pathChange: null,
      inquiry: null,
    },
  };
}

// --- Sending -----------------------------------------------------------------------------------

export interface PushServices {
  db: Database;
  /** ENCRYPTION_KEY: URLs and secrets are stored with it. */
  key: Buffer;
  /** `BluePax-CMS-Webhook/<version>`. */
  userAgent: string;
  /** ORIGIN, with which links to the admin start. */
  origin: string | undefined;
  resolve?: Resolver;
  timeoutMs?: number;
  now?: () => Date;
  /**
   * Tests only: sends the request instead of the network, which a bot's official host never
   * reaches from a test.
   */
  send?: (request: BuiltRequest) => Promise<PostResult>;
}

type Row = typeof d.$inferSelect;

interface AttemptResult {
  status: number | null;
  outcome: Outcome;
  body: string | null;
}

const failure = (error: PushError, detail: string | null = null): AttemptResult => ({
  status: null,
  outcome: { delivered: false, error, detail },
  body: null,
});

/** Writes, signs and sends one attempt of a push; records nothing. */
async function attempt(services: PushServices, row: Row): Promise<AttemptResult> {
  const { db } = services;
  const now = services.now ?? (() => new Date());
  if (!row.webhookId) return failure('webhook_deleted');
  const [target] = await db.select().from(w).where(eq(w.id, row.webhookId));
  if (!target) return failure('webhook_deleted');
  if (row.kind === 'inquiry') {
    if (!target.enabled) return failure('webhook_disabled');
    if (!(await enabledOptionalModules(db)).includes('inquiries')) return failure('module_off');
  }
  const locale = await defaultAdminLocale(db);
  const context = { db, locale, origin: services.origin };
  let content: PushContent | null;
  if (row.kind === 'test') content = testContent(context, now());
  else content = row.inquiryId ? await inquiryContent(row.inquiryId, context) : null;
  if (!content) return failure('inquiry_gone');

  const rawUrl = decrypt(target.url, services.key);
  const secret = target.secret ? decrypt(target.secret, services.key) : null;
  const secrets = [
    ...(secret ? [secret] : []),
    ...(() => {
      try {
        return urlSecrets(target.template, new URL(rawUrl));
      } catch {
        return [rawUrl];
      }
    })(),
  ];
  const checked = checkWebhookUrl(target.template, rawUrl);
  if (!checked.ok) return failure('invalid_url');

  const timeoutMs = services.timeoutMs ?? WEBHOOK_TIMEOUT_SECONDS * 1000;
  const started = Date.now();
  const request = buildRequest(
    target.template,
    {
      url: checked.url,
      secret,
      deliveryId: row.id,
      now: now(),
      userAgent: services.userAgent,
      locale,
    },
    content,
  );
  let result: PostResult;
  if (services.send) {
    result = await services.send(request);
  } else {
    let timer: NodeJS.Timeout | undefined;
    const resolved = await Promise.race([
      resolveTarget(
        request.url.href,
        target.template === 'generic' && target.allowPrivate,
        services.resolve ?? systemResolver,
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (resolved === 'timeout') return failure('timeout');
    if (!resolved.ok) return failure(resolved.error);
    result = await postWebhook(
      resolved.url,
      resolved.addresses,
      request,
      Math.max(1, timeoutMs - (Date.now() - started)),
      ANSWER_BYTES,
    );
  }
  const keep = (text: string | null) =>
    text === null ? null : redact(text, secrets).slice(0, KEPT_ANSWER_CHARACTERS);
  if (result.status === null) {
    const error: PushError =
      result.error === 'timeout' || result.error === 'tls_failed'
        ? result.error
        : 'connection_failed';
    return { status: null, outcome: { delivered: false, error, detail: null }, body: null };
  }
  const outcome = interpret(target.template, result.status, result.body);
  return {
    status: result.status,
    outcome: outcome.delivered ? outcome : { ...outcome, detail: keep(outcome.detail) },
    body: keep(result.body),
  };
}

/** Thrown to have the queue retry a push; names the error code only. */
export class PushAttemptFailed extends Error {
  override name = 'PushAttemptFailed';
}

/** Runs an attempt and records it; `last`: a failure is final whatever it is. */
async function attemptAndRecord(
  services: PushServices,
  row: Row,
  last: boolean,
): Promise<{ outcome: Outcome; final: boolean }> {
  const now = services.now ?? (() => new Date());
  const startedAt = now();
  const started = Date.now();
  let result: AttemptResult;
  try {
    result = await attempt(services, row);
  } catch (error) {
    // Nothing was sent: e.g. the URL cannot be decrypted with this ENCRYPTION_KEY. The error's
    // name only: nothing of the URL or the secret goes to the log.
    log('error', 'could not push an inquiry', {
      delivery: row.id,
      error: error instanceof Error ? error.name : 'unknown',
    });
    result = failure('platform_error', 'internal error');
  }
  const { outcome } = result;
  const error = outcome.delivered ? null : outcome.error;
  const final = outcome.delivered || isFinal(error!) || last;
  const record: WebhookAttempt = {
    n: row.attemptCount + 1,
    at: startedAt.toISOString(),
    ms: Date.now() - started,
    status: result.status,
    error,
    body: result.body,
  };
  const at = now();
  await services.db
    .update(d)
    .set({
      attempts: sql`${d.attempts} || ${JSON.stringify([record])}::jsonb`,
      attemptCount: sql`${d.attemptCount} + 1`,
      responseStatus: result.status,
      error,
      errorDetail: outcome.delivered ? null : outcome.detail,
      lastAttemptAt: startedAt,
      ...(final && outcome.delivered && { status: 'delivered' as const, deliveredAt: at }),
      ...(final && !outcome.delivered && { status: 'failed' as const, failedAt: at }),
    })
    .where(and(eq(d.id, row.id), eq(d.status, 'pending')));
  return { outcome, final };
}

/** One attempt of a queued push: the handler of the `inquiry-webhook` queue. */
export async function runInquiryWebhook(
  services: PushServices,
  job: { data: { deliveryId: string }; retryCount: number },
): Promise<void> {
  const [row] = await services.db.select().from(d).where(eq(d.id, job.data.deliveryId));
  // Deleted by the cleanup, failed by a deletion or a switch, or finished by an earlier run.
  if (!row || row.status !== 'pending') return;
  const { outcome, final } = await attemptAndRecord(
    services,
    row,
    job.retryCount >= WEBHOOK_RETRY_LIMIT,
  );
  if (!final && !outcome.delivered) {
    throw new PushAttemptFailed(
      `inquiry push attempt ${row.attemptCount + 1} failed: ${outcome.error}`,
    );
  }
}

/**
 * The test message of an address: sent at once, never retried, recorded as a test. Returns the
 * outcome for the page.
 */
export async function sendTestMessage(
  services: PushServices,
  webhookId: string,
  actor: Actor,
): Promise<Outcome> {
  const gone: Outcome = { delivered: false, error: 'webhook_deleted', detail: null };
  if (!z.uuid().safeParse(webhookId).success) return gone;
  // Locked against deletion while the record is written: an address deleted meanwhile gets no
  // test, rather than failing the foreign key. The attempt itself runs outside.
  const written = await services.db.transaction(async (tx) => {
    const [target] = await tx.select().from(w).where(eq(w.id, webhookId)).for('key share');
    if (!target) return null;
    const [row] = await tx
      .insert(d)
      .values({
        kind: 'test',
        webhookId: target.id,
        webhookName: target.name,
        template: target.template,
        createdBy: actor.id,
        // Never handed to the queue: this request sends it.
        queuedAt: sql`now()`,
      })
      .returning();
    return { target, row: row! };
  });
  if (!written) return gone;
  const { target, row } = written;
  const { outcome } = await attemptAndRecord(services, row, true);
  await audit(services.db, {
    action: 'inquiries.webhook_test',
    actorId: actor.id,
    targetType: 'inquiry_webhook',
    targetId: target.id,
    details: {
      name: target.name,
      delivered: outcome.delivered,
      ...(!outcome.delivered && { error: outcome.error }),
    },
    ip: actor.ip,
  });
  return outcome;
}
