// AI translation of names (chapter 14, "名称的翻译"; docs/adr/0080): the texts of a form come
// back in another language, cleaned, and nothing of the content is read or written; a call that
// fails or an answer that misses a field gives nothing at all. The provider is a stand-in on
// this machine (e2e/fake-ai.ts). Needs a PostgreSQL server (TEST_DATABASE_URL).
import type { AddressInfo } from 'node:net';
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
import { configFromPreset } from '@bluepax/presets';
import { desc } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AI_FILL_KINDS, AI_FILL_LIMITS, type FillRequest } from '#lib/ai-fill.ts';
import { listAudit } from '../../audit.ts';
import { initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { parseEncryptionKey } from '../../security/crypto.ts';
import { checkedTransport } from './adapters.ts';
import { aiPing } from './calls.ts';
import { saveKeepTerms } from './facts.ts';
import { fillPermission, fillTranslations, parseFillRequest } from './fill.ts';
import { saveAiDefaults, saveAiProvider, testAiProvider, type AiServices } from './providers.ts';

import { createFakeAi, type FakeAi } from '../../../../../../../e2e/fake-ai.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 9).toString('base64'));

const field = (text: string, max = 200, lines = false) => ({ text, max, lines });

describe('parseFillRequest', () => {
  const good = { kind: 'regions', from: 'en', to: 'de', fields: [field('North')] };

  it('takes a request and trims its texts', () => {
    expect(parseFillRequest({ ...good, fields: [field('  North ', 100, true)] })).toEqual({
      kind: 'regions',
      from: 'en',
      to: 'de',
      fields: [{ text: 'North', max: 100, lines: true }],
    });
  });

  it('never believes the length an input claims beyond what a field may have', () => {
    const parsed = parseFillRequest({
      ...good,
      fields: [field('a', 999_999), field('b', 0), field('c', -3), { text: 'd', max: '9' }],
    });
    expect(parsed!.fields.map((f) => f.max)).toEqual([
      AI_FILL_LIMITS.fieldLength,
      AI_FILL_LIMITS.fieldLength,
      AI_FILL_LIMITS.fieldLength,
      AI_FILL_LIMITS.fieldLength,
    ]);
    expect(parsed!.fields.every((f) => f.lines === false)).toBe(true);
  });

  it.each([
    ['nothing', null],
    ['a string', 'kind=regions'],
    ['an unknown kind', { ...good, kind: 'post' }],
    ['no language', { ...good, to: 7 }],
    ['no fields', { ...good, fields: [] }],
    ['fields that are no list', { ...good, fields: 'North' }],
    ['a field without text', { ...good, fields: [{ max: 10 }] }],
    ['an empty text', { ...good, fields: [field('   ')] }],
    ['too many fields', { ...good, fields: Array(AI_FILL_LIMITS.fields + 1).fill(field('a')) }],
    ['a text too long', { ...good, fields: [field('x'.repeat(AI_FILL_LIMITS.fieldLength + 1))] }],
    ['too much text', { ...good, fields: Array(4).fill(field('x'.repeat(2_000))) }],
  ])('refuses %s', (_name, body) => {
    expect(parseFillRequest(body)).toBeNull();
  });
});

describe('fillPermission', () => {
  it('names the permission that saves each kind of form', () => {
    expect(Object.fromEntries(AI_FILL_KINDS.map((kind) => [kind, fillPermission(kind)]))).toEqual({
      post_term: 'posts.taxonomy',
      author: 'posts.authors',
      catalog_category: 'catalog.categories',
      catalog_dictionary: 'catalog.manage',
      catalog_item: 'catalog.edit',
      regions: 'regions.manage',
      site: 'site.manage',
      inquiries: 'inquiries.manage',
      seo: 'seo.edit',
      media: 'media.edit',
    });
  });
});

describe.skipIf(!baseUrl)('fillTranslations', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let fake: FakeAi;
  let services: AiServices;
  let admin: { id: string; ip: string };

  const completions = () => fake.state.requests.filter((r) => r.call === 'complete');
  const prompts = () =>
    completions().map((r) => (r.body!.messages as { content: string }[]).at(-1)!.content);
  const request = (
    fields: FillRequest['fields'],
    more: Partial<FillRequest> = {},
  ): FillRequest => ({
    kind: 'catalog_dictionary',
    from: 'en',
    to: 'de',
    fields,
    ...more,
  });
  const fill = (fields: FillRequest['fields'], more: Partial<FillRequest> = {}) =>
    fillTranslations(db, services, admin.id, request(fields, more));

  beforeAll(async () => {
    fake = createFakeAi();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', () => resolve()));
    const prefix = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/ai`;
    services = { encryptionKey, transport: checkedTransport(prefix), localPrefix: prefix };

    pool = createPool(await freshTestDatabase(baseUrl!, 'aifill'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Pumps',
        contentLanguages: ['en', 'de', 'fr'],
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
    admin = { id: adminId!, ip: '203.0.113.7' };
    const saved = await saveAiProvider(
      db,
      {
        id: '',
        name: 'Gateway',
        kind: 'openai',
        baseUrl: `${prefix}/custom/v1`,
        apiKey: 'sk-live-secret-ABCD',
        models: [{ id: 'gpt-6.2-sol', input: '', output: '' }],
      },
      admin,
      services,
    );
    await testAiProvider(db, saved.id, services, (secrets) =>
      aiPing(db, services, secrets, admin.id, { retryDelayMs: 0 }),
    );
    await saveAiDefaults(db, { writing: '', translation: `${saved.id}:gpt-6.2-sol` }, admin);
    await saveKeepTerms(db, { auto: false, text: 'HydroMax' }, admin);
  }, 60_000);

  afterAll(async () => {
    fake.server.closeAllConnections();
    await new Promise((resolve) => fake.server.close(resolve));
    await pool?.end();
  });

  beforeEach(() => {
    fake.state.requests.length = 0;
    fake.state.down.clear();
    fake.state.busy.clear();
    fake.state.noCredit.clear();
  });

  it('translates the fields with one call, in their order', async () => {
    const result = await fill([field('Pumps'), field('Valves & fittings'), field('Flow rate')]);
    expect(result).toEqual({
      ok: true,
      texts: ['[de] Pumps', '[de] Valves & fittings', '[de] Flow rate'],
    });
    expect(completions()).toHaveLength(1);
  });

  it('uses the translation template, the words not to translate and the format of the system', async () => {
    await fill([field('HydroMax pumps')], { kind: 'regions' });
    const [prompt] = prompts();
    expect(prompt).toContain('<field id="1">HydroMax pumps</field>');
    expect(prompt).toContain('HydroMax');
    expect(prompt).toContain('English (en)');
    expect(prompt).toContain('German (de)');
    expect(prompt).toContain('service regions and offices');
    expect(prompt).toContain('Answer format.');
  });

  it('records the call as a translation and writes nothing else', async () => {
    const before = (await listAudit(db, { limit: 500 })).length;
    await fill([field('Pumps')]);
    const calls = await db
      .select()
      .from(schema.aiCalls)
      .orderBy(desc(schema.aiCalls.startedAt))
      .limit(1);
    expect(calls[0]).toMatchObject({
      purpose: 'translation',
      actorId: admin.id,
      status: 'ok',
      error: null,
    });
    expect((await listAudit(db, { limit: 500 })).length).toBe(before);
    expect(await db.select().from(schema.aiTranslations)).toEqual([]);
  });

  it('sends nothing that has no words, and gives it back as it is', async () => {
    expect(await fill([field('24/7'), field('Open'), field('50')])).toEqual({
      ok: true,
      texts: ['24/7', '[de] Open', '50'],
    });
    expect(prompts()[0]).not.toContain('24/7');
    expect(await fill([field('24/7')])).toEqual({ ok: true, texts: ['24/7'] });
    expect(completions()).toHaveLength(1);
  });

  it('keeps of an answer nothing but words, cut at what the input takes', async () => {
    const result = await fill([
      field('hostile offer', 200),
      field('A wide name of a category', 12),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.texts[0]).toBe('[de] hostile offer alert(1) offer odd');
    expect(result.texts[0]).not.toMatch(/[<>]/);
    expect(result.texts[1]).toBe('[de] A wide');
    expect(result.texts[1]!.length).toBeLessThanOrEqual(12);
  });

  it('keeps line breaks only for an input of several lines', async () => {
    const one = await fill([field('First line\nSecond line', 500, false)]);
    const many = await fill([field('First line\nSecond line', 500, true)]);
    expect(one).toEqual({ ok: true, texts: ['[de] First line Second line'] });
    expect(many).toEqual({ ok: true, texts: ['[de] First line\nSecond line'] });
  });

  it('gives nothing when the answer misses a field', async () => {
    expect(await fill([field('Pumps'), field('dropfield')])).toEqual({
      ok: false,
      error: 'bad_format',
    });
    expect(await fill([field('garble')])).toEqual({ ok: false, error: 'bad_format' });
  });

  it('gives nothing when the answer is cut off or refused', async () => {
    expect(await fill([field('a long story')])).toEqual({ ok: false, error: 'truncated' });
    expect(await fill([field('refuse this')])).toEqual({ ok: false, error: 'refused' });
  });

  it('tells why a call failed', async () => {
    fake.state.noCredit.add('custom');
    expect(await fill([field('Pumps')])).toEqual({ ok: false, error: 'billing' });
  });

  it('translates only between content languages, and not into the same one', async () => {
    expect(await fill([field('Pumps')], { to: 'ja' })).toEqual({
      ok: false,
      error: 'language_gone',
    });
    expect(await fill([field('Pumps')], { from: 'ja' })).toEqual({
      ok: false,
      error: 'language_gone',
    });
    expect(await fill([field('Pumps')], { to: 'en' })).toEqual({ ok: false, error: 'invalid' });
    expect(completions()).toHaveLength(0);
  });

  it('says so when no model is chosen for translation', async () => {
    await saveAiDefaults(db, { writing: '', translation: '' }, admin);
    expect(await fill([field('Pumps')])).toEqual({ ok: false, error: 'not_configured' });
  });
});
