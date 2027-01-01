// Sending mail and resetting passwords by mail (docs/spec/README.md chapters 12 and 25;
// docs/adr/0043): rows commit with their change, the worker sends each once to a real SMTP server in
// the test process, retries what may pass and gives up on what cannot, and a reset link works once,
// for a while, for the right account. Needs PostgreSQL (TEST_DATABASE_URL) and openssl.
import { randomBytes } from 'node:crypto';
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
import { MAIL_RETRY_LIMIT, MAIL_TIMEOUT_SECONDS } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import { desc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAudit } from '../audit.ts';
import { initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { clearSmtp, saveSmtp } from '../modules/site/settings.ts';
import {
  beginTotp,
  confirmTotp,
  createUser,
  setPassword,
  setUserDisabled,
  setOwnProfile,
} from '../modules/users/accounts.ts';
import {
  checkCredentials,
  checkTotpLogin,
  createSession,
  validateSession,
} from '../modules/users/auth.ts';
import {
  cleanupResets,
  requestPasswordReset,
  RESET_LIMIT,
  RESET_TTL_MS,
  resetPassword,
  resetToken,
  usableReset,
} from '../modules/users/password-reset.ts';
import { sha256Hex } from '../security/crypto.ts';
import { totpCode } from '../security/totp.ts';
import { runMailJob, type MailServices } from './deliver.ts';
import { FakeSmtp, selfSignedCertificate, type FakeSmtpOptions } from './fake-smtp.ts';
import {
  getMail,
  listMails,
  MAIL_PAGE_SIZE,
  mailCounts,
  resendAllFailed,
  resendMail,
  sendTestMail,
} from './log.ts';
import { queueMail } from './outbox.ts';
import { cleanupMails, relayMails } from './relay.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const SMTP_PASSWORD = 'smtp password of the tests';
const OLD_PASSWORD = 'the old password 1';
const NEW_PASSWORD = 'the new password 2';
const MINUTE = 60_000;
/** A mail that needs no other record, as it is stored. */
const WRITTEN = {
  kind: 'password_changed',
  recipient: 'someone@example.com',
  locale: 'en',
  params: { by: 'self', at: '2026-12-16T08:00:00.000Z' },
};

describe.skipIf(!baseUrl)('mail', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let admin: { id: string; ip: string };
  let editorRole: string;
  let smtp: FakeSmtp;
  let services: MailServices;
  const key = randomBytes(32);
  const resetKey = randomBytes(32);
  const certificate = selfSignedCertificate();
  const n = schema.notificationLog;

  /** Starts a mail server and points the SMTP settings at it. */
  async function serve(
    options: FakeSmtpOptions = {},
    settings: { username?: string; security?: 'starttls' | 'tls' | 'none' } = {},
  ) {
    await smtp?.stop();
    smtp = new FakeSmtp({ certificate, ...options });
    const port = await smtp.start();
    const username = settings.username ?? options.login?.user ?? '';
    await saveSmtp(
      db,
      {
        host: 'localhost',
        port,
        security: settings.security ?? options.security ?? 'none',
        username,
        fromAddress: 'cms@example.com',
      },
      username ? { set: SMTP_PASSWORD } : { clear: true },
      key,
      admin,
    );
    return smtp;
  }

  /** Writes a mail that needs no other record. */
  const queue = (to = 'someone@example.com', locale: 'zh' | 'en' = 'en') =>
    queueMail(db, {
      kind: 'password_changed',
      to,
      locale,
      params: { by: 'self', at: '2026-12-16T08:00:00.000Z' },
    }).then((id) => id!);
  const run = (id: string, retryCount = 0, extra: Partial<MailServices> = {}) =>
    runMailJob({ ...services, ...extra }, { data: { mailId: id }, retryCount });
  const row = async (id: string) => (await db.select().from(n).where(eq(n.id, id)))[0]!;
  const rows = () => db.select().from(n).orderBy(desc(n.createdAt));

  let counter = 0;
  async function account(locale: 'zh' | 'en' = 'en') {
    counter += 1;
    const email = `user${counter}@example.com`;
    const id = await createUser(db, {
      email,
      displayName: `User ${counter}`,
      password: OLD_PASSWORD,
      roleId: editorRole,
      locale,
    });
    return { id, email };
  }
  const request = (email: string, now?: Date) =>
    requestPasswordReset(db, { email, ip: '192.0.2.1', key: resetKey, now, minimumMs: 0 });
  /** The token in the newest reset mail to an address, after sending it. */
  async function receiveLink(email: string): Promise<string> {
    const [mail] = await db
      .select({ id: n.id })
      .from(n)
      .where(sql`${n.recipient} = ${email} and ${n.kind} = 'password_reset'`)
      .orderBy(desc(n.createdAt))
      .limit(1);
    await run(mail!.id);
    const received = smtp.mails.at(-1)!;
    const link = /https:\/\/\S+/.exec(received.text)![0];
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe('https://cms.example.com/reset-password');
    return url.searchParams.get('token')!;
  }
  const login = async (email: string, password: string) =>
    (await checkCredentials(db, email, password, new Date())).kind;

  beforeAll(async () => {
    const url = await freshTestDatabase(baseUrl!, 'mail_outbox');
    pool = createPool(url, 8);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example',
      contentLanguages: ['en'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://www.example.com',
    });
    await initializeInstance(db, config, { registry, source: 'wizard' });
    const roles = await db.select().from(schema.roles);
    editorRole = roles.find((r) => r.key === 'editor')!.id;
    const id = await createUser(db, {
      email: 'admin@example.com',
      displayName: 'Admin',
      password: OLD_PASSWORD,
      roleId: roles.find((r) => r.key === 'admin')!.id,
      locale: 'zh',
    });
    admin = { id, ip: '192.0.2.9' };
    services = {
      db,
      key,
      resetKey,
      origin: 'https://cms.example.com',
      ca: certificate.cert,
      timeoutMs: 2_000,
    };
  });
  beforeEach(async () => {
    await db.delete(n);
    await db.delete(schema.passwordResets);
    await serve();
  });
  afterEach(() => smtp.stop());
  afterAll(() => pool?.end());

  describe('outbox', () => {
    it('writes nothing while SMTP is not set up', async () => {
      await clearSmtp(db, admin);
      expect(
        await queueMail(db, {
          kind: 'password_changed',
          to: 'a@example.com',
          locale: 'en',
          params: { by: 'self', at: new Date().toISOString() },
        }),
      ).toBeNull();
      expect(await rows()).toHaveLength(0);
    });

    it('commits and rolls back with the change', async () => {
      const user = await account();
      await expect(
        db.transaction(async (tx) => {
          await queueMail(tx, {
            kind: 'password_changed',
            to: user.email,
            locale: 'en',
            params: { by: 'self', at: new Date().toISOString() },
          });
          throw new Error('the change failed');
        }),
      ).rejects.toThrow('the change failed');
      expect(await rows()).toHaveLength(0);
      await setPassword(db, user.id, NEW_PASSWORD, { by: 'admin' });
      expect(await rows()).toMatchObject([{ recipient: user.email, kind: 'password_changed' }]);
    });

    it('writes the time to an account in the zone it chose, else in UTC', async () => {
      const chosen = await account();
      const automatic = await account();
      await setOwnProfile(db, chosen.id, {
        displayName: 'Chosen',
        locale: 'en',
        timeZone: 'Asia/Shanghai',
      });
      await run(await queue(chosen.email));
      await run(await queue(automatic.email));
      expect(smtp.mails[0]!.text).toContain('December 16, 2026 at 4:00 PM (Asia/Shanghai)');
      expect(smtp.mails[1]!.text).toContain('December 16, 2026 at 8:00 AM (UTC)');
    });

    it('hands every mail to the queue once, with the row ID as job ID', async () => {
      const ids = [await queue('a@example.com'), await queue('b@example.com')];
      const sent: { data: unknown; id: string | undefined }[] = [];
      const jobs = {
        send: async (_queue: string, data: unknown, options?: { id?: string }) => {
          sent.push({ data, id: options?.id });
          return options?.id ?? null;
        },
      } as unknown as Parameters<typeof relayMails>[1];
      const handed = await Promise.all([relayMails(db, jobs), relayMails(db, jobs)]);
      expect(handed[0] + handed[1]).toBe(2);
      expect(await relayMails(db, jobs)).toBe(0);
      expect(sent.map((s) => s.id).sort()).toEqual([...ids].sort());
      // The job carries the ID and nothing else.
      expect(sent.map((s) => s.data)).toEqual(sent.map((s) => ({ mailId: s.id })));
    });
  });

  describe('sending', () => {
    it('sends both versions in the recipient language and records it', async () => {
      const id = await queue('someone@example.com', 'zh');
      await run(id);
      expect(await row(id)).toMatchObject({
        status: 'sent',
        attemptCount: 1,
        error: null,
        claimedAt: null,
      });
      expect((await row(id)).sentAt).not.toBeNull();
      const [mail] = smtp.mails;
      expect(mail).toMatchObject({
        from: 'cms@example.com',
        to: ['someone@example.com'],
        subject: '密码已修改：cms.example.com',
      });
      expect(mail!.headers.get('from')).toBe('BluePax CMS <cms@example.com>');
      expect(mail!.headers.get('to')).toBe('someone@example.com');
      expect(mail!.headers.get('message-id')).toBe(`<${id}@example.com>`);
      expect(mail!.headers.get('auto-submitted')).toBe('auto-generated');
      // The recipient is no account: UTC, and the mail says so.
      expect(mail!.text).toContain('2026年12月16日 08:00 (UTC)');
      expect(mail!.html).toContain('2026年12月16日 08:00 (UTC)');
      expect(mail!.html).toContain('<html lang="zh-CN">');
      const english = await queue('someone@example.com', 'en');
      await run(english);
      expect(smtp.mails[1]!.subject).toBe('Your password was changed: cms.example.com');
    });

    it('retries after a temporary failure and then sends once', async () => {
      const id = await queue();
      smtp.options.reply = (command) => (command === 'RCPT' ? '451 4.7.1 try later' : undefined);
      await expect(run(id)).rejects.toThrow('mail attempt 1 failed: temporary');
      expect(await row(id)).toMatchObject({
        status: 'pending',
        attemptCount: 1,
        error: 'temporary',
        errorDetail: '451 4.7.1 try later',
        claimedAt: null,
      });
      expect((await getMail(db, id))?.state).toBe('retrying');
      smtp.options.reply = undefined;
      await run(id, 1);
      expect(await row(id)).toMatchObject({
        status: 'sent',
        attemptCount: 2,
        error: null,
        errorDetail: null,
      });
      expect(smtp.mails).toHaveLength(1);
      // A job that runs once more finds it done.
      await run(id, 2);
      expect(smtp.mails).toHaveLength(1);
    });

    it('gives up after the last retry', async () => {
      const id = await queue();
      smtp.options.reply = (command) => (command === 'MESSAGE' ? '452 full' : undefined);
      await run(id, MAIL_RETRY_LIMIT);
      expect(await row(id)).toMatchObject({ status: 'failed', error: 'temporary' });
      expect((await row(id)).failedAt).not.toBeNull();
    });

    it.each([
      ['MAIL', '553 5.7.1 not your address', 'sender_rejected'],
      ['MAIL', '530 5.7.0 log in first', 'auth_failed'],
      ['RCPT', '550 5.1.1 no such user', 'recipient_rejected'],
      ['DATA', '554 5.7.1 spam', 'message_rejected'],
      ['MESSAGE', '554 5.7.1 spam', 'message_rejected'],
    ])('fails at once when %s is answered %s', async (command, answer, error) => {
      const id = await queue();
      smtp.options.reply = (c) => (c === command ? answer : undefined);
      await run(id);
      expect(await row(id)).toMatchObject({ status: 'failed', error, errorDetail: answer });
      expect(smtp.mails).toHaveLength(0);
    });

    it('fails at once on a wrong password and keeps the password out of the log', async () => {
      await serve({ login: { user: 'cms', password: 'another one' } });
      const encoded = Buffer.from(`\0cms\0${SMTP_PASSWORD}`).toString('base64');
      smtp.options.reply = (command) =>
        command === 'AUTH' ? `535 5.7.8 refused ${SMTP_PASSWORD} ${encoded}` : undefined;
      const id = await queue();
      await run(id);
      expect(await row(id)).toMatchObject({
        status: 'failed',
        error: 'auth_failed',
        errorDetail: '535 5.7.8 refused … …',
      });
    });

    it('retries a login the server puts off', async () => {
      await serve({ login: { user: 'cms', password: SMTP_PASSWORD } });
      smtp.options.reply = (command) => (command === 'AUTH' ? '454 4.7.0 later' : undefined);
      const id = await queue();
      await expect(run(id)).rejects.toThrow('temporary');
      expect((await row(id)).status).toBe('pending');
    });

    it('does not send without the login when the server offers none', async () => {
      await serve({}, { username: 'cms' });
      const id = await queue();
      await run(id);
      expect(smtp.mails).toHaveLength(0);
      expect(await row(id)).toMatchObject({ status: 'failed', error: 'auth_failed' });
    });

    it('retries dropped connections, silence and an unreachable server', async () => {
      const id = await queue();
      smtp.options.reply = (command) => (command === 'EHLO' ? 'drop' : undefined);
      await expect(run(id)).rejects.toThrow('connection_failed');
      smtp.options.reply = (command) => (command === 'MAIL' ? 'hang' : undefined);
      await expect(run(id, 1, { timeoutMs: 300 })).rejects.toThrow('timeout');
      await smtp.stop();
      await expect(run(id, 2)).rejects.toThrow('connection_failed');
      expect(await row(id)).toMatchObject({ status: 'pending', attemptCount: 3 });
    });

    it('keeps the Message-ID when the answer of the server is lost', async () => {
      const id = await queue();
      const taken: string[] = [];
      smtp.options.reply = (command, raw) => {
        if (command !== 'MESSAGE') return undefined;
        taken.push(/^message-id: (.*)$/im.exec(raw)![1]!.trim());
        return taken.length === 1 ? 'drop' : undefined;
      };
      await expect(run(id)).rejects.toThrow('connection_failed');
      await run(id, 1);
      expect(taken).toEqual([`<${id}@example.com>`, `<${id}@example.com>`]);
    });

    it('refuses what is not one plain address without asking the server', async () => {
      const id = await queue('a@example.com, b@example.com');
      await run(id);
      expect(await row(id)).toMatchObject({ status: 'failed', error: 'invalid_address' });
      expect(smtp.connections).toBe(0);
    });

    it('fails when SMTP was removed or its password cannot be read', async () => {
      await serve({ login: { user: 'cms', password: SMTP_PASSWORD } });
      const id = await queue();
      await expect(run(id, 0, { key: randomBytes(32) })).rejects.toThrow('internal');
      await clearSmtp(db, admin);
      await run(id, 1);
      expect(await row(id)).toMatchObject({ status: 'failed', error: 'not_configured' });
    });

    it('sends once however many runs start together', async () => {
      const id = await queue();
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => run(id)));
      expect(smtp.mails).toHaveLength(1);
      expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
      expect(await row(id)).toMatchObject({ status: 'sent', attemptCount: 1 });
    });

    it('takes over from an attempt that crashed, but not from one still running', async () => {
      const id = await queue();
      await db.update(n).set({ claimedAt: new Date(), attemptCount: 1 }).where(eq(n.id, id));
      await expect(run(id)).rejects.toThrow('has not finished');
      expect(smtp.mails).toHaveLength(0);
      const stale = new Date(Date.now() - (2 * MAIL_TIMEOUT_SECONDS + 1) * 1000);
      await db.update(n).set({ claimedAt: stale }).where(eq(n.id, id));
      await run(id, 1);
      expect(smtp.mails).toHaveLength(1);
    });
  });

  describe('encryption', () => {
    const credentials = { user: 'cms', password: SMTP_PASSWORD };

    it('STARTTLS: encrypts before logging in', async () => {
      await serve({ security: 'starttls', login: credentials });
      const id = await queue();
      await run(id);
      expect(smtp.mails).toMatchObject([
        { secure: true, user: 'cms', password: SMTP_PASSWORD, to: ['someone@example.com'] },
      ]);
      expect(smtp.commands.indexOf('STARTTLS')).toBeLessThan(smtp.commands.indexOf('AUTH'));
    });

    it('STARTTLS: sends nothing, not even the login, when the server does not offer it', async () => {
      await serve({ security: 'none', login: credentials }, { security: 'starttls' });
      const id = await queue();
      await expect(run(id)).rejects.toThrow('tls_failed');
      expect(smtp.commands).not.toContain('AUTH');
      expect(smtp.mails).toHaveLength(0);
    });

    it('TLS: encrypted from the start', async () => {
      await serve({ security: 'tls', login: credentials });
      await run(await queue());
      expect(smtp.mails).toMatchObject([{ secure: true, user: 'cms' }]);
      expect(smtp.commands).not.toContain('STARTTLS');
    });

    it.each(['starttls', 'tls'] as const)('%s: refuses an untrusted certificate', async (mode) => {
      await serve({ security: mode, login: credentials });
      const id = await queue();
      await expect(run(id, 0, { ca: undefined })).rejects.toThrow('tls_failed');
      expect(smtp.commands).not.toContain('AUTH');
      expect(smtp.mails).toHaveLength(0);
    });

    it('none: stays unencrypted even when STARTTLS is offered', async () => {
      await serve({ security: 'starttls' }, { security: 'none' });
      await run(await queue());
      expect(smtp.mails).toMatchObject([{ secure: false }]);
      expect(smtp.commands).not.toContain('STARTTLS');
    });
  });

  describe('log', () => {
    it('sends a test mail at once, with no retries, and logs it', async () => {
      expect(
        await sendTestMail(services, { to: 'me@example.com', locale: 'zh' }, admin),
      ).toBeNull();
      expect(smtp.mails[0]).toMatchObject({
        subject: '测试邮件：cms.example.com',
        to: ['me@example.com'],
      });
      smtp.options.reply = (command) => (command === 'RCPT' ? '451 later' : undefined);
      expect(
        await sendTestMail(services, { to: 'me@example.com', locale: 'zh' }, admin),
      ).toMatchObject({ code: 'temporary', detail: '451 later' });
      expect((await listMails(db)).items).toMatchObject([
        { kind: 'test', state: 'failed', error: 'temporary', attemptCount: 1 },
        { kind: 'test', state: 'sent', error: null },
      ]);
      expect((await listMails(db, { failedOnly: true })).items).toHaveLength(1);
      // Handed over already: the worker takes neither.
      expect(await relayMails(db, { send: async () => null } as never)).toBe(0);
      expect((await listAudit(db))[0]).toMatchObject({ action: 'mail.test' });
      // Test mails say nothing about the state of the system.
      expect(await mailCounts(db, new Date(0))).toEqual({ sent: 0, failed: 0, pending: 0 });
      const [failed] = (await listMails(db, { failedOnly: true })).items;
      await expect(resendMail(db, failed!.id, admin)).rejects.toThrow('not_failed');
      await expect(
        sendTestMail(services, { to: 'a@example.com, b@example.com', locale: 'en' }, admin),
      ).rejects.toThrow('invalid_address');
      await clearSmtp(db, admin);
      await expect(
        sendTestMail(services, { to: 'me@example.com', locale: 'en' }, admin),
      ).rejects.toThrow('not_configured');
    });

    it('sends a failed mail again as a new one, once', async () => {
      const id = await queue();
      await expect(resendMail(db, id, admin)).rejects.toThrow('not_failed');
      smtp.options.reply = (command) => (command === 'RCPT' ? '550 no' : undefined);
      await run(id);
      expect((await getMail(db, id))?.resendable).toBe(true);
      smtp.options.reply = undefined;
      const clicks = await Promise.allSettled([
        resendMail(db, id, admin),
        resendMail(db, id, admin),
      ]);
      expect(clicks.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
      const resent = clicks.find((c) => c.status === 'fulfilled')!.value;
      await run(resent);
      expect(smtp.mails).toHaveLength(1);
      expect(await getMail(db, resent)).toMatchObject({
        state: 'sent',
        resendOf: id,
        recipient: 'someone@example.com',
        createdByName: 'Admin',
        resendable: false,
      });
      expect((await getMail(db, id))?.resendable).toBe(false);
      await expect(resendMail(db, id, admin)).rejects.toThrow('already_resent');
      await expect(resendMail(db, randomBytes(8).toString('hex'), admin)).rejects.toThrow(
        'not_found',
      );
      expect((await listAudit(db))[0]).toMatchObject({
        action: 'mail.resend',
        details: { resendOf: id },
      });
    });

    it('a resend that failed can be repeated, from either entry but only once', async () => {
      const id = await queue();
      smtp.options.reply = (command) => (command === 'RCPT' ? '550 no' : undefined);
      await run(id);
      const second = await resendMail(db, id, admin);
      await run(second);
      expect((await getMail(db, id))?.resendable).toBe(true);
      smtp.options.reply = undefined;
      const third = await resendMail(db, second, admin);
      expect((await getMail(db, third))?.resendOf).toBe(id);
      for (const earlier of [id, second]) {
        expect((await getMail(db, earlier))?.resendable).toBe(false);
        await expect(resendMail(db, earlier, admin)).rejects.toThrow('already_resent');
      }
      await run(third);
      expect(smtp.mails).toHaveLength(1);
    });

    it('is listed in pages', async () => {
      const made = new Date('2026-12-16T08:00:00Z').getTime();
      await db.insert(n).values(
        Array.from({ length: 2 * MAIL_PAGE_SIZE + 3 }, (_, index) => ({
          ...WRITTEN,
          recipient: `r${index}@example.com`,
          status: index % 2 === 0 ? ('failed' as const) : ('sent' as const),
          // Several at the same moment: their order must not change between two pages.
          createdAt: new Date(made + Math.floor(index / 10) * 1000),
        })),
      );
      const seen = new Set<string>();
      for (const page of [1, 2, 3]) {
        const list = await listMails(db, { page });
        expect(list).toMatchObject({ page, total: 103, failed: 52, pageSize: MAIL_PAGE_SIZE });
        for (const { id } of list.items) seen.add(id);
      }
      expect(seen.size).toBe(103);
      expect((await listMails(db, { page: 3 })).items).toHaveLength(3);
      for (const [page, shown] of [
        [99, 3],
        [0, 1],
        [Number.NaN, 1],
      ]) {
        expect((await listMails(db, { page: page! })).page).toBe(shown);
      }
      const failed = await listMails(db, { failedOnly: true, page: 2 });
      expect(failed).toMatchObject({ total: 52, page: 2 });
      expect(failed.items.map(({ state }) => state)).toEqual(['failed', 'failed']);
    });

    describe('sending all failed again', () => {
      const failed = (values: Partial<typeof n.$inferInsert> = {}) =>
        db
          .insert(n)
          .values({ ...WRITTEN, status: 'failed', error: 'auth_failed', ...values })
          .returning({ id: n.id })
          .then(([made]) => made!.id);
      const resends = () =>
        db
          .select()
          .from(n)
          .where(sql`${n.resendOf} is not null`);
      const all = (now?: Date) => resendAllFailed(db, admin, now);

      it('takes every mail once and says what it left out', async () => {
        const user = await account();
        await request(user.email);
        const [reset] = await rows();
        await db.update(n).set({ status: 'failed' }).where(eq(n.id, reset!.id));
        const [inquiry] = await db
          .insert(schema.inquiries)
          .values({
            locale: 'en',
            name: 'Ada Example',
            message: 'Hello',
            clientIp: '203.0.113.50',
            turnstile: 'off',
          })
          .returning({ id: schema.inquiries.id });
        const about = (inquiryId: string) =>
          failed({ kind: 'inquiry_received', params: { inquiryId }, locale: 'zh' });
        const told = await about(inquiry!.id);
        const gone = await about('11111111-1111-4111-8111-111111111111');
        await failed({ kind: 'password_reset', params: { resetId: gone } });
        await failed({ kind: 'test' });
        const plain = await failed({ recipient: 'plain@example.com' });
        // Failed, sent again, failed again: still one mail to send.
        const twice = await failed({ recipient: 'twice@example.com' });
        await failed({ recipient: 'twice@example.com', resendOf: twice });
        const done = await failed();
        await failed({ status: 'sent', resendOf: done });
        await failed({ status: 'sent' });

        expect(await all()).toEqual({ queued: 4, resent: 1, expired: 2, test: 1 });
        const made = (await resends()).filter(({ status }) => status === 'pending');
        expect(made.map(({ resendOf }) => resendOf).sort()).toEqual(
          [reset!.id, told, plain, twice].sort(),
        );
        expect(made.find(({ resendOf }) => resendOf === told)).toMatchObject({
          kind: 'inquiry_received',
          locale: 'zh',
          params: { inquiryId: inquiry!.id },
          createdBy: admin.id,
          attemptCount: 0,
          queuedAt: null,
        });
        expect((await listAudit(db))[0]).toMatchObject({
          action: 'mail.resend_all',
          details: { queued: 4, resent: 1, expired: 2, test: 1 },
        });

        // Once more finds them on their way, and is nothing to write down.
        const audits = (await listAudit(db)).length;
        expect(await all()).toEqual({ queued: 0, resent: 5, expired: 2, test: 1 });
        expect(await listAudit(db)).toHaveLength(audits);
        await expect(resendMail(db, gone, admin)).rejects.toThrow('inquiry_gone');
        await db.delete(schema.inquiries);
      });

      it('leaves out a reset link that is over by then', async () => {
        const user = await account();
        await request(user.email);
        await db.update(n).set({ status: 'failed' });
        expect(await all(new Date(Date.now() + RESET_TTL_MS + 1000))).toMatchObject({
          queued: 0,
          expired: 1,
        });
        expect(await all()).toMatchObject({ queued: 1, expired: 0 });
      });

      it('sends each once when several click at the same moment', async () => {
        for (let round = 0; round < 5; round++) {
          await db.delete(n);
          const ids: string[] = [];
          for (let index = 0; index < 5; index++) ids.push(await failed());
          const results = await Promise.allSettled([
            all(),
            all(),
            ...ids.map((id) => resendMail(db, id, admin)),
          ]);
          const queued = results.flatMap((result) =>
            result.status === 'fulfilled'
              ? [typeof result.value === 'string' ? 1 : result.value.queued]
              : [],
          );
          expect(queued.reduce((sum, count) => sum + count, 0)).toBe(5);
          expect((await resends()).map(({ resendOf }) => resendOf).sort()).toEqual(ids.sort());
        }
      });

      it('needs SMTP', async () => {
        await failed();
        await clearSmtp(db, admin);
        await expect(all()).rejects.toThrow('not_configured');
        expect(await resends()).toEqual([]);
      });

      it('takes thousands at once, and they let new mails go first', async () => {
        await db.execute(sql`
          insert into notification_log (kind, recipient, locale, params, status)
          select 'password_changed', 'r' || g || '@example.com', 'en', '{}', 'failed'
          from generate_series(1, 20000) g`);
        const started = performance.now();
        expect(await all()).toEqual({ queued: 20_000, resent: 0, expired: 0, test: 0 });
        expect(performance.now() - started).toBeLessThan(10_000);

        const handed: { id: string; priority: number | undefined }[] = [];
        const jobs = {
          send: async (
            _queue: string,
            _data: unknown,
            options: { id: string; priority?: number },
          ) => {
            handed.push({ id: options.id, priority: options.priority });
            return options.id;
          },
        } as unknown as Parameters<typeof relayMails>[1];
        const fresh = await queue('fresh@example.com');
        expect(await relayMails(db, jobs)).toBe(100);
        expect(handed[0]).toEqual({ id: fresh, priority: undefined });
        expect(handed.slice(1).every(({ priority }) => priority === -1)).toBe(true);
      });
    });

    it('keeps the address of a visitor out of what the server said', async () => {
      const [inquiry] = await db
        .insert(schema.inquiries)
        .values({
          locale: 'en',
          name: 'Ada Example',
          message: 'Hello',
          email: 'Ada.Visitor+x@Example.com',
          clientIp: '203.0.113.50',
          turnstile: 'off',
        })
        .returning({ id: schema.inquiries.id });
      const id = await queueMail(db, {
        kind: 'inquiry_received',
        to: 'sales@example.com',
        locale: 'en',
        params: { inquiryId: inquiry!.id },
      });
      smtp.options.reply = (command) =>
        command === 'DATA' ? '550 Reply-To <ada.visitor+x@example.com> is not welcome' : undefined;
      await run(id!);
      const { status, errorDetail } = await row(id!);
      expect(status).toBe('failed');
      expect(errorDetail).toContain('Reply-To <…> is not welcome');
      await db.delete(schema.inquiries);
    });

    it('counts for the system status, leaving out reset mails replaced before they were sent', async () => {
      const user = await account();
      await request(user.email);
      const [replaced] = await rows();
      await request(user.email);
      await run(replaced!.id);
      expect(await row(replaced!.id)).toMatchObject({ status: 'failed', error: 'expired' });
      expect(await mailCounts(db, new Date(0))).toEqual({ sent: 0, failed: 0, pending: 1 });
      const bad = await queue('not an address');
      await run(bad);
      await run(await queue());
      expect(await mailCounts(db, new Date(0))).toEqual({ sent: 1, failed: 1, pending: 1 });
      expect(await mailCounts(db, new Date(Date.now() + MINUTE))).toEqual({
        sent: 0,
        failed: 0,
        pending: 0,
      });
    });

    it('deletes finished mails after 90 days and gives up on lost ones', async () => {
      const [old, recent, lost, waiting] = [
        await queue('old@example.com'),
        await queue('recent@example.com'),
        await queue('lost@example.com'),
        await queue('waiting@example.com'),
      ];
      const ago = (interval: string) => sql`now() - ${interval}::interval`;
      await db
        .update(n)
        .set({ status: 'sent', createdAt: ago('91 days') })
        .where(eq(n.id, old));
      await db
        .update(n)
        .set({ status: 'sent', createdAt: ago('89 days') })
        .where(eq(n.id, recent));
      await db
        .update(n)
        .set({ queuedAt: ago('25 hours') })
        .where(eq(n.id, lost));
      await db
        .update(n)
        .set({ queuedAt: ago('1 hour') })
        .where(eq(n.id, waiting));
      expect(await cleanupMails(db)).toEqual({ deleted: 1, abandoned: 1 });
      const left = new Map((await rows()).map((r) => [r.id, r]));
      expect([...left.keys()].sort()).toEqual([recent, lost, waiting].sort());
      expect(left.get(lost)).toMatchObject({ status: 'failed', error: 'abandoned' });
      expect(left.get(waiting)!.status).toBe('pending');
    });
  });

  describe('password reset', () => {
    it('sets a new password once, ends every session and tells the account', async () => {
      const user = await account();
      const session = await createSession(db, user.id, {}, new Date());
      await request(user.email.toUpperCase());
      const token = await receiveLink(user.email);
      // Opening the link, as mail scanners do, changes nothing.
      for (let i = 0; i < 3; i += 1) {
        expect(await usableReset(db, { token }, new Date())).toMatchObject({ email: user.email });
      }
      await expect(resetPassword(db, { token, password: 'too short', ip: null })).rejects.toThrow(
        'password_too_short',
      );
      expect(await validateSession(db, session.token, new Date())).not.toBeNull();

      expect(await resetPassword(db, { token, password: NEW_PASSWORD, ip: '192.0.2.5' })).toBe(
        true,
      );
      expect(await validateSession(db, session.token, new Date())).toBeNull();
      expect(await login(user.email, OLD_PASSWORD)).toBe('invalid');
      expect(await login(user.email, NEW_PASSWORD)).toBe('ok');
      expect(await usableReset(db, { token }, new Date())).toBeNull();
      expect(await resetPassword(db, { token, password: 'yet another one', ip: null })).toBe(false);
      expect(await login(user.email, NEW_PASSWORD)).toBe('ok');
      const log = await listAudit(db);
      expect(log.slice(0, 2)).toMatchObject([
        { action: 'auth.password_reset', targetId: user.id, ip: '192.0.2.5' },
        { action: 'auth.password_reset_request', targetId: user.id, ip: '192.0.2.1' },
      ]);
      const [notice] = await rows();
      expect(notice).toMatchObject({
        kind: 'password_changed',
        recipient: user.email,
        params: { by: 'reset' },
      });
    });

    it('works once even when the form is sent twice at the same moment', async () => {
      const user = await account();
      await request(user.email);
      const token = await receiveLink(user.email);
      const results = await Promise.all(
        ['first password 1', 'second password 2', 'third password 3'].map((password) =>
          resetPassword(db, { token, password, ip: null }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('works for 30 minutes', async () => {
      const user = await account();
      const start = new Date();
      await request(user.email, start);
      const token = await receiveLink(user.email);
      const before = new Date(start.getTime() + RESET_TTL_MS - 1000);
      const after = new Date(start.getTime() + RESET_TTL_MS + 1);
      expect(RESET_TTL_MS).toBe(30 * MINUTE);
      expect(await usableReset(db, { token }, before)).not.toBeNull();
      expect(await usableReset(db, { token }, after)).toBeNull();
      expect(await resetPassword(db, { token, password: NEW_PASSWORD, ip: null, now: after })).toBe(
        false,
      );
      expect(await login(user.email, OLD_PASSWORD)).toBe('ok');
    });

    it('does not send a link that is over, nor resend it', async () => {
      const user = await account();
      await request(user.email);
      const [mail] = await rows();
      smtp.options.reply = () => 'drop';
      await expect(run(mail!.id)).rejects.toThrow();
      smtp.options.reply = undefined;
      const late = new Date(Date.now() + RESET_TTL_MS + 1000);
      await run(mail!.id, 3, { now: () => late });
      expect(await row(mail!.id)).toMatchObject({ status: 'failed', error: 'expired' });
      expect(smtp.mails).toHaveLength(0);
      await expect(resendMail(db, mail!.id, admin, late)).rejects.toThrow('expired');
      // While the link still works the mail can go out again.
      const again = await resendMail(db, mail!.id, admin);
      await run(again);
      expect(smtp.mails).toHaveLength(1);
    });

    it('only the newest link works', async () => {
      const user = await account();
      await request(user.email);
      const first = await receiveLink(user.email);
      await request(user.email);
      const second = await receiveLink(user.email);
      expect(second).not.toBe(first);
      expect(await usableReset(db, { token: first }, new Date())).toBeNull();
      expect(await usableReset(db, { token: second }, new Date())).not.toBeNull();
    });

    it('any other change of the password or switching the account off ends the link', async () => {
      const user = await account();
      await request(user.email);
      const first = await receiveLink(user.email);
      await setPassword(db, user.id, NEW_PASSWORD, { by: 'admin' });
      expect(await usableReset(db, { token: first }, new Date())).toBeNull();

      await request(user.email);
      const second = await receiveLink(user.email);
      await setUserDisabled(db, admin.id, user.id, true);
      expect(await resetPassword(db, { token: second, password: OLD_PASSWORD, ip: null })).toBe(
        false,
      );
      // Switched on again, the old link stays dead.
      await setUserDisabled(db, admin.id, user.id, false);
      expect(await usableReset(db, { token: second }, new Date())).toBeNull();
    });

    it('sends nothing for unknown and disabled accounts and says so to nobody', async () => {
      const user = await account();
      await setUserDisabled(db, admin.id, user.id, true);
      const audits = (await listAudit(db)).length;
      expect(await request(user.email)).toBeUndefined();
      expect(await request('nobody@example.com')).toBeUndefined();
      expect(await request('')).toBeUndefined();
      expect(await rows()).toHaveLength(0);
      expect(await db.select().from(schema.passwordResets)).toHaveLength(0);
      expect(await listAudit(db)).toHaveLength(audits);
    });

    it('takes the same time with and without an account', async () => {
      const user = await account();
      const time = async (email: string) => {
        const start = performance.now();
        await requestPasswordReset(db, { email, ip: null, key: resetKey, minimumMs: 1000 });
        return performance.now() - start;
      };
      const times = [await time(user.email), await time('nobody@example.com')];
      // Both end with the timer; the work before it does not show.
      for (const ms of times) {
        expect(ms).toBeGreaterThanOrEqual(995);
        expect(ms).toBeLessThan(1500);
      }
    });

    it('sends at most 3 mails an hour to an account, also at the same moment', async () => {
      const user = await account();
      const now = new Date();
      await Promise.all(Array.from({ length: 6 }, () => request(user.email, now)));
      expect(await rows()).toHaveLength(RESET_LIMIT);
      expect(RESET_LIMIT).toBe(3);
      // The newest of them still works: asking too often does not take the link away.
      const usable = await db
        .select()
        .from(schema.passwordResets)
        .where(sql`${schema.passwordResets.invalidatedAt} is null`);
      expect(usable).toHaveLength(1);
      await request(user.email, new Date(now.getTime() + 61 * MINUTE));
      expect(await rows()).toHaveLength(RESET_LIMIT + 1);
      // Another account has its own limit.
      const other = await account();
      await request(other.email, now);
      expect(await rows()).toHaveLength(RESET_LIMIT + 2);
    });

    it('keeps the token and the link out of the database', async () => {
      const user = await account();
      await request(user.email);
      const token = await receiveLink(user.email);
      const [reset] = await db.select().from(schema.passwordResets);
      expect(reset!.tokenHash).toBe(sha256Hex(token));
      expect(resetToken(reset!.id, resetKey)).toBe(token);
      // Whoever reads the database but does not have APP_SECRET cannot work it out.
      expect(resetToken(reset!.id, randomBytes(32))).not.toBe(token);
      const dump = JSON.stringify([
        await rows(),
        await db.select().from(schema.passwordResets),
        await listAudit(db),
      ]);
      expect(dump).not.toContain(token);
      expect(dump).not.toContain('reset-password?');
    });

    it('keeps the token out of the log when a mail server repeats the message', async () => {
      const user = await account();
      await request(user.email);
      const [mail] = await rows();
      const [reset] = await db.select().from(schema.passwordResets);
      const token = resetToken(reset!.id, resetKey);
      smtp.options.reply = (command) =>
        command === 'MESSAGE' ? `554 refused https://cms.example.com/x?token=${token}` : undefined;
      await run(mail!.id);
      expect((await row(mail!.id)).errorDetail).toBe(
        '554 refused https://cms.example.com/x?token=…',
      );
    });

    it('does not get around two-step verification', async () => {
      const user = await account();
      const now = new Date();
      const secret = await beginTotp(db, user.id, key);
      const step = Math.floor(now.getTime() / 30_000);
      await confirmTotp(db, user.id, totpCode(secret, step - 1), key, now);
      // The first step was passed with the old password; then the password is reset.
      const passed = new Date();
      expect(await login(user.email, OLD_PASSWORD)).toBe('totp');
      // Too many wrong codes lock the account.
      for (let i = 0; i < 5; i += 1) {
        await checkTotpLogin(db, user.id, '000000', now, key, passed);
      }
      await request(user.email);
      const token = await receiveLink(user.email);
      expect(await resetPassword(db, { token, password: NEW_PASSWORD, ip: null })).toBe(true);
      // Still locked: the mailbox alone does not allow more guesses.
      expect(await login(user.email, NEW_PASSWORD)).toBe('locked');
      await db.update(schema.users).set({ lockedUntil: null }).where(eq(schema.users.id, user.id));
      // The code is still asked for, and the old first step no longer counts.
      expect(await login(user.email, NEW_PASSWORD)).toBe('totp');
      const code = totpCode(secret, step);
      expect(await checkTotpLogin(db, user.id, code, now, key, passed)).toEqual({
        kind: 'expired',
      });
      expect(await checkTotpLogin(db, user.id, code, now, key, new Date())).toMatchObject({
        kind: 'ok',
      });
    });

    it('lifts a lock without two-step verification, as a new password ends the guessing', async () => {
      const user = await account();
      for (let i = 0; i < 5; i += 1) await login(user.email, 'a wrong password');
      expect(await login(user.email, OLD_PASSWORD)).toBe('locked');
      await request(user.email);
      const token = await receiveLink(user.email);
      await resetPassword(db, { token, password: NEW_PASSWORD, ip: null });
      expect(await login(user.email, NEW_PASSWORD)).toBe('ok');
    });

    it('writes no link without SMTP and keeps the one sent before', async () => {
      const user = await account();
      await request(user.email);
      const token = await receiveLink(user.email);
      await clearSmtp(db, admin);
      await request(user.email);
      expect(await usableReset(db, { token }, new Date())).not.toBeNull();
      await setPassword(db, user.id, NEW_PASSWORD, { by: 'admin' });
      expect(await rows()).toHaveLength(1);
    });

    it('deletes rows after a day', async () => {
      const user = await account();
      await request(user.email, new Date(Date.now() - 25 * 60 * MINUTE));
      await request(user.email);
      expect(await cleanupResets(db)).toBe(1);
      expect(await db.select().from(schema.passwordResets)).toHaveLength(1);
    });
  });

  it('notices say who changed the password', async () => {
    const user = await account('zh');
    for (const by of ['admin', 'self'] as const) {
      await setPassword(db, user.id, NEW_PASSWORD, { by });
      await run((await rows())[0]!.id);
    }
    expect(smtp.mails[0]!.text).toContain('管理员为 cms.example.com 的账号');
    expect(smtp.mails[1]!.text).toContain(`cms.example.com 的账号 ${user.email} 修改了密码`);
  });
});
