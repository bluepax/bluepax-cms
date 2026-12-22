// Chapter 11, "推送" (docs/adr/0048): which inquiries are pushed where and how often, what the
// addresses keep secret, what a push carries and what is left of it once the inquiry is deleted,
// resends, a slow address next to others, and the module switched off. The bots' official hosts
// are never reached: their requests go to a stand-in, the generic template to a local server.
// Integration test: needs a PostgreSQL server (TEST_DATABASE_URL).
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createInquiryClient, verifyWebhook, type InquiryRequest } from '@bluepax/cms-client';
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
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAudit } from '../../../audit.ts';
import { handleInquiryRequest, InquiryLimiters } from '../../../inquiry/http.ts';
import { exportInstanceConfig, initializeInstance, instanceSettings } from '../../../instance.ts';
import { switchModule } from '../../../module-switches.ts';
import { inquiryMails } from '../../../mail/log.ts';
import { migrationSetNames, registry } from '../../../modules.ts';
import { postWebhook, type PostResult } from '../../../webhooks/deliver.ts';
import { resolveTarget } from '../../../webhooks/target.ts';
import { rotateFormKey } from '../../api/frontend.ts';
import {
  saveWebhookSettings,
  rotateWebhookSecret as rotateFrontendSecret,
} from '../../api/webhooks.ts';
import { saveSmtp } from '../../site/settings.ts';
import { InvalidInputError } from '../../site/values.ts';
import { saveBusinessTypes } from '../definitions.ts';
import { inquiryForm } from '../form.ts';
import { deleteInquiry, updateInquiry } from '../inquiries.ts';
import { saveDefaultRule } from '../routing.ts';
import {
  createWebhook,
  deleteWebhook,
  failedInquiryDeliveries,
  listPushes,
  listWebhooks,
  MAX_WEBHOOKS,
  resendAllFailed,
  resendPush,
  rotateWebhookSecret,
  updateWebhook,
  type WebhookInput,
} from './addresses.ts';
import {
  cleanupInquiryWebhooks,
  PushAttemptFailed,
  queueInquiryWebhooks,
  relayInquiryWebhooks,
  runInquiryWebhook,
  sendTestMessage,
  type PushServices,
} from './deliveries.ts';
import type { BuiltRequest } from './platforms.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
// A made-up address, put together at run time so secret scanners do not take it for a real one.
const SLACK = ['https://hooks.slack.com/services', 'T00000000', 'B00000000', 'X'.repeat(24)].join(
  '/',
);
const WECOM =
  'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-7aaa-4bc4-97a0-0ec2sifa5aaa';
const DINGTALK = 'https://oapi.dingtalk.com/robot/send?access_token=abcdef0123456789abcdef';
const VISITOR = { ip: '203.0.113.50', userAgent: 'Example Browser/1.0' };

