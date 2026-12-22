// Chapter 11, "归属" and "邮件" (docs/adr/0045): which rule an inquiry goes by, who gets the mail and
// what is in it, what the rules keep from being removed, and the default business type of catalog
// types and items. A local mail server stands in; nothing leaves the machine. Integration test:
// needs a PostgreSQL server (TEST_DATABASE_URL) and openssl.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInquiryClient, type InquiryRequest } from '@bluepax/cms-client';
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
  ROUTING_RULES_MAX,
  validateConfig,
  type InstanceConfig,
} from '@bluepax/presets';
import { desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { handleInquiryRequest, InquiryLimiters } from '../../inquiry/http.ts';
import { exportInstanceConfig, initializeInstance, instanceSettings } from '../../instance.ts';
import { runMailJob } from '../../mail/deliver.ts';
import { FakeSmtp } from '../../mail/fake-smtp.ts';
import { inquiryMails } from '../../mail/log.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { rotateFormKey } from '../api/frontend.ts';
import { createCategory } from '../catalog/categories.ts';
import { CatalogError } from '../catalog/errors.ts';
import { createItem, getItem, saveItem, type ItemShared } from '../catalog/items.ts';
import { createType, deleteType, getType, updateType } from '../catalog/types.ts';
import { createEntity, deleteEntity } from '../site/entities.ts';
import { clearSmtp, saveSmtp } from '../site/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import { createUser, setUserDisabled } from '../users/accounts.ts';
import {
  createField,
  deleteField,
  saveBusinessTypes,
  updateField,
  type BusinessTypeInput,
} from './definitions.ts';
import { inquiryForm } from './form.ts';
import { deleteInquiry, updateInquiry } from './inquiries.ts';
import {
  defaultRuleEmpty,
  deleteRule,
  moveRule,
  readRouting,
  saveDefaultRule,
  saveRule,
  type RuleInput,
} from './routing.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const CMS = 'https://cms.example.com';

describe.skipIf(!baseUrl)('inquiry routing', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let actor: { id: string; ip: string };
  let formKey: string;
  let smtp: FakeSmtp;
  let editor: string;
  let otherEditor: string;
  let entityId: string;
  let pumps: string;
  let valves: string;
  let pumpItem: string;
  const key = randomBytes(32);
  const n = schema.notificationLog;
  const ctx = () => ({ db, storage: {} }) as Parameters<typeof createItem>[0];

  const TYPES: BusinessTypeInput[] = [
    { key: 'parts', name: { en: 'Parts', 'zh-CN': '配件' }, enabled: true },
    { key: 'service', name: { en: 'Service' }, enabled: true },
    { key: 'old', name: { en: 'Old' }, enabled: false },
  ];
  const rule = (input: Partial<RuleInput> = {}): RuleInput => ({
    condition: 'business_type',
    fieldKey: '',
    values: ['parts'],
    legalEntityId: null,
    emails: ['parts@example.com'],
    ...input,
  });
  const region = {
    key: 'region',
    type: 'select' as const,
    label: { en: 'Region' },
    hint: {},
    required: false,
    enabled: true,
    options: [
      { key: 'north', label: { en: 'North' }, enabled: true },
      { key: 'south', label: { en: 'South' }, enabled: true },
    ],
    min: null,
    max: null,
    integer: false,
    businessTypes: [],
  };

  async function refused(run: Promise<unknown>) {
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidInputError);
    const { fields, reason, details } = error as InvalidInputError;
    return { fields, reason, details };
  }

  async function submit(change: Partial<InquiryRequest> = {}): Promise<string> {
    const { inquiries } = await instanceSettings(db);
    const client = createInquiryClient({
      baseUrl: CMS,
      formKey,
      fetch: (input, init) =>
        handleInquiryRequest(new Request(input as string, init), {
          db,
          registry,
          origin: CMS,
          clientIp: '198.51.100.1',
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
      { ip: '203.0.113.50', userAgent: 'Example Browser/1.0' },
    );
    if (result.status !== 'received') throw new Error(JSON.stringify(result));
    return result.inquiry.id;
  }
  const row = async (id: string) =>
    (await db.select().from(schema.inquiries).where(eq(schema.inquiries.id, id)))[0]!;
  const told = async (id: string) =>
    (await inquiryMails(db, id)).map((mail) => mail.recipient).sort();
  /** Sends the newest mail to an address and returns what the server got. */
  async function receive(to: string, origin: string | undefined = CMS) {
    const [mail] = await db
      .select({ id: n.id })
      .from(n)
      .where(eq(n.recipient, to))
      .orderBy(desc(n.createdAt))
      .limit(1);
    await runMailJob(
      { db, key, resetKey: key, origin },
      {
        data: { mailId: mail!.id },
        retryCount: 0,
      },
    );
    const [sent] = await db.select().from(n).where(eq(n.id, mail!.id));
    return { log: sent!, mail: smtp.mails.at(-1) };
  }
  const setup = () =>
    saveSmtp(
      db,
      {
        host: 'localhost',
        port: smtpPort,
        security: 'none',
        username: '',
        fromAddress: 'cms@example.com',
      },
      { clear: true },
      key,
      actor,
    );
  let smtpPort: number;

  beforeAll(async () => {
    smtp = new FakeSmtp({});
    smtpPort = await smtp.start();
    pool = createPool(await freshTestDatabase(baseUrl!, 'inquiry_routing'), 6);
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
          locale: 'zh',
        },
      },
    );
    actor = { id: adminId!, ip: '203.0.113.7' };
    const [role] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.key, 'editor'));
    const account = (name: string) =>
      createUser(db, {
        email: `${name}@example.com`,
        displayName: name,
        password: 'a long enough password',
        roleId: role!.id,
        locale: 'en',
      });
    editor = await account('editor');
    otherEditor = await account('other');
    formKey = await rotateFormKey(db, actor);
    entityId = await createEntity(
      db,
      {
        role: {},
        legalName: { en: 'Example Trading Ltd' },
        registrationNumber: '',
        registrationNumberPublic: false,
        taxId: '',
        taxIdPublic: false,
        email: '',
        phone: '',
        sortOrder: 0,
      },
      actor,
    );
    const type = (name: string) =>
      createType(db, { key: name, name: { en: name }, sortOrder: 0, enabled: true }, actor);
    pumps = await type('pumps');
    valves = await type('valves');
    const categoryId = await createCategory(
      db,
      { typeId: pumps, locale: 'en', name: 'Gear pumps', slug: 'gear-pumps' },
      actor,
    );
    pumpItem = await createItem(
      ctx(),
      { locale: 'en', name: 'Pump A', slug: 'pump-a', categoryId },
      actor,
    );
    await saveItem(
      ctx(),
      pumpItem,
      'en',
      { name: 'Pump A', slug: 'pump-a', description: null, applications: [], seo: {} } as never,
      actor,
      { status: 'publish' },
    );
  });

  afterAll(async () => {
    await pool?.end();
    await smtp?.stop();
  });

  beforeEach(async () => {
    await db.delete(schema.inquiries);
    await db.delete(n);
    for (const entry of (await readRouting(db)).rules) await deleteRule(db, entry.id, actor);
    await saveDefaultRule(db, { legalEntityId: null, emails: ['desk@example.com'] }, actor);
    await db.update(schema.catalogTypes).set({ defaultBusinessType: null });
    await db.update(schema.catalogItems).set({ defaultBusinessType: null });
    for (const id of [editor, otherEditor]) await setUserDisabled(db, actor.id, id, false);
    const { inquiries } = await instanceSettings(db);
    for (const entry of inquiries.fields) await deleteField(db, entry.key, actor);
    await saveBusinessTypes(db, TYPES, actor);
    await setup();
  });

  describe('which rule', () => {
    it('names nobody on a new site, and mails the addresses it is given', async () => {
      expect(
        configFromPreset({
          type: 'corporate',
          name: 'Example Corp',
          contentLanguages: ['en'],
          primaryLanguage: 'en',
          adminLocale: 'en',
          frontendBaseUrl: 'https://www.example.com',
        }).inquiryRouting,
      ).toEqual({ rules: [], default: { emails: [] } });
      const id = await submit();
      expect(await told(id)).toEqual(['desk@example.com']);
      expect((await db.select().from(n))[0]).toMatchObject({
        kind: 'inquiry_received',
        locale: 'en',
        params: { inquiryId: id },
      });
      expect(await row(id)).toMatchObject({ legalEntityId: null, legalEntity: null });
    });

    it('takes the first that matches, in their order', async () => {
      const first = await saveRule(db, null, rule({ legalEntityId: entityId }), actor);
      await saveRule(
        db,
        null,
        rule({ values: ['parts', 'service'], emails: ['both@example.com'] }),
        actor,
      );
      const parts = await submit({ values: { businessType: 'parts' } as never });
      expect(await told(parts)).toEqual(['parts@example.com']);
      expect(await row(parts)).toMatchObject({
        legalEntityId: entityId,
        legalEntity: { name: 'Example Trading Ltd' },
      });
      expect(await told(await submit())).toEqual(['both@example.com']);

      await moveRule(db, first, 'down', actor);
      expect(await told(await submit({ values: { businessType: 'parts' } as never }))).toEqual([
        'both@example.com',
      ]);
    });

    it('looks at the type of the catalog item and at single-choice fields', async () => {
      await createField(db, region, actor);
      await saveRule(
        db,
        null,
        rule({ condition: 'catalog_type', values: [pumps], emails: ['pumps@example.com'] }),
        actor,
      );
      await saveRule(
        db,
        null,
        rule({
          condition: 'field',
          fieldKey: 'region',
          values: ['north'],
          emails: ['north@example.com'],
        }),
        actor,
      );
      expect(await told(await submit({ catalogItemId: pumpItem }))).toEqual(['pumps@example.com']);
      const fields = (value: string) => ({ values: { fields: { region: value } } as never });
      expect(await told(await submit(fields('north')))).toEqual(['north@example.com']);
      expect(await told(await submit(fields('south')))).toEqual(['desk@example.com']);
    });

    it('mails each address once, whatever becomes of an account with it', async () => {
      const emails = ['Editor@example.com', 'desk@example.com', 'editor@example.com'];
      await saveRule(db, null, rule({ values: ['service'], emails }), actor);
      await setUserDisabled(db, actor.id, editor, true);
      const id = await submit();
      expect(await told(id)).toEqual(['Editor@example.com', 'desk@example.com']);
      // Not in the language of the account: the address has nothing to do with it.
      const locales = await db.select({ locale: n.locale }).from(n);
      expect(new Set(locales.map(({ locale }) => locale))).toEqual(new Set(['en']));
    });

    it('tells nobody when the default rule is empty, about spam, or without SMTP', async () => {
      const nobody = { legalEntityId: entityId, emails: [] };
      await saveDefaultRule(db, nobody, actor);
      expect(await defaultRuleEmpty(db)).toBe(true);
      const kept = await submit();
      expect(await told(kept)).toEqual([]);
      expect((await row(kept)).legalEntityId).toBe(entityId);

      await saveDefaultRule(db, { ...nobody, emails: ['desk@example.com'] }, actor);
      expect(await defaultRuleEmpty(db)).toBe(false);
      const spam = await submit({ honeypot: 'x' });
      expect(await told(spam)).toEqual([]);
      expect(await row(spam)).toMatchObject({ status: 'spam', legalEntityId: null });

      await clearSmtp(db, actor);
      const unsent = await submit();
      expect(await told(unsent)).toEqual([]);
      expect((await row(unsent)).status).toBe('new');
    });
  });

  describe('mail', () => {
    it('has everything the visitor wrote, and answers go to the visitor', async () => {
      await createField(db, region, actor);
      await saveDefaultRule(db, { legalEntityId: entityId, emails: ['desk@example.com'] }, actor);
      const id = await submit({
        catalogItemId: pumpItem,
        values: {
          name: 'Ada <b>Example</b>',
          company: 'Example Works',
          email: 'ada@example.com',
          phone: '+1 555 0100',
          country: 'DE',
          businessType: 'parts',
          message: 'Line one\nLine two <script>',
          fields: { region: 'north' },
        } as never,
      });
      const { log, mail } = await receive('desk@example.com');
      expect(log.status).toBe('sent');
      for (const part of [
        'Ada <b>Example</b>',
        'Example Works',
        '+1 555 0100',
        'Germany',
        'Parts',
        'Line one',
        'Line two <script>',
        'North',
        'Pump A',
        'Example Trading Ltd',
        'https://www.example.com/contact',
        `${CMS}/inquiries/${id}`,
      ]) {
        expect(mail!.text).toContain(part);
      }
      expect(mail!.html).not.toContain('<script>');
      expect(mail!.html).not.toContain('<b>Example</b>');
      // For admins only, on the inquiry's page.
      expect(mail!.text).not.toContain('203.0.113.50');
      expect(mail!.headers.get('reply-to')).toContain('ada@example.com');
      expect(mail!.text).not.toContain('do not reply');
    });

    it('is not sent any more once the inquiry is deleted', async () => {
      const id = await submit();
      await deleteInquiry(db, id, actor);
      const before = smtp.mails.length;
      expect((await receive('desk@example.com')).log).toMatchObject({
        status: 'failed',
        error: 'expired',
      });
      expect(smtp.mails.length).toBe(before);
    });

    it('goes to whoever the inquiry is newly assigned to by someone else', async () => {
      const id = await submit();
      const assign = (assigneeId: string, by = actor) =>
        updateInquiry(db, id, { status: 'in_progress', assigneeId }, by);
      const assigned = async () =>
        (await inquiryMails(db, id))
          .filter((mail) => mail.kind === 'inquiry_assigned')
          .map((mail) => mail.recipient);
      await assign(editor, { id: editor, ip: '' });
      expect(await assigned()).toEqual([]);
      await assign(otherEditor);
      await assign(otherEditor);
      expect(await assigned()).toEqual(['other@example.com']);
      expect((await receive('other@example.com')).mail!.text).toContain('Owner');
      await assign('');
      expect(await assigned()).toEqual(['other@example.com']);
    });
  });

  describe('an inquiry the honeypot stopped', () => {
    const kinds = async (id: string) =>
      (await inquiryMails(db, id)).map((mail) => `${mail.kind} ${mail.recipient}`).sort();
    const set = (id: string, status: string, assigneeId = '') =>
      updateInquiry(db, id, { status, assigneeId }, actor);

    it('goes by the rules once it is taken out of the spam, and is told about once', async () => {
      await saveRule(
        db,
        null,
        rule({ condition: 'catalog_type', values: [pumps], legalEntityId: entityId }),
        actor,
      );
      const id = await submit({ honeypot: 'x', catalogItemId: pumpItem });
      await set(id, 'spam', editor);
      expect(await kinds(id)).toEqual(['inquiry_assigned editor@example.com']);
      await set(id, 'in_progress', editor);
      const told = ['inquiry_assigned editor@example.com', 'inquiry_received parts@example.com'];
      expect(await kinds(id)).toEqual(told);
      expect(await row(id)).toMatchObject({
        legalEntityId: entityId,
        legalEntity: { name: 'Example Trading Ltd' },
      });
      const released = (await listAudit(db, { limit: 1 }))[0]!;
      expect(released.details).toMatchObject({ released: true });

      await set(id, 'spam', editor);
      await set(id, 'new', editor);
      expect(await kinds(id)).toEqual(told);
    });

    it('is told about once when two take it out together', async () => {
      for (let round = 0; round < 5; round++) {
        const id = await submit({ honeypot: 'x' });
        const seen = { status: 'spam', assigneeId: '' };
        const results = await Promise.allSettled(
          ['new', 'in_progress'].map((status) =>
            updateInquiry(db, id, { ...seen, status, seen }, actor),
          ),
        );
        expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await kinds(id)).toEqual(['inquiry_received desk@example.com']);
      }
    });

    it('sends one mail to whoever it is assigned to in the same step', async () => {
      await saveRule(
        db,
        null,
        rule({ values: ['service'], emails: ['EDITOR@example.com', 'sales@example.com'] }),
        actor,
      );
      const id = await submit({ honeypot: 'x' });
      await set(id, 'new', editor);
      expect(await kinds(id)).toEqual([
        'inquiry_assigned editor@example.com',
        'inquiry_received sales@example.com',
      ]);
    });

    it('changes nothing when the mails cannot be queued', async () => {
      const id = await submit({ honeypot: 'x' });
      await db.execute(sql`alter table notification_log rename to notification_log_away`);
      try {
        await expect(set(id, 'new')).rejects.toThrow();
      } finally {
        await db.execute(sql`alter table notification_log_away rename to notification_log`);
      }
      expect(await row(id)).toMatchObject({ status: 'spam', releasedAt: null });
      await set(id, 'new');
      expect(await kinds(id)).toEqual(['inquiry_received desk@example.com']);
    });

    it('is no different from others when a person marked it', async () => {
      const id = await submit();
      await set(id, 'spam');
      await set(id, 'new');
      expect(await kinds(id)).toEqual(['inquiry_received desk@example.com']);
    });
  });

  it('tells about an inquiry sent twice once', async () => {
    const twice = { submissionId: '22222222-2222-4222-8222-222222222222' };
    const ids = await Promise.all([submit(twice), submit(twice), submit(twice)]);
    expect(new Set(ids).size).toBe(1);
    expect(await told(ids[0]!)).toEqual(['desk@example.com']);
  });

  describe('rules', () => {
    it('refuses what does not exist and rules without a recipient', async () => {
      await createField(db, { ...region, key: 'note', type: 'text', options: [] }, actor);
      const save = (input: Partial<RuleInput>) => refused(saveRule(db, null, rule(input), actor));
      const unknown = '00000000-0000-4000-8000-000000000000';
      expect((await save({ condition: 'other' })).fields).toEqual(['condition']);
      expect((await save({ values: [] })).fields).toEqual(['values']);
      expect((await save({ values: ['nothing'] })).fields).toEqual(['values']);
      expect((await save({ condition: 'catalog_type', values: [unknown] })).fields).toEqual([
        'values',
      ]);
      expect((await save({ condition: 'field', fieldKey: 'note' })).fields).toEqual(['fieldKey']);
      expect((await save({ emails: [] })).reason).toBe('no_recipient');
      expect(await save({ emails: ['ok@example.com', 'a b'] })).toMatchObject({
        reason: 'bad_address',
        details: { address: 'a b' },
      });
      const many = Array.from({ length: 51 }, (_, i) => `a${i}@example.com`);
      expect((await save({ emails: many })).fields).toEqual(['emails']);
      expect((await save({ legalEntityId: unknown })).fields).toEqual(['legalEntityId']);
      expect((await refused(saveRule(db, unknown, rule(), actor))).fields).toEqual(['not_found']);
      expect((await refused(deleteRule(db, 'x', actor))).fields).toEqual(['not_found']);
      expect((await readRouting(db)).rules).toEqual([]);
    });

    it('keeps at most the limit, and audits changes', async () => {
      const id = await saveRule(db, null, rule(), actor);
      await saveRule(db, id, rule({ emails: ['new@example.com', 'NEW@example.com'] }), actor);
      expect((await readRouting(db)).rules[0]!.emails).toEqual(['new@example.com']);
      const actions = (await listAudit(db, { limit: 10 })).map((entry) => entry.action);
      expect(actions).toEqual(
        expect.arrayContaining(['inquiries.routing_create', 'inquiries.routing_update']),
      );
      const r = schema.inquiryRoutingRules;
      await db.insert(r).values(
        Array.from({ length: ROUTING_RULES_MAX - 1 }, (_, index) => ({
          condition: 'business_type' as const,
          values: ['parts'],
          emails: ['x@example.com'],
          sortOrder: index + 1,
        })),
      );
      expect((await refused(saveRule(db, null, rule(), actor))).reason).toBe('too_many_rules');
    });

    it('never name what is removed at the same moment', async () => {
      for (let i = 0; i < 10; i += 1) {
        await saveBusinessTypes(db, TYPES, actor);
        const results = await Promise.allSettled([
          saveRule(db, null, rule(), actor),
          saveBusinessTypes(db, TYPES.slice(1), actor),
        ]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        for (const entry of (await readRouting(db)).rules) await deleteRule(db, entry.id, actor);
      }
    });

    it('keeps what they name from being removed', async () => {
      await createField(db, region, actor);
      await saveRule(db, null, rule({ legalEntityId: entityId }), actor);
      await saveRule(db, null, rule({ condition: 'catalog_type', values: [valves] }), actor);
      await saveRule(
        db,
        null,
        rule({ condition: 'field', fieldKey: 'region', values: ['north'] }),
        actor,
      );
      expect(await refused(saveBusinessTypes(db, TYPES.slice(1), actor))).toMatchObject({
        reason: 'in_rule',
        details: { keys: ['parts'] },
      });
      expect((await refused(deleteField(db, 'region', actor))).reason).toBe('in_rule');
      const without = { ...region, options: region.options.slice(1) };
      expect((await refused(updateField(db, 'region', without, actor))).reason).toBe('in_rule');
      await updateField(db, 'region', { ...region, options: region.options.slice(0, 1) }, actor);
      expect((await refused(deleteEntity(db, entityId, actor))).reason).toBe('in_routing');
      await expect(deleteType(db, valves, actor)).rejects.toMatchObject({ code: 'in_routing' });
    });

    it('go into the configuration and back', async () => {
      await createField(db, region, actor);
      await saveRule(
        db,
        null,
        rule({ condition: 'catalog_type', values: [pumps], emails: ['pumps@example.com'] }),
        actor,
      );
      await saveRule(
        db,
        null,
        rule({
          condition: 'field',
          fieldKey: 'region',
          values: ['south'],
          legalEntityId: entityId,
        }),
        actor,
      );
      const exported: InstanceConfig = await exportInstanceConfig(db);
      expect(exported.inquiryRouting).toEqual({
        rules: [
          { when: 'catalogType', values: ['pumps'], emails: ['pumps@example.com'] },
          {
            when: 'field',
            field: 'region',
            values: ['south'],
            emails: ['parts@example.com'],
          },
        ],
        default: { emails: ['desk@example.com'] },
      });

      const other = createPool(await freshTestDatabase(baseUrl!, 'inquiry_routing_copy'), 2);
      try {
        await runMigrations(other, migrationSets(migrations, migrationSetNames()));
        const copy = createDatabase(other);
        await initializeInstance(copy, validateConfig(JSON.parse(JSON.stringify(exported))), {
          registry,
          source: 'wizard',
          admin: {
            email: 'owner@example.com',
            displayName: 'Owner',
            password: 'a long enough password',
            locale: 'en',
          },
        } as never);
        expect((await exportInstanceConfig(copy)).inquiryRouting).toEqual(exported.inquiryRouting);
      } finally {
        await other.end();
      }
    });
  });

  it('keep mailing whom they mailed when accounts could still be chosen', async () => {
    const old = createPool(await freshTestDatabase(baseUrl!, 'inquiry_routing_copy'), 2);
    try {
      await runMigrations(old, migrationSets(migrations, migrationSetNames()));
      await old.query(`
        alter table inquiry_routing_rules add column to_admins boolean not null default false;
        create table inquiry_routing_users (rule_id uuid not null, user_id uuid not null);
        insert into roles (id, key, name) values
          ('00000000-0000-4000-8000-0000000000a1', 'admin', 'Admin'),
          ('00000000-0000-4000-8000-0000000000a2', 'editor', 'Editor')`);
      const account = async (name: string, role: 1 | 2, disabled = false) => {
        const { rows } = await old.query<{ id: string }>(
          `insert into users (email, display_name, password_hash, role_id, disabled_at)
           values ($1, $1, 'x', $2, $3) returning id`,
          [
            `${name}@example.com`,
            `00000000-0000-4000-8000-0000000000a${role}`,
            disabled ? new Date() : null,
          ],
        );
        return rows[0]!.id;
      };
      await account('owner', 1);
      await account('gone-admin', 1, true);
      const ada = await account('ada', 2);
      const gone = await account('gone', 2, true);
      const add = async (name: string, admins: boolean, emails: string[], users: string[]) => {
        const { rows } = await old.query<{ id: string }>(
          `insert into inquiry_routing_rules (is_default, condition, values, field_key, to_admins, emails)
           values ($1::text = 'default', case when $1::text = 'default' then null else 'business_type' end,
             '["parts"]', $1, $2, $3) returning id`,
          [name, admins, JSON.stringify(emails)],
        );
        for (const user of users) {
          await old.query('insert into inquiry_routing_users values ($1, $2)', [rows[0]!.id, user]);
        }
      };
      await add('mixed', true, ['z@example.com', 'ADA@example.com'], [ada, gone]);
      await add('account', false, [], [ada, gone]);
      await add('disabled', false, [], [gone]);
      await add('address', false, ['z@example.com'], [gone]);
      await add('default', false, [], []);
      const migration = await readFile(
        `${migrations}/inquiries/0003_routing_addresses.sql`,
        'utf8',
      );
      const convert = async () => {
        for (const statement of migration.split('--> statement-breakpoint')) {
          await old.query(statement);
        }
        const { rows } = await old.query<{ field_key: string; emails: string[] }>(
          'select field_key, emails from inquiry_routing_rules',
        );
        return Object.fromEntries(rows.map((entry) => [entry.field_key, entry.emails]));
      };
      expect(await convert()).toEqual({
        mixed: ['z@example.com', 'ADA@example.com', 'owner@example.com'],
        account: ['ada@example.com'],
        disabled: ['owner@example.com'],
        address: ['z@example.com'],
        default: [],
      });
    } finally {
      await old.end();
    }
  });

  describe('default business type', () => {
    const typeInput = (defaultBusinessType?: string | null) => ({
      name: { en: 'Pumps' },
      sortOrder: 0,
      enabled: true,
      ...(defaultBusinessType !== undefined && { defaultBusinessType }),
    });

    it('of a catalog type is one the form offers, and stays when it is left out', async () => {
      await updateType(db, pumps, typeInput('parts'), actor);
      await updateType(db, pumps, typeInput(), actor);
      expect((await getType(db, pumps))!.defaultBusinessType).toBe('parts');
      for (const wrong of ['nothing', 'old']) {
        await expect(updateType(db, pumps, typeInput(wrong), actor)).rejects.toMatchObject({
          code: 'invalid',
          details: { fields: ['defaultBusinessType'] },
        });
      }
      expect(await refused(saveBusinessTypes(db, TYPES.slice(1), actor))).toMatchObject({
        reason: 'type_in_use',
      });
      // Switched off it stays, but nobody can choose it anew.
      await saveBusinessTypes(db, [{ ...TYPES[0]!, enabled: false }, ...TYPES.slice(1)], actor);
      await updateType(db, pumps, typeInput('parts'), actor);
      await updateType(db, pumps, typeInput(null), actor);
      expect((await getType(db, pumps))!.defaultBusinessType).toBeNull();
    });

    it('of an item is checked on saving, also in a working copy', async () => {
      const save = async (defaultBusinessType: string | null) => {
        const item = await getItem(db, pumpItem);
        const shared: ItemShared = {
          categoryId: item.categoryId,
          model: 'A',
          brandId: null,
          gallery: [],
          downloads: [],
          relatedIds: [],
          sortOrder: 0,
          specs: {},
          defaultBusinessType,
        };
        return saveItem(
          ctx(),
          pumpItem,
          'en',
          {
            name: 'Pump A',
            slug: 'pump-a',
            description: null,
            applications: [],
            seo: {},
            shared,
          } as never,
          actor,
        );
      };
      await save('parts');
      expect((await getItem(db, pumpItem)).defaultBusinessType).toBe('parts');
      const error = await save('old').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CatalogError);
      expect((error as CatalogError).details.fields).toEqual(['defaultBusinessType']);
      // Only the working copy names it: still in use.
      expect((await refused(saveBusinessTypes(db, TYPES.slice(1), actor))).reason).toBe(
        'type_in_use',
      );
      await save(null);
      await saveBusinessTypes(db, TYPES.slice(1), actor);
    });
  });
});
