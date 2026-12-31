// Chapter 11, "询盘" and chapter 15, the Inquiry API (docs/adr/0044): from the form definition over
// `POST /api/inquiry/v1/inquiries` — called through the published SDK — to the list, the export
// and the deletion. Turnstile is a local stand-in; nothing leaves the machine. Integration
// test: needs a PostgreSQL server (TEST_DATABASE_URL).
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createInquiryClient, type InquiryRequest } from '@bluepax/cms-client';
import { inquiryReceiptSchema, siteSchema, type Site } from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import {
  configFromPreset,
  parseConfigYaml,
  stringifyConfig,
  type InquiryCustomField,
} from '@bluepax/presets';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listAudit } from '../../audit.ts';
import { handleDeliveryRequest } from '../../delivery/http.ts';
import { handleInquiryRequest, InquiryLimiters } from '../../inquiry/http.ts';
import { exportInstanceConfig, initializeInstance, instanceSettings } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { previewSecret, rotateFormKey } from '../api/frontend.ts';
import { issueDeliveryToken } from '../api/tokens.ts';
import { saveLanguages } from '../site/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import { createUser } from '../users/accounts.ts';
import {
  businessTypesStamp,
  createField,
  deleteField,
  moveField,
  readTurnstile,
  saveBusinessTypes,
  saveFormSettings,
  saveTurnstile,
  updateField,
  type BusinessTypeInput,
} from './definitions.ts';
import { csvCell, exportCsv } from './export.ts';
import {
  addNote,
  assignees,
  cleanupHoneypot,
  deleteInquiry,
  exportRows,
  getInquiry,
  inquiryFilter,
  inquiryStats,
  listInquiries,
  updateInquiry,
} from './inquiries.ts';
import { TURNSTILE_KEY } from './turnstile.ts';
import { fieldValues } from './values.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';
const KEY = Buffer.alloc(32, 7);
const DAY = 24 * 60 * 60 * 1000;
/** The columns of an inquiry that have no default. */
const BLANK = {
  locale: 'en',
  name: 'Ada Example',
  message: 'Hello',
  email: 'ada@example.com',
  clientIp: '203.0.113.50',
  turnstile: 'off' as const,
};