describe.skipIf(!baseUrl)('inquiry pushes', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string };
  let formKey: string;
  let server: Server;
  let receiverUrl: string;
  const key = randomBytes(32);
  const d = schema.inquiryWebhookDeliveries;

  type Received = { path: string; headers: IncomingHttpHeaders; body: string };
  const received: Received[] = [];
  let answer: (request: Received) => { status: number; body?: string; delayMs?: number };
  /** What reached the stand-in of the bots' hosts. */
  const sent: BuiltRequest[] = [];
  let reply: (request: BuiltRequest) => PostResult;

  const services = (change: Partial<PushServices> = {}): PushServices => ({
    db,
    key,
    userAgent: 'BluePax-CMS-Webhook/test',
    origin: CMS,
    send: async (request) => {
      if (request.url.hostname === '127.0.0.1') {
        // The generic template: to the local server, as without this stand-in.
        const target = await resolveTarget(request.url.href, true);
        if (!target.ok) throw new Error(target.error);
        return postWebhook(target.url, target.addresses, request, 10_000);
      }
      sent.push(request);
      return reply(request);
    },
    ...change,
  });
  /** The generic template goes over the network to the local server. */
  const network = (change: Partial<PushServices> = {}) => services({ send: undefined, ...change });

  const input = (change: Partial<WebhookInput> = {}): WebhookInput => ({
    name: 'Sales',
    template: 'slack',
    url: SLACK,
    secret: '',
    clearSecret: false,
    enabled: true,
    allowPrivate: false,
    ...change,
  });

  async function refused(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    const { fields, reason } = error as InvalidInputError;
    return { fields, reason };
  }

  async function submit(change: Partial<InquiryRequest> = {}): Promise<string> {
    const { inquiries } = await instanceSettings(db);
    const client = createInquiryClient({
      baseUrl: CMS,
      formKey,
      fetch: (target, init) =>
        handleInquiryRequest(new Request(target as string, init), {
          db,
          registry,
          origin: CMS,
          clientIp: VISITOR.ip,
          turnstile: { key, endpoint: 'http://127.0.0.1:1/' },
          limiters: new InquiryLimiters(),
        }),
    });
    const result = await client.submit(
      {
        formVersion: inquiryForm(inquiries, 'en', 'en', null).version,
        locale: 'en',
        sourceUrl: 'https://www.example.com/contact',
        ...change,
        values: {
          name: 'Ada Example',
          message: 'Please send a quote.',
          email: 'ada@example.com',
          businessType: 'service',
          fields: {},
          ...change.values,
        },
      },
      VISITOR,
    );
    if (result.status !== 'received') throw new Error(JSON.stringify(result));
    return result.inquiry.id;
  }

  const pushesOf = (inquiryId: string) =>
    db.select().from(d).where(eq(d.inquiryId, inquiryId)).orderBy(d.createdAt);
  const pushRow = async (id: string) => (await db.select().from(d).where(eq(d.id, id)))[0]!;

  /** Runs one attempt as the queue would; `retryCount` 0 is the first. */
  async function run(id: string, svc = services(), retryCount = 0) {
    return runInquiryWebhook(svc, { data: { deliveryId: id }, retryCount }).then(
      () => 'done' as const,
      (error: unknown) => {
        if (error instanceof PushAttemptFailed) return 'retry' as const;
        throw error;
      },
    );
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'inquiry_webhooks'), 6);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Corp',
        contentLanguages: ['en', 'zh-CN'],
        primaryLanguage: 'en',
        adminLocale: 'zh',
        frontendBaseUrl: 'https://www.example.com',
      }),
      {
        registry,
        source: 'wizard',
        admin: {
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'a long enough password',
          locale: 'en',
        },
      },
    );
    actor = { id: adminId!, ip: '203.0.113.7' };
    formKey = await rotateFormKey(db, actor);
    await saveBusinessTypes(
      db,
      [{ key: 'service', name: { en: 'After-sales service', 'zh-CN': '售后服务' }, enabled: true }],
      actor,
    );

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const request = {
          path: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        };
        received.push(request);
        const out = answer(request);
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(out.status);
          res.end(out.body ?? '');
        }, out.delayMs ?? 0);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/s3cr3t-receiver-path`;
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    await pool?.end();
  });

  beforeEach(async () => {
    await db.delete(d);
    await db.delete(schema.inquiryWebhooks);
    await db.delete(schema.inquiries);
    received.length = 0;
    sent.length = 0;
    answer = () => ({ status: 204 });
    reply = () => ({ status: 200, error: null, body: 'ok' });
  });

  describe('addresses', () => {
    it('keep the URL and secret encrypted, and show neither again', async () => {
      const { id, secret } = await createWebhook(
        db,
        key,
        input({ template: 'generic', url: receiverUrl, allowPrivate: true }),
        actor,
      );
      expect(secret).toMatch(/^bpxw_/);
      const dingtalk = await createWebhook(
        db,
        key,
        input({ name: 'Desk', template: 'dingtalk', url: DINGTALK, secret: 'SECtyped-secret-123' }),
        actor,
      );
      // Only a generic address gets a secret made here.
      expect(dingtalk.secret).toBeNull();
      const [row] = await db
        .select()
        .from(schema.inquiryWebhooks)
        .where(eq(schema.inquiryWebhooks.id, id));
      expect(JSON.stringify(row)).not.toContain('s3cr3t');
      expect(JSON.stringify(row)).not.toContain(secret);
      const listed = JSON.stringify(await listWebhooks(db));
      for (const hidden of ['s3cr3t', secret!, 'abcdef0123456789abcdef', 'SECtyped-secret-123']) {
        expect(listed).not.toContain(hidden);
      }
      expect(await listWebhooks(db)).toMatchObject([
        {
          name: 'Sales',
          template: 'generic',
          secretSet: true,
          urlHint: expect.stringMatching(/…path$/),
        },
        { name: 'Desk', template: 'dingtalk', secretSet: true, urlHint: 'oapi.dingtalk.com …cdef' },
      ]);

      await updateWebhook(db, key, id, { ...input({ url: '', name: 'Sales 2' }) }, actor);
      const rotated = await rotateWebhookSecret(db, key, id, actor);
      expect(rotated).not.toBe(secret);
      await updateWebhook(
        db,
        key,
        dingtalk.id,
        { ...input({ name: 'Desk', url: '', clearSecret: true }) },
        actor,
      );
      expect((await listWebhooks(db))[1]).toMatchObject({ secretSet: false });

      const logged = JSON.stringify(await listAudit(db, { limit: 20 }));
      const exported = JSON.stringify(await exportInstanceConfig(db));
      for (const hidden of [
        's3cr3t',
        secret!,
        rotated,
        'abcdef0123456789abcdef',
        'SECtyped-secret-123',
        '127.0.0.1',
      ]) {
        expect(logged).not.toContain(hidden);
        expect(exported).not.toContain(hidden);
      }
      const actions = (await listAudit(db, { limit: 20 })).map((entry) => entry.action);
      expect(actions).toEqual(
        expect.arrayContaining([
          'inquiries.webhook_create',
          'inquiries.webhook_update',
          'inquiries.webhook_secret_rotate',
        ]),
      );
    });

    it('of bots are their platforms’ own, and there are at most ten', async () => {
      expect(await refused(createWebhook(db, key, input({ url: receiverUrl }), actor))).toEqual({
        fields: ['url'],
        reason: 'not_official',
      });
      expect(
        await refused(createWebhook(db, key, input({ template: 'teams' }), actor)),
      ).toMatchObject({
        fields: ['template'],
      });
      expect(await refused(createWebhook(db, key, input({ name: ' ' }), actor))).toMatchObject({
        fields: ['name'],
      });
      await Promise.all(
        Array.from({ length: MAX_WEBHOOKS + 2 }, (_, i) =>
          createWebhook(db, key, input({ name: `Hook ${i}` }), actor).catch(() => null),
        ),
      );
      expect(await listWebhooks(db)).toHaveLength(MAX_WEBHOOKS);
      expect(await refused(createWebhook(db, key, input(), actor))).toMatchObject({
        reason: 'limit',
      });
    });
  });

  describe('which inquiries', () => {
    it('every enabled address gets each new inquiry once; spam and the frontend webhook none', async () => {
      await saveWebhookSettings(
        db,
        { url: 'https://www.example.com/hook', allowPrivate: false },
        actor,
      );
      await rotateFrontendSecret(db, key, actor);
      const a = await createWebhook(db, key, input({ name: 'A' }), actor);
      await createWebhook(db, key, input({ name: 'B', template: 'wecom', url: WECOM }), actor);
      await createWebhook(db, key, input({ name: 'Off', enabled: false }), actor);
      const frontendBefore = await db.select().from(schema.webhookDeliveries);

      const id = await submit();
      expect((await pushesOf(id)).map((row) => row.webhookName).sort()).toEqual(['A', 'B']);
      const twice = { submissionId: '22222222-2222-4222-8222-222222222222' };
      const ids = await Promise.all([submit(twice), submit(twice)]);
      expect(await pushesOf(ids[0]!)).toHaveLength(2);

      const spam = await submit({ honeypot: 'x' });
      expect(await pushesOf(spam)).toHaveLength(0);
      // Out of the spam: pushed then, and once only.
      await updateInquiry(db, spam, { status: 'new', assigneeId: '' }, actor);
      expect(await pushesOf(spam)).toHaveLength(2);
      await updateInquiry(db, spam, { status: 'spam', assigneeId: '' }, actor);
      await updateInquiry(db, spam, { status: 'in_progress', assigneeId: '' }, actor);
      expect(await pushesOf(spam)).toHaveLength(2);
      // Marked as spam by a person and back: it was pushed when it came in.
      await updateInquiry(db, id, { status: 'spam', assigneeId: '' }, actor);
      await updateInquiry(db, id, { status: 'new', assigneeId: '' }, actor);
      expect(await pushesOf(id)).toHaveLength(2);

      expect(await db.select().from(schema.webhookDeliveries)).toEqual(frontendBefore);
      // The queue gets each push once, by its ID.
      const jobs: string[] = [];
      const relay = {
        send: async (_queue: string, data: { deliveryId: string }) =>
          void jobs.push(data.deliveryId),
      };
      expect(await relayInquiryWebhooks(db, relay as never)).toBe(6);
      expect(await relayInquiryWebhooks(db, relay as never)).toBe(0);
      expect(new Set(jobs).size).toBe(6);
      expect(jobs).toContain((await pushesOf(id)).find((row) => row.webhookId === a.id)!.id);
    });
  });

  describe('a push', () => {
    it('carries the inquiry in the admin’s language, without the visitor’s address or browser', async () => {
      const { secret } = await createWebhook(
        db,
        key,
        input({ template: 'generic', url: receiverUrl, allowPrivate: true }),
        actor,
      );
      await createWebhook(db, key, input({ name: 'Chat' }), actor);
      const id = await submit({ values: { message: 'Line one\nLine two <!channel>' } as never });
      const rows = await pushesOf(id);
      for (const row of rows) expect(await run(row.id)).toBe('done');

      expect(received).toHaveLength(1);
      const [request] = received;
      const verified = await verifyWebhook(
        { headers: request!.headers as never, body: request!.body },
        { secret: secret! },
      );
      expect(verified).toMatchObject({
        ok: true,
        payload: { event: 'inquiry.created', contentId: id },
      });
      const payload = JSON.parse(request!.body);
      expect(payload.inquiry).toMatchObject({
        id,
        name: 'Ada Example',
        businessType: { key: 'service', name: 'After-sales service' },
        message: 'Line one\nLine two <!channel>',
      });
      for (const text of [request!.body, JSON.stringify(sent)]) {
        expect(text).not.toContain(VISITOR.ip);
        expect(text).not.toContain(VISITOR.userAgent);
      }
      const chat = JSON.parse(sent[0]!.body).text as string;
      expect(chat).toMatch(/^新询盘：Ada Example\n/);
      expect(chat).toContain('After-sales service');
      expect(chat).not.toContain('：service');
      expect(chat).toContain('    Line two &lt;!channel&gt;');
      expect(chat).toContain(`${CMS}/inquiries/${id}`);
      expect((await pushesOf(id)).map((row) => row.status)).toEqual(['delivered', 'delivered']);
    });

    it('is signed anew at every attempt and retried until a final answer', async () => {
      await createWebhook(
        db,
        key,
        input({ template: 'dingtalk', url: DINGTALK, secret: 'SECtyped-secret-123' }),
        actor,
      );
      const id = await submit();
      const [row] = await pushesOf(id);
      let clock = new Date('2026-12-16T08:00:00Z');
      const svc = services({ now: () => clock });
      reply = () => ({
        status: 200,
        error: null,
        body: '{"errcode":410100,"errmsg":"send too fast"}',
      });
      expect(await run(row!.id, svc, 0)).toBe('retry');
      clock = new Date('2026-12-16T08:01:00Z');
      reply = () => ({ status: 200, error: null, body: '{"errcode":0,"errmsg":"ok"}' });
      expect(await run(row!.id, svc, 1)).toBe('done');
      const [first, second] = sent;
      expect(first!.url.searchParams.get('timestamp')).toBe(
        String(Date.parse('2026-12-16T08:00:00Z')),
      );
      expect(second!.url.searchParams.get('timestamp')).toBe(
        String(Date.parse('2026-12-16T08:01:00Z')),
      );
      expect(first!.url.searchParams.get('sign')).not.toBe(second!.url.searchParams.get('sign'));
      // One key for every attempt: DingTalk drops a repeat.
      expect(JSON.parse(first!.body).msgUuid).toBe(row!.id);
      expect(JSON.parse(second!.body).msgUuid).toBe(row!.id);
      expect(await pushRow(row!.id)).toMatchObject({ status: 'delivered', attemptCount: 2 });
      // Done: a job that runs again sends nothing.
      expect(await run(row!.id, svc, 2)).toBe('done');
      expect(sent).toHaveLength(2);
    });

    it('stops at an answer that says trying again cannot help, inside a 200 too', async () => {
      await createWebhook(db, key, input({ template: 'wecom', url: WECOM }), actor);
      const id = await submit();
      const [row] = await pushesOf(id);
      reply = (request) => ({
        status: 200,
        error: null,
        body: `{"errcode":93000,"errmsg":"invalid webhook url, hint: ${request.url.href}"}`,
      });
      expect(await run(row!.id)).toBe('done');
      const failed = await pushRow(row!.id);
      expect(failed).toMatchObject({ status: 'failed', error: 'target_gone', responseStatus: 200 });
      // Nothing of the key is kept, though the platform echoed it.
      expect(JSON.stringify(failed)).not.toContain('693a91f6');
      expect(failed.errorDetail).toContain('93000');
      expect(await failedInquiryDeliveries(db)).toBe(1);
    });

    it('to a slow address holds up neither the others nor the mail', async () => {
      await createWebhook(
        db,
        key,
        input({
          name: 'Slow',
          template: 'generic',
          url: `${receiverUrl}/slow`,
          allowPrivate: true,
        }),
        actor,
      );
      await createWebhook(
        db,
        key,
        input({
          name: 'Fast',
          template: 'generic',
          url: `${receiverUrl}/fast`,
          allowPrivate: true,
        }),
        actor,
      );
      answer = (request) =>
        request.path.endsWith('/slow') ? { status: 204, delayMs: 3000 } : { status: 204 };
      // Mail is set up; nothing is sent here, the mail is only written.
      await saveSmtp(
        db,
        {
          host: 'localhost',
          port: 1,
          security: 'none',
          username: '',
          fromAddress: 'cms@example.com',
        },
        { clear: true },
        key,
        actor,
      );
      await saveDefaultRule(db, { legalEntityId: null, emails: ['desk@example.com'] }, actor);
      const id = await submit();
      // The mail was written with it, apart from the pushes.
      expect((await inquiryMails(db, id)).length).toBeGreaterThan(0);
      const rows = await pushesOf(id);
      const svc = network({ timeoutMs: 500 });
      const started = Date.now();
      const results = await Promise.all(rows.map((row) => run(row.id, svc)));
      expect(Date.now() - started).toBeLessThan(2500);
      const byName = Object.fromEntries((await pushesOf(id)).map((row) => [row.webhookName, row]));
      expect(byName.Fast).toMatchObject({ status: 'delivered' });
      expect(byName.Slow).toMatchObject({ status: 'pending', error: 'timeout' });
      expect(results.sort()).toEqual(['done', 'retry']);
    });

    it('does not go to a private address unless the generic template allows it', async () => {
      const hook = await createWebhook(
        db,
        key,
        input({ template: 'generic', url: receiverUrl }),
        actor,
      );
      const id = await submit();
      const [row] = await pushesOf(id);
      expect(await run(row!.id, network())).toBe('done');
      expect(await pushRow(row!.id)).toMatchObject({
        status: 'failed',
        error: 'address_not_allowed',
      });
      expect(received).toHaveLength(0);
      expect(hook.id).toBeDefined();
    });
  });

  describe('stops', () => {
    /**
     * Runs `run` on one connection while another deletes the row `id` of `table` with its
     * transaction still open, until `run` waits for it; then the deletion commits.
     */
    async function whileDeleting<T>(
      table: typeof schema.inquiryWebhooks | typeof schema.inquiries,
      id: string,
      run: () => Promise<T>,
    ): Promise<PromiseSettledResult<T>> {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let deleted!: () => void;
      const held = new Promise<void>((resolve) => (deleted = resolve));
      const deleting = db.transaction(async (tx) => {
        await tx.select({ id: table.id }).from(table).where(eq(table.id, id)).for('update');
        await tx.delete(table).where(eq(table.id, id));
        deleted();
        await gate;
      });
      await held;
      const running = run().then(
        (value) => ({ status: 'fulfilled', value }) as const,
        (reason: unknown) => ({ status: 'rejected', reason }) as const,
      );
      await expect
        .poll(async () => {
          const [row] = (
            await db.execute(sql`select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`)
          ).rows as [{ n: number }];
          return row.n;
        })
        .toBeGreaterThan(0);
      release();
      await deleting;
      return running;
    }

    it('never keeps an inquiry from being stored when its address is deleted meanwhile', async () => {
      const id = await submit();
      const { id: webhookId } = await createWebhook(db, key, input(), actor);
      // A new inquiry's transaction waits for the deletion, then pushes nowhere.
      const queued = await whileDeleting(schema.inquiryWebhooks, webhookId, () =>
        db.transaction((tx) => queueInquiryWebhooks(tx, id)),
      );
      expect(queued).toEqual({ status: 'fulfilled', value: 0 });
      expect(await pushesOf(id)).toEqual([]);
    });

    it('refuses a resend, not fails, when its address or inquiry is deleted meanwhile', async () => {
      for (const what of ['address', 'inquiry'] as const) {
        const { id: webhookId } = await createWebhook(db, key, input(), actor);
        const id = await submit();
        const [row] = await pushesOf(id);
        reply = () => ({ status: 400, error: null, body: 'invalid_payload' });
        await run(row!.id);
        const table = what === 'address' ? schema.inquiryWebhooks : schema.inquiries;
        const resent = await whileDeleting(table, what === 'address' ? webhookId : id, () =>
          resendPush(db, row!.id, actor),
        );
        expect(resent.status).toBe('rejected');
        expect((resent as PromiseRejectedResult).reason).toBeInstanceOf(InvalidInputError);
        const again = await createWebhook(db, key, input({ name: 'Again' }), actor);
        const second = await submit();
        const [failed] = await pushesOf(second);
        await run(failed!.id);
        const all = await whileDeleting(table, what === 'address' ? again.id : second, () =>
          resendAllFailed(db, actor),
        );
        expect(all.status).toBe('fulfilled');
        await db.delete(d);
        await db.delete(schema.inquiryWebhooks);
      }
    });

    it('records no test message, not fails, when its address is deleted meanwhile', async () => {
      const { id: webhookId } = await createWebhook(db, key, input(), actor);
      const outcome = await whileDeleting(schema.inquiryWebhooks, webhookId, () =>
        sendTestMessage(services(), webhookId, actor),
      );
      expect(outcome).toMatchObject({
        status: 'fulfilled',
        value: { delivered: false, error: 'webhook_deleted' },
      });
      expect(sent).toHaveLength(0);
    });

    it('when its address is disabled or deleted, keeping the record', async () => {
      const kept = await createWebhook(db, key, input({ name: 'Kept' }), actor);
      const gone = await createWebhook(db, key, input({ name: 'Gone' }), actor);
      const id = await submit();
      await updateWebhook(
        db,
        key,
        kept.id,
        { ...input({ name: 'Kept', url: '', enabled: false }) },
        actor,
      );
      await deleteWebhook(db, gone.id, actor);
      const rows = await pushesOf(id);
      expect(rows.map((row) => [row.webhookName, row.status, row.error]).sort()).toEqual([
        ['Gone', 'failed', 'webhook_deleted'],
        ['Kept', 'failed', 'webhook_disabled'],
      ]);
      // Stopped by an admin: nothing to be told about.
      expect(await failedInquiryDeliveries(db)).toBe(0);
      for (const row of rows) expect(await run(row.id)).toBe('done');
      expect(sent).toHaveLength(0);
    });

    it('when the inquiries module is switched off, sending nothing', async () => {
      await createWebhook(db, key, input(), actor);
      const id = await submit();
      const [row] = await pushesOf(id);
      await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
      try {
        expect(await run(row!.id)).toBe('done');
      } finally {
        await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
      }
      expect(await pushRow(row!.id)).toMatchObject({ status: 'failed', error: 'module_off' });
      expect(sent).toHaveLength(0);
      expect(await listWebhooks(db)).toHaveLength(1);
    });

    it('when the inquiry is deleted, and nothing of it is left in the record', async () => {
      await createWebhook(db, key, input({ name: 'Sent' }), actor);
      await createWebhook(
        db,
        key,
        input({ name: 'Waiting', template: 'wecom', url: WECOM }),
        actor,
      );
      const id = await submit({ values: { name: 'Zed Visitor' } as never });
      const rows = await pushesOf(id);
      const first = rows.find((row) => row.webhookName === 'Sent')!;
      reply = () => ({ status: 400, error: null, body: 'invalid_payload: Zed Visitor' });
      await run(first.id);
      expect(JSON.stringify(await pushRow(first.id))).toContain('Zed Visitor');
      await deleteInquiry(db, id, actor);
      const after = await db.select().from(d);
      expect(JSON.stringify(after)).not.toContain('Zed Visitor');
      expect(after.every((row) => row.inquiryId === null)).toBe(true);
      expect(after.find((row) => row.webhookName === 'Waiting')).toMatchObject({
        status: 'failed',
        error: 'inquiry_gone',
      });
      for (const row of after) {
        await expect(resendPush(db, row.id, actor)).rejects.toBeInstanceOf(InvalidInputError);
      }
      expect(await resendAllFailed(db, actor)).toBe(0);
    });
  });

  describe('resends', () => {
    it('send the inquiry as it is now, once per inquiry and address', async () => {
      const hook = await createWebhook(db, key, input(), actor);
      const one = await submit();
      const two = await submit({ values: { name: 'Bea' } as never });
      reply = () => ({ status: 404, error: null, body: 'channel_not_found' });
      for (const row of await db.select().from(d)) await run(row.id);
      expect(await failedInquiryDeliveries(db)).toBe(2);

      const [failed] = await pushesOf(one);
      const again = await resendPush(db, failed!.id, actor);
      expect(await pushRow(again)).toMatchObject({
        status: 'pending',
        resendOf: failed!.id,
        webhookId: hook.id,
      });
      // Already sent again and waiting: not once more.
      await expect(resendPush(db, failed!.id, actor)).rejects.toBeInstanceOf(InvalidInputError);
      expect(await failedInquiryDeliveries(db)).toBe(1);
      expect(await resendAllFailed(db, actor)).toBe(1);
      expect(await resendAllFailed(db, actor)).toBe(0);
      expect(await failedInquiryDeliveries(db)).toBe(0);
      expect((await pushesOf(two)).at(-1)).toMatchObject({ status: 'pending' });

      reply = () => ({ status: 200, error: null, body: 'ok' });
      await db
        .update(schema.inquiries)
        .set({ name: 'Ada Changed' })
        .where(eq(schema.inquiries.id, one));
      await run(again);
      expect(JSON.parse(sent.at(-1)!.body).text).toContain('Ada Changed');
      const list = await listPushes(db, { failedOnly: true });
      expect(list.rows.every((row) => !row.resendable)).toBe(true);
      const actions = (await listAudit(db, { limit: 5 })).map((entry) => entry.action);
      expect(actions).toEqual(
        expect.arrayContaining(['inquiries.webhook_resend', 'inquiries.webhook_resend_all']),
      );
    });

    it('of a test message are not offered, and tests are not counted as failures', async () => {
      const hook = await createWebhook(db, key, input({ template: 'wecom', url: WECOM }), actor);
      reply = () => ({
        status: 200,
        error: null,
        body: '{"errcode":93000,"errmsg":"invalid webhook url"}',
      });
      expect(await sendTestMessage(services(), hook.id, actor)).toMatchObject({
        delivered: false,
        error: 'target_gone',
      });
      const content = JSON.parse(sent[0]!.body).text.content as string;
      expect(content).toContain('询盘');
      reply = () => ({ status: 200, error: null, body: '{"errcode":0,"errmsg":"ok"}' });
      expect(await sendTestMessage(services(), hook.id, actor)).toEqual({ delivered: true });
      const tests = await db.select().from(d);
      expect(tests.map((row) => row.kind)).toEqual(['test', 'test']);
      expect(await failedInquiryDeliveries(db)).toBe(0);
      await expect(resendPush(db, tests[0]!.id, actor)).rejects.toBeInstanceOf(InvalidInputError);
      expect(
        await sendTestMessage(services(), '00000000-0000-4000-8000-000000000000', actor),
      ).toMatchObject({
        error: 'webhook_deleted',
      });
      expect(await sendTestMessage(services(), 'not-a-uuid', actor)).toMatchObject({
        error: 'webhook_deleted',
      });
      expect((await listAudit(db, { limit: 1 }))[0]).toMatchObject({
        action: 'inquiries.webhook_test',
      });
    });
  });

  it('records are kept 30 days', async () => {
    await createWebhook(db, key, input(), actor);
    const id = await submit();
    const [row] = await pushesOf(id);
    await run(row!.id);
    await db.update(d).set({ createdAt: sql`now() - interval '31 days'` });
    const cleaned = await cleanupInquiryWebhooks(db);
    expect(cleaned).toMatchObject({ deleted: 1 });
    expect(await db.select().from(d)).toHaveLength(0);
  });
});