describe.skipIf(!baseUrl)('inquiries module', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string };
  let token: string;
  let formKey: string;
  let limiters: InquiryLimiters;
  let cloudflare: Server;
  let endpoint: string;
  /** What the stand-in answers, and what it was asked. */
  let verdict: { status: number; body: string };
  let asked: { secret: string; response: string; remoteip: string }[];
  let now: Date | undefined;

  const field = (input: Partial<InquiryCustomField> & { key: string }): InquiryCustomField => ({
    type: 'text',
    label: { en: input.key },
    hint: {},
    required: false,
    enabled: true,
    options: [],
    min: null,
    max: null,
    integer: false,
    businessTypes: [],
    ...input,
  });
  const TYPES: BusinessTypeInput[] = [
    { key: 'parts', name: { en: 'Parts', 'zh-CN': '配件' }, enabled: true },
    { key: 'service', name: { en: 'Service' }, enabled: true },
  ];

  async function refused(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    const { fields, reason, details } = error as InvalidInputError;
    return { fields, reason, details };
  }

  const handle = (request: Request) =>
    handleInquiryRequest(request, {
      db,
      registry,
      origin: CMS,
      clientIp: '198.51.100.1',
      turnstile: { key: KEY, endpoint },
      limiters,
      ...(now && { now }),
    });

  async function site(locale = 'en'): Promise<Site> {
    const response = await handleDeliveryRequest(
      new Request(`${CMS}/api/delivery/v1/site?locale=${locale}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      {
        db,
        storage: {} as never,
        registry,
        origin: CMS,
        clientIp: '203.0.113.9',
        previewSecret: () => previewSecret(db, KEY),
      },
    );
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    const parsed = siteSchema.parse(body);
    expect(parsed, 'the response has fields the contract does not describe').toEqual(body);
    return parsed;
  }

  const client = (key = formKey) =>
    createInquiryClient({
      baseUrl: CMS,
      formKey: key,
      fetch: (input, init) => handle(new Request(input as string, init)),
    });

  async function inquiry(change: Partial<InquiryRequest> = {}): Promise<InquiryRequest> {
    const form = (await site()).inquiryForm!;
    return {
      formVersion: form.version,
      locale: 'en',
      sourceUrl: 'https://www.example.com/contact?utm_source=x#form',
      ...change,
      values: {
        name: 'Ada Example',
        message: 'Please send a quote.',
        email: 'ada@example.com',
        fields: {},
        ...change.values,
      },
    };
  }
  const visitor = { ip: '203.0.113.50', userAgent: 'Example Browser/1.0' };

  async function submit(change: Partial<InquiryRequest> = {}, from = visitor): Promise<string> {
    const result = await client().submit(await inquiry(change), from);
    if (result.status !== 'received') throw new Error(JSON.stringify(result));
    return result.inquiry.id;
  }
  const row = async (id: string) =>
    (await db.select().from(schema.inquiries).where(eq(schema.inquiries.id, id)))[0]!;
  const all = () => inquiryFilter(new URLSearchParams('status=all'));
  const audits = async (action: string) =>
    (await listAudit(db, { limit: 200 })).filter((entry) => entry.action === action);

  beforeAll(async () => {
    cloudflare = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += String(chunk)));
      request.on('end', () => {
        asked.push(JSON.parse(body) as (typeof asked)[number]);
        response.writeHead(verdict.status, { 'Content-Type': 'application/json' });
        response.end(verdict.body);
      });
    });
    await new Promise<void>((resolve) => cloudflare.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(cloudflare.address() as AddressInfo).port}/siteverify`;

    pool = createPool(await freshTestDatabase(baseUrl!, 'inquiries'), 6);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Corp',
        contentLanguages: ['en', 'zh-CN'],
        primaryLanguage: 'en',
        adminLocale: 'en',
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
    token = (await issueDeliveryToken(db, { name: 'frontend', scopes: ['delivery:read'] }, actor))
      .token;
    formKey = await rotateFormKey(db, actor);
  });

  afterAll(async () => {
    await pool?.end();
    await new Promise((resolve) => cloudflare.close(resolve));
  });

  beforeEach(async () => {
    limiters = new InquiryLimiters();
    asked = [];
    verdict = { status: 200, body: JSON.stringify({ success: true }) };
    now = undefined;
    await db.delete(schema.inquiries);
    const { inquiries } = await instanceSettings(db);
    for (const entry of inquiries.fields) await deleteField(db, entry.key, actor);
    await saveBusinessTypes(db, [], actor);
    await saveTurnstile(db, { siteKey: '', secret: '' }, KEY, actor);
  });

  describe('form key', () => {
    it('is stored as a hash only, and the old one stops at once', async () => {
      const first = formKey;
      const [stored] = await db.select().from(schema.frontends);
      expect(JSON.stringify(stored)).not.toContain(first);
      expect(first).toMatch(/^bpxf_/);
      formKey = await rotateFormKey(db, actor);
      await expect(client(first).submit(await inquiry(), visitor)).rejects.toMatchObject({
        status: 401,
        code: 'invalid_token',
      });
      await submit();
      expect((await audits('api.form_key_rotate')).length).toBeGreaterThan(1);
      expect(JSON.stringify(await audits('api.form_key_rotate'))).not.toContain('bpxf_');
    });

    it('is required before anything else is read, and no Delivery Token replaces it', async () => {
      const body = JSON.stringify(await inquiry());
      const post = (headers: Record<string, string>) =>
        handle(new Request(`${CMS}/api/inquiry/v1/inquiries`, { method: 'POST', headers, body }));
      const without = await post({ 'X-BluePax-Client-IP': '203.0.113.1' });
      expect(without.status).toBe(401);
      expect(without.headers.get('www-authenticate')).toBe('Bearer');
      expect((await post({ authorization: `Bearer ${token}` })).status).toBe(401);
      expect(await db.$count(schema.inquiries)).toBe(0);
      // Guessing is limited by who connects, whatever the headers claim.
      for (let n = 0; n < 60; n++) {
        await post({ authorization: 'Bearer bpxf_x', 'X-BluePax-Client-IP': `203.0.113.${n}` });
      }
      const limited = await post({ authorization: 'Bearer bpxf_x' });
      expect(limited.status).toBe(429);
      // The real frontend behind the same address still gets through.
      await submit();
    });
  });

  describe('submitting', () => {
    it('stores what the visitor sent, with where it came from', async () => {
      await saveBusinessTypes(db, TYPES, actor);
      await createField(db, field({ key: 'amount', type: 'number', integer: true }), actor);
      const id = await submit({
        locale: 'zh-cn',
        values: {
          name: ' Ada Example ',
          company: 'Example Ltd',
          phone: '+1 555 010 0100',
          country: 'DE',
          businessType: 'parts',
          fields: { amount: 7 },
        },
        attribution: {
          utm: { source: 'newsletter', campaign: 'spring' },
          clickIds: { gclid: 'abc', fbclid: '' },
          landingUrl: 'https://www.example.com/?utm_source=newsletter',
          referrerDomain: 'search.example',
        },
        officeId: '11111111-1111-4111-8111-111111111111',
        catalogItemId: 'not an id',
      });
      expect(await row(id)).toMatchObject({
        status: 'new',
        locale: 'zh-CN',
        name: 'Ada Example',
        message: 'Please send a quote.',
        email: 'ada@example.com',
        company: 'Example Ltd',
        country: 'DE',
        businessType: 'parts',
        fields: { amount: 7 },
        sourceUrl: 'https://www.example.com/contact?utm_source=x#form',
        utmSource: 'newsletter',
        utmMedium: '',
        utmCampaign: 'spring',
        clickIds: { gclid: 'abc' },
        landingUrl: 'https://www.example.com/?utm_source=newsletter',
        referrerDomain: 'search.example',
        clientIp: '203.0.113.50',
        userAgent: 'Example Browser/1.0',
        turnstile: 'off',
        // Asked for, but there is no such office: the inquiry is taken all the same.
        officeId: '11111111-1111-4111-8111-111111111111',
        office: null,
        catalogItemId: null,
        honeypotAt: null,
        assigneeId: null,
      });
    });

    it('answers 201 as the contract says, uncached', async () => {
      const response = await handle(
        new Request(`${CMS}/api/inquiry/v1/inquiries`, {
          method: 'POST',
          headers: { authorization: `Bearer ${formKey}`, 'X-BluePax-Client-IP': '2001:db8::1' },
          body: JSON.stringify(await inquiry()),
        }),
      );
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body: unknown = await response.json();
      expect(inquiryReceiptSchema.strict().parse(body)).toEqual(body);
    });

    it('names each wrong field, and stores nothing', async () => {
      await createField(db, field({ key: 'po', required: true, min: 3 }), actor);
      const result = await client().submit(
        await inquiry({ values: { name: '', email: 'nope', fields: { po: 'a', other: 'b' } } }),
        visitor,
      );
      expect(result).toMatchObject({ status: 'invalid' });
      expect(result.status === 'invalid' && result.errors).toEqual([
        { field: 'name', code: 'required' },
        { field: 'email', code: 'format' },
        { field: 'fields.po', code: 'too_short', limit: 3 },
        { field: 'fields.other', code: 'not_allowed' },
      ]);
      expect(await db.$count(schema.inquiries)).toBe(0);
    });

    it('refuses a form that has changed since', async () => {
      const old = await inquiry();
      await createField(db, field({ key: 'po' }), actor);
      expect(await client().submit(old, visitor)).toEqual({ status: 'outdated' });
      await submit();
    });

    it('refuses what is not a submission', async () => {
      const post = async (body: string, headers: Record<string, string> = {}) => {
        const response = await handle(
          new Request(`${CMS}/api/inquiry/v1/inquiries`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${formKey}`,
              'X-BluePax-Client-IP': '203.0.113.60',
              ...headers,
            },
            body,
          }),
        );
        const { error } = (await response.json()) as { error: { code: string } };
        return [response.status, error.code];
      };
      const good = JSON.stringify(await inquiry());
      expect(await post('{')).toEqual([400, 'invalid_body']);
      expect(await post('[]')).toEqual([400, 'invalid_body']);
      expect(await post('{"formVersion":"x","locale":"en"}')).toEqual([400, 'invalid_body']);
      expect(await post(good.replace('Ada', 'A\\u0000'))).toEqual([400, 'invalid_body']);
      expect(await post(good.replace('"locale":"en"', '"locale":"fr"'))).toEqual([
        400,
        'invalid_locale',
      ]);
      expect(await post(' '.repeat(256 * 1024 + 1))).toEqual([413, 'payload_too_large']);
      for (const ip of ['', 'localhost', '203.0.113.1, 203.0.113.2', 'fe80::1%eth0']) {
        expect(await post(good, { 'X-BluePax-Client-IP': ip }), ip).toEqual([
          400,
          'client_ip_required',
        ]);
      }
      expect(await post(good, { origin: 'https://www.example.com' })).toEqual([
        403,
        'origin_not_allowed',
      ]);
      expect(await db.$count(schema.inquiries)).toBe(0);
    });

    it('never logs what a visitor wrote when storing fails', async () => {
      const body = await inquiry({ values: { name: 'Secret Visitor' } });
      const lines: string[] = [];
      const spies = (['log', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' '))),
      );
      await db.execute(sql`alter table inquiries rename to inquiries_away`);
      try {
        await expect(client().submit(body, visitor)).rejects.toMatchObject({ status: 500 });
      } finally {
        await db.execute(sql`alter table inquiries_away rename to inquiries`);
        for (const spy of spies) spy.mockRestore();
      }
      expect(lines.join('\n')).toContain('inquiry request failed');
      expect(lines.join('\n')).not.toContain('Secret Visitor');
    });
  });

  describe('texts nobody typed like that', () => {
    const half = '\ud83d';

    it('takes half a character anywhere, and never fails on it', async () => {
      await createField(db, field({ key: 'po' }), actor);
      const id = await submit({
        values: { name: `Ada ${half}`, message: `Hello ${half}`, fields: { po: `A${half}` } },
        sourceUrl: `https://www.example.com/${half}`,
        attribution: {
          utm: { source: `news${half}`, campaign: `${'x'.repeat(299)}😀` },
          clickIds: { gclid: `abc${half}` },
          landingUrl: `https://www.example.com/?q=${half}`,
          referrerDomain: `search${half}.example`,
        },
      });
      expect(await row(id)).toMatchObject({
        name: 'Ada \ufffd',
        message: 'Hello \ufffd',
        fields: { po: 'A\ufffd' },
        utmSource: 'news\ufffd',
        // Cut before the character that does not fit, not in it.
        utmCampaign: 'x'.repeat(299),
        clickIds: { gclid: 'abc\ufffd' },
      });
    });

    it('drops what is wrong about the origin piece by piece, and takes the inquiry', async () => {
      const id = await submit({
        sourceUrl: 7,
        attribution: {
          utm: { source: 5, medium: 'cpc\0', campaign: null },
          clickIds: { gclid: ['x'], msclkid: 'm\0s' },
          landingUrl: {},
          referrerDomain: 'search.example',
        },
      } as never);
      expect(await row(id)).toMatchObject({
        sourceUrl: '',
        utmSource: '',
        utmMedium: 'cpc',
        clickIds: { msclkid: 'ms' },
        landingUrl: '',
        referrerDomain: 'search.example',
      });
      for (const attribution of ['x', [1], { utm: 'x', clickIds: 3 }, null]) {
        limiters = new InquiryLimiters();
        expect((await row(await submit({ attribution } as never))).utmSource).toBe('');
      }
    });

    it('refuses a body nested without end', async () => {
      const deep = `${'['.repeat(50_000)}${']'.repeat(50_000)}`;
      const body = JSON.stringify(await inquiry()).replace('"Ada Example"', deep);
      const response = await handle(
        new Request(`${CMS}/api/inquiry/v1/inquiries`, {
          method: 'POST',
          headers: { authorization: `Bearer ${formKey}`, 'X-BluePax-Client-IP': '203.0.113.60' },
          body,
        }),
      );
      expect(response.status).toBe(400);
    });

    it('needs a digit in a phone number', async () => {
      for (const phone of ['---', '( )', 'ext']) {
        expect(await client().submit(await inquiry({ values: { phone } }), visitor)).toMatchObject({
          status: 'invalid',
          errors: [{ field: 'phone', code: 'format' }],
        });
      }
      expect((await row(await submit({ values: { phone: '(+1) 555 ext. 7' } }))).phone).toBe(
        '(+1) 555 ext. 7',
      );
    });
  });

  describe('the same submission sent again', () => {
    const submissionId = '22222222-2222-4222-8222-222222222222';
    const send = async (change: Partial<InquiryRequest> = {}) => {
      const result = await client().submit(await inquiry({ submissionId, ...change }), visitor);
      if (result.status !== 'received') throw new Error(JSON.stringify(result));
      return result.inquiry;
    };
    const stored = () => db.$count(schema.inquiries);

    it('gets the first answer and is stored once', async () => {
      const first = await send();
      expect(await send()).toEqual(first);
      // Where it came from is no part of it, nor is the order of the answers.
      const { values, ...rest } = await inquiry({ submissionId, sourceUrl: null });
      const backwards = Object.fromEntries(Object.entries(values).reverse());
      expect(await client().submit({ ...rest, values: backwards }, visitor)).toEqual({
        status: 'received',
        inquiry: first,
      });
      expect(await stored()).toBe(1);
      expect(await row(first.id)).toMatchObject({ sourceUrl: expect.stringContaining('/contact') });
    });

    it('is another inquiry with anything changed, or without a number', async () => {
      const ids = [await send()];
      ids.push(await send({ values: { message: 'Please send two quotes.' } }));
      ids.push(await send({ locale: 'zh-CN' }));
      ids.push(await send({ submissionId: '33333333-3333-4333-8333-333333333333' }));
      ids.push(await send({ submissionId: null }));
      limiters = new InquiryLimiters();
      ids.push(await send({ submissionId: 'not a number' }));
      ids.push(await send({ submissionId: 'not a number' }));
      expect(new Set(ids.map(({ id }) => id)).size).toBe(7);
      expect(await stored()).toBe(7);
    });

    it('is stored once when both come at the same moment', async () => {
      for (let round = 0; round < 5; round++) {
        limiters = new InquiryLimiters();
        await db.delete(schema.inquiries);
        const answers = await Promise.all([send(), send(), send(), send()]);
        expect(new Set(answers.map(({ id }) => id)).size).toBe(1);
        expect(await stored()).toBe(1);
      }
    });

    it('is answered although the form has changed, the limit is reached or the token is used', async () => {
      await saveTurnstile(db, { siteKey: '0x4AAA', secret: 'test-secret' }, KEY, actor);
      const body = await inquiry({ submissionId, turnstileToken: 'once' });
      const first = await client().submit(body, visitor);
      expect(first.status).toBe('received');
      verdict.body = JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] });
      await createField(db, field({ key: 'new', required: true }), actor);
      for (let n = 0; n < 8; n++) expect(await client().submit(body, visitor)).toEqual(first);
      expect(asked).toHaveLength(1);
      // They did not use up the visitor's submissions.
      await saveTurnstile(db, { siteKey: '', secret: '' }, KEY, actor);
      for (let n = 0; n < 4; n++) {
        await submit({ values: { fields: { new: 'x' } } });
      }
    });

    it('never gives the key out with the inquiry list', async () => {
      const { id } = await send();
      expect(JSON.stringify(await listInquiries(db, all(), 'UTC'))).not.toContain(
        (await row(id)).submissionKey!,
      );
    });
  });

  describe('limit', () => {
    it('counts per visitor, not per frontend server', async () => {
      now = new Date('2027-01-05T10:00:00Z');
      for (let n = 0; n < 5; n++) await submit();
      await expect(client().submit(await inquiry(), visitor)).rejects.toMatchObject({
        status: 429,
        kind: 'rate_limited',
        retryAfter: 600,
      });
      // Everyone else behind the same frontend is not affected.
      await submit({}, { ...visitor, ip: '203.0.113.51' });
      now = new Date('2027-01-05T10:10:01Z');
      await submit();
    });

    it('does not count mistakes, but stops floods of them', async () => {
      const wrong = await inquiry({ values: { email: 'nope' } });
      for (let n = 0; n < 20; n++) await client().submit(wrong, visitor);
      await submit();
      for (let n = 21; n < 50; n++) await client().submit(wrong, visitor);
      await expect(client().submit(wrong, visitor)).rejects.toMatchObject({ status: 429 });
    });

    it('takes an IPv6 network for one visitor, and IPv4 in IPv6 for the same', async () => {
      const from = (ip: string) => ({ ...visitor, ip });
      for (let n = 0; n < 5; n++) await submit({}, from(`2001:db8:1:2::${n + 1}`));
      await expect(
        client().submit(await inquiry(), from('2001:db8:1:2:ffff::9')),
      ).rejects.toMatchObject({ status: 429 });
      await submit({}, from('2001:db8:1:3::1'));
      for (let n = 0; n < 5; n++) await submit({}, from('203.0.113.70'));
      await expect(
        client().submit(await inquiry(), from('::ffff:203.0.113.70')),
      ).rejects.toMatchObject({ status: 429 });
    });

    it('follows the settings at once, and holds when submissions come together', async () => {
      const { inquiries } = await instanceSettings(db);
      await saveFormSettings(
        db,
        { builtIn: inquiries.builtIn, rateLimit: { max: 2, windowMinutes: 60 } },
        actor,
      );
      try {
        const body = await inquiry();
        const results = await Promise.allSettled(
          Array.from({ length: 6 }, () => client().submit(body, visitor)),
        );
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
        expect(await db.$count(schema.inquiries)).toBe(2);
      } finally {
        await saveFormSettings(
          db,
          { builtIn: inquiries.builtIn, rateLimit: inquiries.rateLimit },
          actor,
        );
      }
    });
  });

  describe('honeypot', () => {
    it('answers success, keeps it as spam and deletes it after 30 days', async () => {
      const id = await submit({ honeypot: 'https://spam.example' });
      const trapped = await row(id);
      expect(trapped.status).toBe('spam');
      expect(trapped.honeypotAt).not.toBeNull();
      // Nobody sees it among the inquiries.
      expect((await listInquiries(db, inquiryFilter(new URLSearchParams()), 'UTC')).total).toBe(0);

      const rescued = await submit({ honeypot: 'x' });
      await updateInquiry(db, rescued, { status: 'new', assigneeId: '' }, actor);
      const marked = await submit();
      await updateInquiry(db, marked, { status: 'spam', assigneeId: '' }, actor);
      expect(await cleanupHoneypot(db, new Date(Date.now() + 29 * DAY))).toBe(0);
      expect(await cleanupHoneypot(db, new Date(Date.now() + 31 * DAY))).toBe(1);
      const left = await db.select({ id: schema.inquiries.id }).from(schema.inquiries);
      // What a person marked as spam stays, and so does what a person took out of it.
      expect(left.map((r) => r.id).sort()).toEqual([rescued, marked].sort());
    });
  });

  describe('released from the honeypot', () => {
    const cleanup = () => cleanupHoneypot(db, new Date(Date.now() + 31 * DAY));

    it('is never deleted by itself, also when someone marks it as spam again', async () => {
      const id = await submit({ honeypot: 'x' });
      await updateInquiry(db, id, { status: 'new', assigneeId: '' }, actor);
      const { releasedAt } = await row(id);
      expect(releasedAt).not.toBeNull();
      await updateInquiry(db, id, { status: 'spam', assigneeId: '' }, actor);
      expect(await cleanup()).toBe(0);
      await updateInquiry(db, id, { status: 'done', assigneeId: '' }, actor);
      expect((await row(id)).releasedAt).toEqual(releasedAt);
    });

    it('is kept when the cleanup runs while somebody takes it out', async () => {
      const id = await submit({ honeypot: 'x' });
      const holder = await pool.connect();
      try {
        await holder.query('begin');
        await holder.query(
          `update inquiries set status = 'new', released_at = now() where id = $1`,
          [id],
        );
        const cleaned = cleanup();
        await new Promise((resolve) => setTimeout(resolve, 200));
        await holder.query('commit');
        expect(await cleaned).toBe(0);
      } finally {
        holder.release();
      }
      expect((await row(id)).status).toBe('new');
    });

    it('counts for what was released before the CMS kept track of it', async () => {
      const ago = new Date(Date.now() - 40 * DAY);
      const trapped = async (status: 'spam' | 'done') => {
        const [made] = await db
          .insert(schema.inquiries)
          .values({ ...BLANK, status, honeypotAt: ago, createdAt: ago, updatedAt: ago })
          .returning({ id: schema.inquiries.id });
        return made!.id;
      };
      const untouched = await trapped('spam');
      const kept = await trapped('done');
      const again = await trapped('spam');
      const assigned = await trapped('spam');
      const log = (targetId: string, details: Record<string, unknown>) =>
        db.insert(schema.auditLog).values({
          action: 'inquiries.update',
          targetType: 'inquiry',
          targetId,
          details,
          at: ago,
        });
      await log(again, { status: { from: 'spam', to: 'new' } });
      await log(again, { status: { from: 'new', to: 'spam' } });
      await log(assigned, { assignee: { from: null, to: actor.id } });

      const migration = await readFile(`${migrations}/inquiries/0002_review_fixes.sql`, 'utf8');
      const backfill = migration.split('--> statement-breakpoint').at(-1)!;
      expect(backfill).toContain('UPDATE "inquiries"');
      await pool.query(backfill);
      expect((await row(untouched)).releasedAt).toBeNull();
      expect((await row(assigned)).releasedAt).toBeNull();
      expect((await row(kept)).releasedAt).toEqual(ago);
      expect((await row(again)).releasedAt).toEqual(ago);
      await cleanupHoneypot(db);
      const left = await db.select({ id: schema.inquiries.id }).from(schema.inquiries);
      expect(left.map(({ id }) => id).sort()).toEqual([kept, again].sort());
    });
  });

  describe('Turnstile', () => {
    const on = () => saveTurnstile(db, { siteKey: '0x4AAA', secret: 'test-secret' }, KEY, actor);

    it('is used once both keys are there, and the secret is never given out', async () => {
      expect((await site()).inquiryForm!.turnstileSiteKey).toBeNull();
      expect(
        await refused(saveTurnstile(db, { siteKey: '0x4AAA', secret: '' }, KEY, actor)),
      ).toMatchObject({ fields: ['turnstileSecret'] });
      await on();
      expect((await site()).inquiryForm!.turnstileSiteKey).toBe('0x4AAA');
      expect(await readTurnstile(db)).toEqual({ siteKey: '0x4AAA', hasSecret: true });
      const [stored] = await db
        .select()
        .from(schema.settings)
        .where(eq(schema.settings.key, TURNSTILE_KEY));
      expect(JSON.stringify(stored)).not.toContain('test-secret');
      expect(stringifyConfig(await exportInstanceConfig(db))).not.toContain('secret');
      expect(JSON.stringify(await audits('inquiries.turnstile_update'))).not.toContain(
        'test-secret',
      );
      // An empty secret keeps the stored one.
      await saveTurnstile(db, { siteKey: '0x4BBB', secret: '' }, KEY, actor);
      expect(await readTurnstile(db)).toEqual({ siteKey: '0x4BBB', hasSecret: true });
    });

    it('passes the visitor on, and marks the inquiry', async () => {
      await on();
      const id = await submit({ turnstileToken: 'good' });
      expect(asked).toEqual([
        { secret: 'test-secret', response: 'good', remoteip: '203.0.113.50' },
      ]);
      expect((await row(id)).turnstile).toBe('passed');
    });

    it('refuses without a token and when Cloudflare is sure', async () => {
      await on();
      expect(await client().submit(await inquiry(), visitor)).toEqual({ status: 'unverified' });
      expect(asked).toEqual([]);
      verdict.body = JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] });
      expect(await client().submit(await inquiry({ turnstileToken: 'bad' }), visitor)).toEqual({
        status: 'unverified',
      });
      expect(await db.$count(schema.inquiries)).toBe(0);
    });

    it.each([
      ['an outage', 503, 'no json'],
      ['a wrong secret', 200, '{"success":false,"error-codes":["invalid-input-secret"]}'],
      ['an internal error', 200, '{"success":false,"error-codes":["internal-error"]}'],
      ['nonsense', 200, 'null'],
    ])('takes the inquiry and marks it on %s', async (_name, status, body) => {
      await on();
      verdict = { status, body };
      expect((await row(await submit({ turnstileToken: 'x' }))).turnstile).toBe('unverified');
    });
  });

  describe('definitions', () => {
    it('needs texts in the primary language and unique, well-formed keys', async () => {
      expect(
        await refused(
          saveBusinessTypes(db, [{ key: 'a', name: { 'zh-CN': '甲' }, enabled: true }], actor),
        ),
      ).toMatchObject({ fields: ['businessTypes.0.name.en'] });
      expect(await refused(saveBusinessTypes(db, [TYPES[0]!, TYPES[0]!], actor))).toMatchObject({
        fields: ['businessTypes.1.key'],
      });
      expect(await refused(createField(db, field({ key: 'Bad Key' }), actor))).toMatchObject({
        fields: ['key'],
      });
      expect(
        await refused(createField(db, field({ key: 'size', type: 'select' }), actor)),
      ).toMatchObject({ fields: ['options'] });
      await createField(db, field({ key: 'po' }), actor);
      expect(await refused(createField(db, field({ key: 'po' }), actor))).toMatchObject({
        reason: 'key_taken',
      });
      // The second field's errors carry no index either.
      expect(
        await refused(
          createField(db, field({ key: 'qty', type: 'number', min: 5, max: 1 }), actor),
        ),
      ).toMatchObject({ fields: ['max'] });
    });

    it('keeps at least one way to answer the visitor', async () => {
      const { inquiries } = await instanceSettings(db);
      const builtIn = { ...inquiries.builtIn, email: { enabled: true, required: false } };
      expect(
        await refused(saveFormSettings(db, { builtIn, rateLimit: inquiries.rateLimit }, actor)),
      ).toMatchObject({ fields: ['builtIn.email.required'] });
    });

    it('does not lose a business type somebody else added meanwhile', async () => {
      await saveBusinessTypes(db, TYPES, actor);
      const listed = async () => (await instanceSettings(db)).inquiries.businessTypes;
      const seen = businessTypesStamp(await listed());
      const added = (key: string) => [...TYPES, { key, name: { en: key }, enabled: true }];
      await saveBusinessTypes(db, added('first'), actor, seen);
      expect(await refused(saveBusinessTypes(db, added('second'), actor, seen))).toMatchObject({
        reason: 'changed_since',
      });
      expect((await listed()).map(({ key }) => key)).toEqual(['parts', 'service', 'first']);

      const current = businessTypesStamp(await listed());
      const results = await Promise.allSettled(
        ['third', 'fourth'].map((key) => saveBusinessTypes(db, added(key), actor, current)),
      );
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('does not let go of what is in use, and leaves old values readable', async () => {
      await saveBusinessTypes(db, TYPES, actor);
      const size = field({
        key: 'size',
        type: 'select',
        options: [
          { key: 'small', label: { en: 'Small' }, enabled: true },
          { key: 'large', label: { en: 'Large' }, enabled: true },
        ],
        businessTypes: ['parts'],
      });
      await createField(db, size, actor);
      expect(await refused(saveBusinessTypes(db, [TYPES[1]!], actor))).toMatchObject({
        reason: 'type_in_field',
        details: { keys: ['parts'] },
      });
      const id = await submit({ values: { businessType: 'parts', fields: { size: 'small' } } });

      const without = { ...size, options: [size.options[1]!] };
      expect(await refused(updateField(db, 'size', without, actor))).toMatchObject({
        reason: 'option_in_use',
        details: { keys: ['small'] },
      });
      expect(await refused(deleteField(db, 'size', actor))).toMatchObject({
        reason: 'field_in_use',
      });
      // Switched off instead: no longer in the form, still readable.
      const off = { ...size, enabled: false, businessTypes: [], type: 'text' as const };
      await updateField(db, 'size', { ...off, options: size.options }, actor);
      expect(await refused(saveBusinessTypes(db, [TYPES[1]!], actor))).toMatchObject({
        reason: 'type_in_use',
      });
      await saveBusinessTypes(db, [{ ...TYPES[0]!, enabled: false }, TYPES[1]!], actor);
      const form = (await site()).inquiryForm!;
      expect(form.fields.some((f) => f.name === 'fields.size')).toBe(false);
      expect((await site()).businessTypes.map((t) => t.key)).toEqual(['service']);
      const { inquiries } = await instanceSettings(db);
      // The type cannot be changed behind the form's back.
      expect(inquiries.fields[0]!.type).toBe('select');
      expect(fieldValues(inquiries, (await row(id)).fields, 'en')).toEqual([
        { key: 'size', label: 'size', type: 'select', text: 'Small', retired: true },
      ]);

      // Once the inquiry is gone nothing holds them.
      await deleteInquiry(db, id, actor);
      await deleteField(db, 'size', actor);
      await saveBusinessTypes(db, [], actor);
    });

    it('moves fields, and both of two fields created at once are there', async () => {
      await Promise.all([
        createField(db, field({ key: 'one' }), actor),
        createField(db, field({ key: 'two' }), actor),
      ]);
      const keys = async () => (await instanceSettings(db)).inquiries.fields.map((f) => f.key);
      const [first, second] = await keys();
      expect([first, second].sort()).toEqual(['one', 'two']);
      await moveField(db, second!, 'up', actor);
      expect(await keys()).toEqual([second, first]);
      await moveField(db, second!, 'up', actor);
      expect(await keys()).toEqual([second, first]);
      expect(await refused(moveField(db, 'none', 'up', actor))).toMatchObject({
        fields: ['not_found'],
      });
    });

    it('is exported with the configuration, and loses the texts of a removed language', async () => {
      await saveBusinessTypes(db, TYPES, actor);
      await createField(db, field({ key: 'po', label: { en: 'PO', 'zh-CN': '单号' } }), actor);
      const exported = parseConfigYaml(stringifyConfig(await exportInstanceConfig(db)));
      expect(exported.inquiries).toEqual((await instanceSettings(db)).inquiries);
      const languages = { content: [{ code: 'en' }], primary: 'en', admin: 'en' };
      await saveLanguages(db, languages, actor);
      const { inquiries } = await instanceSettings(db);
      expect(inquiries.businessTypes[0]!.name).toEqual({ en: 'Parts' });
      expect(inquiries.fields[0]!.label).toEqual({ en: 'PO' });
      await saveLanguages(
        db,
        { ...languages, content: [{ code: 'en' }, { code: 'zh-CN' }] },
        actor,
      );
    });
  });

  describe('handling', () => {
    it('sets status and assignee, and audits without the visitor’s data', async () => {
      const id = await submit({ values: { name: 'Private Person' } });
      const [editorRole] = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.key, 'editor'));
      const person = async (email: string, roleId: string) =>
        createUser(db, {
          email,
          displayName: email.split('@')[0]!,
          password: 'a long enough password',
          roleId,
          locale: 'en',
        });
      const editor = await person('editor@example.com', editorRole!.id);
      const [bare] = await db
        .insert(schema.roles)
        .values({ key: 'bare', name: 'Bare' })
        .returning({ id: schema.roles.id });
      const outsider = await person('outsider@example.com', bare!.id);
      expect((await assignees(db)).map((user) => user.name)).toEqual(['Owner', 'editor']);

      await updateInquiry(db, id, { status: 'in_progress', assigneeId: editor }, actor);
      expect(await row(id)).toMatchObject({ status: 'in_progress', assigneeId: editor });
      expect(
        await refused(updateInquiry(db, id, { status: 'done', assigneeId: outsider }, actor)),
      ).toMatchObject({ fields: ['assigneeId'] });
      expect(
        await refused(updateInquiry(db, id, { status: 'open', assigneeId: '' }, actor)),
      ).toMatchObject({ fields: ['status'] });
      await addNote(db, id, ' Called back. ', { ...actor, id: editor });
      expect(await refused(addNote(db, id, '  ', actor))).toMatchObject({ fields: ['note'] });
      expect((await getInquiry(db, id))!.notes).toMatchObject([
        { body: 'Called back.', author: 'editor' },
      ]);

      await deleteInquiry(db, id, actor);
      expect(await getInquiry(db, id)).toBeNull();
      expect(await db.$count(schema.inquiryNotes)).toBe(0);
      expect(await refused(deleteInquiry(db, id, actor))).toMatchObject({ fields: ['not_found'] });
      const log = JSON.stringify(await listAudit(db, { limit: 200 }));
      expect(log).toContain('inquiries.delete');
      expect(log).not.toContain('Private Person');
      expect(await getInquiry(db, 'not-an-id')).toBeNull();
    });

    it('writes only what was changed on the page, and never over somebody else', async () => {
      const [role] = await db.select().from(schema.roles).where(eq(schema.roles.key, 'editor'));
      const colleague = await createUser(db, {
        email: 'colleague@example.com',
        displayName: 'Colleague',
        password: 'a long enough password',
        roleId: role!.id,
        locale: 'en',
      });
      const id = await submit();
      const seen = { status: 'new', assigneeId: '' };
      const save = (change: Partial<typeof seen>) =>
        updateInquiry(db, id, { ...seen, ...change, seen }, actor);
      await save({ assigneeId: colleague });
      // This page was opened before: it changes the status and leaves the assignee alone.
      await save({ status: 'in_progress' });
      expect(await row(id)).toMatchObject({ status: 'in_progress', assigneeId: colleague });

      for (const [change, field] of [
        [{ status: 'done' }, 'status'],
        [{ assigneeId: actor.id }, 'assigneeId'],
      ] as const) {
        expect(await refused(save(change))).toMatchObject({
          fields: [field],
          reason: 'changed_since',
        });
      }
      expect(await row(id)).toMatchObject({ status: 'in_progress', assigneeId: colleague });
      // Both wanted the same: nothing to complain about, and nothing to write down.
      const before = (await audits('inquiries.update')).length;
      await save({ status: 'in_progress' });
      await save({});
      expect((await audits('inquiries.update')).length).toBe(before);

      // At the same moment only one of two gets through.
      const now = { status: 'in_progress', assigneeId: colleague };
      const results = await Promise.allSettled(
        ['done', 'spam'].map((status) =>
          updateInquiry(db, id, { ...now, status, seen: now }, actor),
        ),
      );
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('takes days of a sensible range only', async () => {
      await submit();
      const filter = (query: string) => inquiryFilter(new URLSearchParams(`status=all&${query}`));
      for (const day of ['0000-01-01', '0000-12-31', '1969-12-31', '2026-02-30', 'x']) {
        for (const name of ['from', 'to']) {
          const dated = filter(`${name}=${day}`);
          expect(dated).toMatchObject({ from: '', to: '' });
          expect((await listInquiries(db, dated, 'Asia/Shanghai')).total).toBe(1);
          for await (const rows of exportRows(db, dated, 'Asia/Shanghai')) {
            expect(rows).toHaveLength(1);
          }
        }
      }
      for (const query of ['from=1970-01-01', 'to=9999-12-31']) {
        expect((await listInquiries(db, filter(query), 'Asia/Shanghai')).total).toBe(1);
      }
    });

    it('filters and searches', async () => {
      await saveBusinessTypes(db, TYPES, actor);
      now = new Date('2027-01-05T23:30:00Z');
      const late = await submit({ values: { name: 'Late 100%', businessType: 'parts' } });
      now = new Date('2027-01-06T00:30:00Z');
      const next = await submit({ values: { name: 'Next', company: 'Müller_Co' } });
      const find = async (query: string, zone = 'UTC') =>
        (await listInquiries(db, inquiryFilter(new URLSearchParams(query)), zone)).items.map(
          (item) => item.id,
        );
      expect(await find('')).toEqual([next, late]);
      expect(await find('type=parts')).toEqual([late]);
      expect(await find('q=100%25')).toEqual([late]);
      expect(await find('q=%25')).toEqual([late]);
      expect(await find('q=müller_')).toEqual([next]);
      expect(await find('to=2027-01-05')).toEqual([late]);
      expect(await find('from=2027-01-06')).toEqual([next]);
      // Days are those of the time zone of who looks.
      expect(await find('from=2027-01-06', 'Asia/Singapore')).toEqual([next, late]);
      expect(await find('assignee=none')).toEqual([next, late]);
      expect(await find(`assignee=${actor.id}`)).toEqual([]);
      expect(await find('status=done')).toEqual([]);
      expect(await find('status=nonsense&from=soon&assignee=x')).toEqual([next, late]);
    });

    it('counts where inquiries come from', async () => {
      const utm = (source: string) => ({ attribution: { utm: { source } } });
      await submit(utm('News'));
      await submit(utm('news'));
      await submit({ attribution: { referrerDomain: 'search.example' } });
      await submit({ sourceUrl: 'https://www.example.com/contact?x=2' });
      const spam = await submit({ honeypot: 'x' });
      const stats = await inquiryStats(db, 30);
      expect(stats.total).toBe(4);
      expect(stats.byStatus).toEqual({ new: 4, in_progress: 0, done: 0, spam: 1 });
      expect(stats.bySource).toEqual([
        { key: 'news', n: 2 },
        { key: '', n: 1 },
        { key: 'search.example', n: 1 },
      ]);
      expect(stats.byPage).toEqual([{ key: 'https://www.example.com/contact', n: 4 }]);
      expect((await inquiryStats(db, 7, new Date(Date.now() + 8 * DAY))).total).toBe(0);
      expect((await inquiryStats(db, null, new Date(Date.now() + 999 * DAY))).total).toBe(4);
      await deleteInquiry(db, spam, actor);
    });
  });

  describe('export', () => {
    it('makes no formulas out of what visitors wrote', () => {
      for (const start of ['=', '+', '-', '@', '\t=', ' =', '＝']) {
        expect(csvCell(`${start}1+1`)).toBe(`'${start}1+1`);
      }
      expect(csvCell('=HYPERLINK("https://x.example","y")')).toBe(
        `"'=HYPERLINK(""https://x.example"",""y"")"`,
      );
      expect(csvCell('two\nlines')).toBe('"two\nlines"');
      expect(csvCell('a-b')).toBe('a-b');
      expect(csvCell(-5)).toBe('-5');
    });

    it('holds every matching inquiry, with fields that are no longer in the form', async () => {
      await createField(db, field({ key: 'po', label: { en: 'PO' } }), actor);
      await submit({ values: { name: '=cmd()', fields: { po: 'A-1' } } });
      await updateField(db, 'po', field({ key: 'po', label: { en: 'PO' }, enabled: false }), actor);
      await db
        .update(schema.inquiries)
        .set({ fields: sql`${schema.inquiries.fields} || '{"lost":["x","y"]}'::jsonb` });
      const read = async (technical: boolean) => {
        const { inquiries } = await instanceSettings(db);
        let text = '';
        const options = {
          config: inquiries,
          primary: 'en',
          timeZone: 'Asia/Singapore',
          technical,
          label: (column: string) => column,
        };
        for await (const part of exportCsv(db, all(), options)) text += part;
        return text;
      };
      const csv = await read(true);
      expect(csv.startsWith('﻿id,created (Asia/Singapore),status,')).toBe(true);
      const [header, line] = csv.trimEnd().split('\r\n');
      expect(header!.endsWith('client_ip,user_agent,PO (po),lost')).toBe(true);
      expect(line).toContain(",'=cmd(),");
      expect(line!.endsWith('203.0.113.50,Example Browser/1.0,A-1,"x, y"')).toBe(true);
      // The visitor's address and browser are for admins.
      expect(await read(false)).not.toContain('203.0.113.50');
      await db.delete(schema.inquiries);
    });

    it('reads in batches without losing or repeating any', async () => {
      const at = sql`'2027-01-05T10:00:00.123456Z'::timestamptz`;
      await db.insert(schema.inquiries).values(
        Array.from({ length: 25 }, (_, n) => ({
          locale: 'en',
          name: `V${n}`,
          message: 'x',
          clientIp: '203.0.113.1',
          createdAt: n % 2 ? at : sql`${at} + ${n} * interval '1 microsecond'`,
        })) as never,
      );
      const seen: string[] = [];
      for await (const rows of exportRows(db, all(), 'UTC', 4)) {
        seen.push(...rows.map((r) => r.id));
      }
      const stored = await db
        .select({ id: schema.inquiries.id })
        .from(schema.inquiries)
        .orderBy(asc(schema.inquiries.id));
      expect([...seen].sort()).toEqual(stored.map((r) => r.id));
    });
  });

  it('closes every way in while the module is off, and keeps the data', async () => {
    await saveBusinessTypes(db, TYPES, actor);
    const id = await submit();
    const body = await inquiry();
    await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
    try {
      await expect(client().submit(body, visitor)).rejects.toMatchObject({ status: 404 });
      const document = await handle(new Request(`${CMS}/api/inquiry/v1/openapi.json`));
      expect(document.status).toBe(404);
      expect(await site()).toMatchObject({ businessTypes: [], inquiryForm: null });
    } finally {
      await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
    }
    expect((await site()).businessTypes).toHaveLength(2);
    expect(await row(id)).toBeDefined();
    await submit();
  });
});
