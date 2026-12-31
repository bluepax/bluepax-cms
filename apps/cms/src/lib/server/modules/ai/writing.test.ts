// AI writing (chapter 14, "写作", "生成草稿", "生成失败"; docs/adr/0076): the writing records
// and their briefs, the outline, and the draft the worker writes — one call of the model and
// one post per generation, whatever happens to the job; failures recorded and never retried
// on their own; and nothing of a model's answer in the post that rich text does not have.
// The providers are a stand-in on this machine (e2e/fake-ai.ts). Needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { createLocalDriver } from '@bluepax/storage';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postClaims } from '#lib/ai-grounding.ts';
import { AI_BRIEF_LIMITS, AI_DRAFT_ERRORS, AI_ERRORS } from '#lib/ai.ts';
import { listAudit } from '../../audit.ts';
import { initializeInstance } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { parseEncryptionKey } from '../../security/crypto.ts';
import { createCategory } from '../catalog/categories.ts';
import { createItem, saveItem } from '../catalog/items.ts';
import type { MediaContext } from '../media/library.ts';
import {
  createPost,
  createPostTranslation,
  deletePost,
  getPostRevision,
  getPostTranslation,
  postRevisions,
  publishPost,
  reviewPost,
  savePost,
} from '../posts/posts.ts';
import { deliveryContext } from '../../delivery/context.ts';
import { getPost as deliveredPost, postForPreview } from '../../delivery/posts.ts';
import { createRole, createUser } from '../users/accounts.ts';
import { checkedTransport, type AiTransport } from './adapters.ts';
import { removeFact, saveFact } from './facts.ts';
import { AiCheckError, draftCheckOf, openClaims, setClaimVerified } from './grounding.ts';
import { saveAiDefaults, saveAiProvider, testAiProvider, type AiServices } from './providers.ts';
import { aiPing } from './calls.ts';
import { saveAiLimit } from './settings.ts';
import {
  AiBriefError,
  altSuggestionsOf,
  cancelDraft,
  copyBrief,
  createBrief,
  deleteBrief,
  failStaleDrafts,
  generateOutline,
  getBrief,
  listBriefs,
  parseLinkLines,
  requestDraft,
  runDraftJob,
  saveBrief,
  textOf,
  topicHandover,
  type BriefInput,
  type DraftJobContext,
} from './writing.ts';

import { createFakeAi, type FakeAi } from '../../../../../../../e2e/fake-ai.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 9).toString('base64'));

async function refusal(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    if (error instanceof AiBriefError) {
      return { code: error.code, fields: error.fields, reason: error.reason };
    }
    throw error;
  }
  throw new Error('expected an AiBriefError');
}

describe('the plain text of a description', () => {
  it('drops the tags and reads each entity once', () => {
    expect(textOf('<p>Pumps&nbsp;&amp; valves, &lt;5&nbsp;bar&gt; &quot;A&#39;s&quot;</p>')).toBe(
      'Pumps & valves, <5 bar> "A\'s"',
    );
    // An escaped entity is text about an entity, not a second one to read.
    expect(textOf('<p>Write &amp;lt; for a smaller-than sign.</p>')).toBe(
      'Write &lt; for a smaller-than sign.',
    );
  });
});

describe('written internal links', () => {
  it('takes one `title | path` per line and refuses anything else', () => {
    expect(parseLinkLines('')).toEqual([]);
    expect(parseLinkLines('About us | /en/about\n\n  Pricing | 2026 |/en/pricing  ')).toEqual([
      { title: 'About us', path: '/en/about' },
      { title: 'Pricing | 2026', path: '/en/pricing' },
    ]);
    for (const bad of [
      'no bar here',
      '| /en/about',
      'Title |',
      'Elsewhere | https://elsewhere.example/a',
      'Scheme | javascript:alert(1)',
      'Double | //elsewhere.example',
      'Space | /en/a b',
      `${'t'.repeat(201)} | /en/a`,
    ]) {
      expect(parseLinkLines(bad), bad).toBeNull();
    }
  });

  it('has a message for every reason a generation can fail with, in both languages', async () => {
    for (const locale of ['en', 'zh'] as const) {
      const messages = (await import(`../../../../../messages/${locale}.json`)) as {
        default: Record<string, string>;
      };
      // What a call can fail with has its message already; a draft adds its own reasons.
      for (const code of AI_DRAFT_ERRORS) {
        const key = (AI_ERRORS as readonly string[]).includes(code)
          ? `ai_call_error_${code}`
          : `ai_draft_error_${code}`;
        expect(messages.default[key], `${locale} ${key}`).toBeTruthy();
      }
    }
  });
});

describe.skipIf(!baseUrl)('ai writing', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let media: MediaContext;
  let fake: FakeAi;
  let prefix: string;
  let services: AiServices;
  let admin: { id: string; ip: string };
  let editor: { id: string; ip: string };
  let editorRole: string;
  let providerId: string;
  let itemId: string;
  let linkedPost: string;
  let unpublishedPost: string;

  /** Jobs as they were sent. */
  const sent: { briefId: string; jobId: string }[] = [];
  const jobs = {
    async send(_name: string, data: { briefId: string; jobId: string }) {
      sent.push(data);
      return 'job';
    },
  } as unknown as Parameters<typeof requestDraft>[1];

  const context = (more: Partial<DraftJobContext> = {}): DraftJobContext => ({
    db,
    services,
    storage: media.storage,
    origin: 'https://cms.example.com',
    registry,
    ...more,
  });
  const completions = () => fake.state.requests.filter((r) => r.call === 'complete');
  const lastPrompt = () => {
    const messages = completions().at(-1)!.body!.messages as { content: string }[];
    return messages.at(-1)!.content;
  };
  const doc = (text: string) => ({
    type: 'doc' as const,
    content: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text }] }],
  });
  const brief = (more: Partial<BriefInput> = {}): BriefInput => ({
    topic: 'Pump sizing',
    locale: 'en',
    keywords: 'pump sizing, flow rate',
    intent: 'How do I choose a pump?',
    audience: 'Plant engineers',
    outline: 'What it is\n- A direct answer\nHow to choose\n- Three points',
    catalogItems: [],
    linkPosts: [],
    linkLines: '',
    ...more,
  });
  /** A record with a saved brief, ready for its draft. */
  async function ready(more: Partial<BriefInput> = {}, actor = editor): Promise<string> {
    const input = brief(more);
    const id = await createBrief(db, { topic: input.topic, locale: input.locale }, actor);
    await saveBrief(db, id, input, actor);
    return id;
  }
  /** Asks for the draft and hands back the job the worker would get. */
  async function queued(id: string, actor = editor) {
    await requestDraft(db, jobs, id, actor);
    return sent.at(-1)!;
  }
  const row = async (id: string) =>
    (await db.select().from(schema.aiBriefs).where(eq(schema.aiBriefs.id, id)))[0]!;
  const postRow = async (postId: string, locale = 'en') =>
    (
      await db
        .select()
        .from(schema.postsTranslations)
        .where(
          and(
            eq(schema.postsTranslations.entityId, postId),
            eq(schema.postsTranslations.locale, locale),
          ),
        )
    )[0]!;
  const postCount = async () =>
    (await db.select({ id: schema.posts.id }).from(schema.posts)).length;
  const audits = async (action: string, targetId: string) =>
    (await listAudit(db, { limit: 500 })).filter(
      (a) => a.action === action && a.targetId === targetId,
    );

  beforeAll(async () => {
    fake = createFakeAi();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', () => resolve()));
    prefix = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/ai`;
    services = { encryptionKey, transport: checkedTransport(prefix), localPrefix: prefix };

    pool = createPool(await freshTestDatabase(baseUrl!, 'aiwriting'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example Pumps',
      contentLanguages: ['en', 'de'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://www.example.com',
    });
    const { adminId } = await initializeInstance(db, config, {
      registry,
      source: 'wizard',
      admin: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'a long enough password',
        locale: 'en',
      },
    });
    admin = { id: adminId!, ip: '203.0.113.7' };
    const [role] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.key, 'editor'));
    editorRole = role!.id;
    editor = {
      id: await createUser(db, {
        email: 'editor@example.com',
        displayName: 'Eddie Editor',
        password: 'another long password',
        roleId: editorRole,
        locale: 'en',
      }),
      ip: '203.0.113.8',
    };
    root = await mkdtemp(join(tmpdir(), 'bluepax-aiwriting-'));
    media = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };

    // A provider that passed its test, as the default for writing.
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
    providerId = saved.id;
    await testAiProvider(db, providerId, services, (secrets) =>
      aiPing(db, services, secrets, admin.id, { retryDelayMs: 0 }),
    );
    await saveAiDefaults(db, { writing: `${providerId}:gpt-6.2-sol`, translation: '' }, admin);
    await saveFact(
      db,
      { id: '', group: 'standards', name: 'Quality', text: 'Certified to ISO 9001.' },
      admin,
    );

    // The catalog: one published item with a number spec.
    const [type] = await db
      .insert(schema.catalogTypes)
      .values({ key: 'products', name: { en: 'Products' }, sortOrder: 10 })
      .onConflictDoUpdate({ target: schema.catalogTypes.key, set: { sortOrder: 10 } })
      .returning({ id: schema.catalogTypes.id });
    const categoryId = await createCategory(
      db,
      { typeId: type!.id, locale: 'en', name: 'Pumps', slug: 'pumps' },
      admin,
    );
    const [spec] = await db
      .insert(schema.specDefinitions)
      .values({ key: 'flow', name: { en: 'Flow' }, unit: 'l/min', type: 'number', sortOrder: 10 })
      .returning({ id: schema.specDefinitions.id });
    await db.insert(schema.specScopes).values({ specId: spec!.id, catalogTypeId: type!.id });
    itemId = await createItem(
      media,
      { locale: 'en', name: 'Pump A1', slug: 'pump-a1', categoryId },
      admin,
    );
    await saveItem(
      media,
      itemId,
      'en',
      {
        name: 'Pump A1',
        slug: 'pump-a1',
        description: doc('A compact pump for small plants.'),
        applications: ['Water treatment'],
        seo: { summary: 'The small one.' },
        shared: {
          categoryId,
          model: 'A1-50',
          brandId: null,
          gallery: [],
          downloads: [],
          relatedIds: [],
          sortOrder: 0,
          defaultBusinessType: null,
          specs: { [spec!.id]: { num: 50 } },
        },
      },
      admin,
      { status: 'publish' },
    );

    // Posts to link to: one live, one not.
    const post = (title: string, slug: string) => ({
      title,
      slug,
      excerpt: '',
      body: doc('Text.'),
      keyTakeaways: [],
      seo: {},
    });
    linkedPost = await createPost(
      media,
      { locale: 'en', title: 'Our pumps', slug: 'our-pumps' },
      admin,
    );
    await savePost(media, linkedPost, 'en', post('Our pumps', 'our-pumps'), admin, {
      status: 'publish',
    });
    unpublishedPost = await createPost(
      media,
      { locale: 'en', title: 'Not live', slug: 'not-live' },
      admin,
    );
  }, 60_000);

  afterAll(async () => {
    fake.server.closeAllConnections();
    await new Promise((resolve) => fake.server.close(resolve));
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    fake.state.requests.length = 0;
    fake.state.down.clear();
    fake.state.busy.clear();
    fake.state.noCredit.clear();
    sent.length = 0;
  });

  describe('records and briefs', () => {
    it('starts a record from a topic, in the primary language unless another is named', async () => {
      const id = await createBrief(db, { topic: '  Pump   sizing\n' }, editor);
      const created = await getBrief(db, id);
      expect(created).toMatchObject({
        topic: 'Pump sizing',
        locale: 'en',
        origin: { kind: 'manual' },
        status: 'draft',
        outline: '',
        postId: null,
        createdByName: 'Eddie Editor',
      });
      expect((await audits('ai.brief_create', id))[0]?.details).toMatchObject({
        locale: 'en',
        origin: 'manual',
      });
      const german = await createBrief(db, { topic: 'Pumpen', locale: 'de' }, editor);
      expect((await getBrief(db, german)).locale).toBe('de');
      expect((await listBriefs(db)).slice(0, 2).map((entry) => entry.id)).toEqual([german, id]);

      expect(await refusal(createBrief(db, { topic: ' ' }, editor))).toMatchObject({
        code: 'invalid',
        fields: ['topic'],
      });
      expect(await refusal(createBrief(db, { topic: 'x'.repeat(301) }, editor))).toMatchObject({
        fields: ['topic'],
      });
      expect(await refusal(createBrief(db, { topic: 'T', locale: 'fr' }, editor))).toMatchObject({
        fields: ['locale'],
      });
      expect(await refusal(getBrief(db, 'nonsense'))).toMatchObject({ code: 'not_found' });
    });

    it('notes where a topic came from when a dashboard hands it over', async () => {
      const id = await createBrief(
        db,
        { topic: 'How to size a pump', origin: { kind: 'opportunity', text: 'pump sizing' } },
        editor,
      );
      expect((await getBrief(db, id)).origin).toEqual({ kind: 'opportunity', text: 'pump sizing' });
      const question = await createBrief(
        db,
        { topic: 'T', origin: { kind: 'question', text: 'Which pump is best?' } },
        editor,
      );
      expect((await getBrief(db, question)).origin.kind).toBe('question');
      const unknown = await createBrief(db, { topic: 'T', origin: { kind: 'elsewhere' } }, editor);
      expect((await getBrief(db, unknown)).origin).toEqual({ kind: 'manual' });
      // Only an opportunity keyword is also what the post should rank for (docs/adr/0079).
      expect((await getBrief(db, id)).keywords).toBe('pump sizing');
      expect((await getBrief(db, question)).keywords).toBe('');
      expect((await getBrief(db, unknown)).keywords).toBe('');
      // What is noted is cleaned like a topic: one line, no control characters, 300 at most.
      const odd = await createBrief(
        db,
        { topic: 'T', origin: { kind: 'opportunity', text: ` a\u0000b\n${'x'.repeat(400)}` } },
        editor,
      );
      const noted = (await getBrief(db, odd)).origin.text!;
      expect(noted.startsWith('a b x')).toBe(true);
      expect(noted).toHaveLength(AI_BRIEF_LIMITS.topicLength);
    });

    it('tells the dashboards which keywords and questions already have a record', async () => {
      const user = (permissions: string[], inactive: string[] = []) => ({
        role: { id: 'r', key: 'custom', name: 'Custom' },
        permissions: new Set(permissions),
        inactiveModules: new Set(inactive),
      });
      await db.delete(schema.aiBriefs);
      // Nothing for who may not use AI, or while the module is off: not even an empty list.
      expect(await topicHandover(db, user(['insights.view']))).toBeNull();
      expect(await topicHandover(db, user(['ai.use'], ['ai']))).toBeNull();
      expect(await topicHandover(db, user(['ai.use']))).toEqual({ opportunity: {}, question: {} });

      const first = await createBrief(
        db,
        { topic: 'Sizing a pump', origin: { kind: 'opportunity', text: 'Pump Sizing' } },
        editor,
      );
      await createBrief(db, { topic: 'pump sizing' }, editor);
      const asked = await createBrief(
        db,
        { topic: 'Best pumps', origin: { kind: 'question', text: 'Which pump is best?' } },
        editor,
      );
      let found = (await topicHandover(db, user(['ai.use'])))!;
      // By the words handed over, in any case; a topic typed in by hand is not a match, and
      // the same words from the other dashboard are not either.
      expect(found.opportunity).toEqual({ 'pump sizing': first });
      expect(found.question).toEqual({ 'which pump is best?': asked });

      // The latest record wins; turning the same keyword again is allowed.
      const second = await createBrief(
        db,
        { topic: 'Another angle', origin: { kind: 'opportunity', text: 'pump sizing' } },
        editor,
      );
      found = (await topicHandover(db, user(['ai.use'])))!;
      expect(found.opportunity['pump sizing']).toBe(second);
      // Deleted records no longer count.
      await deleteBrief(db, second, editor);
      await deleteBrief(db, asked, editor);
      found = (await topicHandover(db, user(['ai.use'])))!;
      expect(found).toEqual({ opportunity: { 'pump sizing': first }, question: {} });
      // A keyword named like a property of every object is a keyword like any other.
      const named = await createBrief(
        db,
        { topic: 'T', origin: { kind: 'opportunity', text: 'constructor' } },
        editor,
      );
      expect((await topicHandover(db, user(['ai.use'])))!.opportunity.constructor).toBe(named);
    });

    it('saves a brief within its limits', async () => {
      const id = await createBrief(db, { topic: 'T' }, editor);
      await saveBrief(
        db,
        id,
        brief({
          catalogItems: [itemId, itemId],
          linkPosts: [linkedPost],
          linkLines: 'About | /en/about\r\n',
        }),
        admin,
      );
      expect(await getBrief(db, id)).toMatchObject({
        topic: 'Pump sizing',
        keywords: 'pump sizing, flow rate',
        outline: 'What it is\n- A direct answer\nHow to choose\n- Three points',
        catalogItems: [itemId],
        linkPosts: [linkedPost],
        linkLines: 'About | /en/about',
        status: 'draft',
      });
      const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      const bad: [Partial<BriefInput>, string][] = [
        [{ topic: '' }, 'topic'],
        [{ topic: 'x'.repeat(301) }, 'topic'],
        [{ locale: 'fr' }, 'locale'],
        [{ keywords: 'k'.repeat(501) }, 'keywords'],
        [{ intent: 'i'.repeat(501) }, 'intent'],
        [{ audience: 'a'.repeat(501) }, 'audience'],
        [{ outline: 'o'.repeat(8_001) }, 'outline'],
        [{ catalogItems: Array.from({ length: 13 }, (_, n) => uuid(n)) }, 'catalogItems'],
        [{ catalogItems: ['not-an-id'] }, 'catalogItems'],
        [{ linkPosts: ['not-an-id'] }, 'linkPosts'],
        [{ linkLines: 'Elsewhere | https://elsewhere.example' }, 'linkLines'],
        [
          {
            linkPosts: Array.from({ length: 6 }, (_, n) => uuid(n)),
            linkLines: Array.from({ length: 5 }, (_, n) => `T${n} | /p${n}`).join('\n'),
          },
          'links',
        ],
      ];
      for (const [patch, field] of bad) {
        expect(await refusal(saveBrief(db, id, brief(patch), editor)), field).toMatchObject({
          code: 'invalid',
          fields: [field],
        });
      }
      // The outline is not needed to save, only for the draft.
      await saveBrief(db, id, brief({ outline: '' }), editor);
      expect(await refusal(requestDraft(db, jobs, id, editor))).toMatchObject({
        code: 'incomplete',
        fields: ['outline'],
      });
      expect(sent).toEqual([]);
    });

    it('copies a record and deletes one', async () => {
      const id = await ready({ catalogItems: [itemId] });
      const copy = await copyBrief(db, id, admin);
      expect(await getBrief(db, copy)).toMatchObject({
        topic: 'Pump sizing',
        catalogItems: [itemId],
        status: 'draft',
        postId: null,
        createdByName: 'Owner',
      });
      await deleteBrief(db, copy, admin);
      expect(await refusal(getBrief(db, copy))).toMatchObject({ code: 'not_found' });
      expect((await audits('ai.brief_delete', copy))[0]?.details).toMatchObject({
        topic: 'Pump sizing',
      });
    });

    it('keeps at most 200 records', async () => {
      const before = (await listBriefs(db)).length;
      const filler = Array.from({ length: AI_BRIEF_LIMITS.briefs - before }, (_, n) => ({
        topic: `Filler ${n}`,
        locale: 'en',
      }));
      const added = await db
        .insert(schema.aiBriefs)
        .values(filler)
        .returning({ id: schema.aiBriefs.id });
      try {
        expect(await refusal(createBrief(db, { topic: 'One more' }, editor))).toMatchObject({
          code: 'limit',
        });
        expect(await refusal(copyBrief(db, added[0]!.id, editor))).toMatchObject({ code: 'limit' });
      } finally {
        for (const { id } of added) {
          await db.delete(schema.aiBriefs).where(eq(schema.aiBriefs.id, id));
        }
      }
      await createBrief(db, { topic: 'Room again' }, editor);
    });
  });

  describe('the outline', () => {
    it('asks the model with the outline template and keeps the answer in the record', async () => {
      const id = await ready({ outline: '' });
      const outline = await generateOutline(db, services, id, editor);
      expect(outline).toContain('What Pump sizing is');
      expect((await getBrief(db, id)).outline).toBe(outline);
      expect(completions()).toHaveLength(1);
      const prompt = lastPrompt();
      expect(prompt).toContain('Topic: Pump sizing');
      expect(prompt).toContain('pump sizing, flow rate');
      expect(prompt).toContain('English (en)');
      expect(prompt).toContain('Answer with the outline only');
      const [call] = await db.select().from(schema.aiCalls).orderBy(schema.aiCalls.startedAt);
      expect(call).toBeDefined();
      expect((await audits('ai.outline_generate', id))[0]?.details).toMatchObject({
        model: 'gpt-6.2-sol',
      });
      // It is edited like one typed in.
      await saveBrief(db, id, brief({ outline: `${outline}\nFAQ` }), editor);
      expect((await getBrief(db, id)).outline).toContain('FAQ');
    });

    it('says why when the model gives none', async () => {
      const declined = await ready({ topic: 'Please refuse this', outline: '' });
      expect(await refusal(generateOutline(db, services, declined, editor))).toMatchObject({
        code: 'ai_failed',
        reason: 'refused',
      });
      const cut = await ready({ topic: 'A long story', outline: '' });
      expect(await refusal(generateOutline(db, services, cut, editor))).toMatchObject({
        code: 'ai_failed',
        reason: 'truncated',
      });
      expect((await getBrief(db, cut)).outline).toBe('');
      fake.state.noCredit.add('custom');
      const id = await ready({ outline: '' });
      expect(await refusal(generateOutline(db, services, id, editor))).toMatchObject({
        code: 'ai_failed',
        reason: 'billing',
      });
    });

    it('leaves a model that thinks first room to do so (docs/adr/0082)', async () => {
      // DeepSeek's default model spent the 4,000 tokens the outline once allowed on thinking
      // and answered with nothing. The stand-in's `thinker` needs more than 5,000.
      const thinker = await saveAiProvider(
        db,
        {
          id: '',
          name: 'Thinker',
          kind: 'openai',
          baseUrl: `${prefix}/thinker/v1`,
          apiKey: 'sk-live-secret-EFGH',
          models: [{ id: 'gpt-6.2-sol', input: '', output: '' }],
        },
        admin,
        services,
      );
      await testAiProvider(db, thinker.id, services, (secrets) =>
        aiPing(db, services, secrets, admin.id, { retryDelayMs: 0 }),
      );
      await saveAiDefaults(db, { writing: `${thinker.id}:gpt-6.2-sol`, translation: '' }, admin);
      try {
        const id = await ready({ outline: '' });
        expect(await generateOutline(db, services, id, editor)).toContain('What Pump sizing is');
      } finally {
        await saveAiDefaults(db, { writing: `${providerId}:gpt-6.2-sol`, translation: '' }, admin);
      }
    });
  });

  describe('the draft', () => {
    it('writes one post from the brief: a draft, by AI, not reviewed', async () => {
      const posts = await postCount();
      const id = await ready({
        catalogItems: [itemId],
        linkPosts: [linkedPost, unpublishedPost],
        linkLines: 'About us | /en/about',
      });
      const job = await queued(id);
      expect(await getBrief(db, id)).toMatchObject({
        status: 'queued',
        requestedByName: 'Eddie Editor',
      });
      expect(job.briefId).toBe(id);
      // Nothing changes while a draft is on its way.
      expect(await refusal(saveBrief(db, id, brief(), editor))).toMatchObject({ code: 'locked' });
      expect(await refusal(requestDraft(db, jobs, id, editor))).toMatchObject({ code: 'locked' });
      expect(await refusal(deleteBrief(db, id, editor))).toMatchObject({ code: 'locked' });
      expect(await refusal(generateOutline(db, services, id, editor))).toMatchObject({
        code: 'locked',
      });

      expect(await runDraftJob(context(), job)).toBe('done');
      expect(completions()).toHaveLength(1);
      expect(await postCount()).toBe(posts + 1);

      // What the model was given.
      const prompt = lastPrompt();
      expect(prompt).toContain('Topic: Pump sizing');
      expect(prompt).toContain('What it is\n- A direct answer');
      expect(prompt).toContain('Certified to ISO 9001.');
      expect(prompt).toContain('Pump A1 (A1-50)');
      expect(prompt).toContain('- Flow: 50 l/min');
      expect(prompt).toContain('Applications: Water treatment');
      expect(prompt).toContain('A compact pump for small plants.');
      expect(prompt).toMatch(/- Our pumps: \/\S*our-pumps/);
      expect(prompt).toContain('- About us: /en/about');
      expect(prompt).toMatch(/- Pump A1: \/\S*pump-a1/);
      expect(prompt).not.toContain('Not live');
      expect(prompt).toContain('<body>');

      // What became of the answer.
      const done = await getBrief(db, id);
      expect(done).toMatchObject({
        status: 'done',
        error: null,
        altSuggestions: ['A diagram that explains Pump sizing', 'A photo of the product in use'],
      });
      expect(done.postId).toBeTruthy();
      const stored = await postRow(done.postId!);
      expect(stored).toMatchObject({
        status: 'draft',
        source: 'ai',
        aiReviewedAt: null,
        title: 'Pump sizing: a practical guide',
        slug: 'pump-sizing',
        excerpt: 'A short guide to Pump sizing.',
        keyTakeaways: [
          'Pump sizing starts with the question you need answered.',
          'Check the facts against the product data.',
          'Keep it short.',
        ],
        publishedAt: null,
      });
      expect(stored.seo).toMatchObject({
        metaDescription: 'What to know about Pump sizing, in plain words.',
        keywords: ['pump sizing', 'flow rate'],
      });
      // The first link the prompt offered is the post's; it stays a link.
      const body = JSON.stringify(stored.body);
      expect(body).toMatch(/"type":"link","attrs":\{"href":"\/[^"]*our-pumps"\}/);
      expect(body).toContain('"type":"table"');
      expect(await altSuggestionsOf(db, done.postId!)).toHaveLength(2);
      // The audit log says what was done, and nothing of the outline, the facts or the answer.
      const log = JSON.stringify(await listAudit(db, { limit: 500 }));
      expect(log).toContain('ai.draft_request');
      for (const text of ['A direct answer', 'comes down to three things', 'Flow: 50 l/min']) {
        expect(log, text).not.toContain(text);
      }
      // One language only, and it cannot go live before its review.
      expect(
        await db
          .select({ locale: schema.postsTranslations.locale })
          .from(schema.postsTranslations)
          .where(eq(schema.postsTranslations.entityId, done.postId!)),
      ).toEqual([{ locale: 'en' }]);
      await expect(publishPost(db, done.postId!, 'en', admin)).rejects.toMatchObject({
        code: 'ai_unreviewed',
      });

      // What went in is kept for the check of numbers and codes.
      const kept = await row(id);
      expect(kept.grounding?.facts).toContain('Certified to ISO 9001.');
      expect(kept.grounding?.catalogItems).toContain('- Flow: 50 l/min');
      expect(kept.jobId).toBeNull();
      expect((await audits('posts.create', done.postId!))[0]).toMatchObject({
        actorName: 'Eddie Editor',
        details: { source: 'ai', briefId: id, model: 'gpt-6.2-sol' },
      });
      expect((await audits('ai.draft_request', id))[0]?.actorName).toBe('Eddie Editor');

      // The record no longer changes; the topic can be written on again from a copy.
      expect(await refusal(saveBrief(db, id, brief(), editor))).toMatchObject({ code: 'locked' });
      expect(await refusal(requestDraft(db, jobs, id, editor))).toMatchObject({ code: 'locked' });
      expect(await refusal(cancelDraft(db, id, editor))).toMatchObject({ code: 'not_running' });
    });

    it('calls the model once and creates one post, however often the job arrives', async () => {
      const id = await ready();
      const job = await queued(id);
      const posts = await postCount();
      const outcomes = await Promise.all([
        runDraftJob(context(), job),
        runDraftJob(context(), job),
        runDraftJob(context(), job),
      ]);
      expect(outcomes.sort()).toEqual(['done', 'stale', 'stale']);
      expect(await runDraftJob(context(), job)).toBe('stale');
      expect(completions()).toHaveLength(1);
      expect(await postCount()).toBe(posts + 1);
      expect(
        await db.select().from(schema.aiCalls).where(eq(schema.aiCalls.actorId, editor.id)),
      ).not.toHaveLength(0);
      // A second draft on the same topic gets the next free slug.
      expect((await postRow((await getBrief(db, id)).postId!)).slug).toBe('pump-sizing-2');
    });

    it('ignores a job that names nothing it could write', async () => {
      const id = await ready();
      const nothing = '00000000-0000-4000-8000-000000000000';
      expect(await runDraftJob(context(), { briefId: nothing, jobId: nothing })).toBe('stale');
      expect(await runDraftJob(context(), { briefId: id, jobId: nothing })).toBe('stale');
      expect(await runDraftJob(context(), { briefId: 'x', jobId: 'y' })).toBe('stale');
      expect(completions()).toHaveLength(0);
      expect((await getBrief(db, id)).status).toBe('draft');
    });

    it('records a failure with its reason, creates nothing, and tries again only when asked', async () => {
      const posts = await postCount();
      const cases: [Partial<BriefInput>, string, () => void][] = [
        [{ topic: 'Please refuse this' }, 'refused', () => {}],
        [{ topic: 'A long story' }, 'truncated', () => {}],
        [{ topic: 'Please garble this' }, 'bad_format', () => {}],
        [{}, 'billing', () => fake.state.noCredit.add('custom')],
      ];
      for (const [patch, reason, arrange] of cases) {
        fake.state.requests.length = 0;
        fake.state.noCredit.clear();
        arrange();
        const id = await ready(patch);
        const job = await queued(id);
        expect(await runDraftJob(context(), job), reason).toBe('failed');
        expect(await getBrief(db, id), reason).toMatchObject({
          status: 'failed',
          error: reason,
          postId: null,
        });
        expect(completions(), reason).toHaveLength(1);
        // The job is not run again on its own, and running it again does nothing.
        expect(await runDraftJob(context(), job), reason).toBe('stale');
        expect(completions(), reason).toHaveLength(1);
      }
      expect(await postCount()).toBe(posts);

      // A retry is a new generation: the brief can be changed first.
      fake.state.noCredit.clear();
      const id = await ready({ topic: 'Please garble this' });
      expect(await runDraftJob(context(), await queued(id))).toBe('failed');
      await saveBrief(db, id, brief({ topic: 'Seal types' }), editor);
      expect((await getBrief(db, id)).status).toBe('failed');
      const retry = await queued(id);
      expect(await getBrief(db, id)).toMatchObject({ status: 'queued', error: null });
      expect(await runDraftJob(context(), retry)).toBe('done');
      expect(await postCount()).toBe(posts + 1);
      expect((await audits('ai.draft_request', id)).length).toBe(2);
    });

    it('fails without calling when no model is set up or the month is spent', async () => {
      const id = await ready();
      await saveAiLimit(db, '0.01', admin);
      try {
        // The call's highest possible cost is more than a cent: refused before it is sent.
        expect(await runDraftJob(context(), await queued(id))).toBe('failed');
        expect((await getBrief(db, id)).error).toBe('cost_limit');
        expect(completions()).toHaveLength(0);
      } finally {
        await saveAiLimit(db, '', admin);
      }
      await saveAiDefaults(db, { writing: '', translation: '' }, admin);
      try {
        fake.state.requests.length = 0;
        const unset = await ready();
        expect(await runDraftJob(context(), await queued(unset))).toBe('failed');
        expect((await getBrief(db, unset)).error).toBe('not_configured');
        expect(completions()).toHaveLength(0);
      } finally {
        await saveAiDefaults(db, { writing: `${providerId}:gpt-6.2-sol`, translation: '' }, admin);
      }
    });

    it('keeps nothing of an answer that rich text does not have', async () => {
      const id = await ready({ topic: 'A hostile answer', linkLines: 'About us | /en/about' });
      expect(await runDraftJob(context(), await queued(id))).toBe('done');
      const stored = await postRow((await getBrief(db, id)).postId!);
      const body = JSON.stringify(stored.body);
      for (const gone of ['elsewhere', 'script', 'alert', 'onclick', 'image']) {
        expect(body, gone).not.toContain(gone);
      }
      // The words of a link the brief never gave stay, the link does not.
      expect(body).toContain('this offer');
      expect(body).toContain('"href":"/en/about"');
      expect(body.match(/"type":"link"/g)).toHaveLength(1);
    });

    // The allow-list of links (review of 1.3): a link of the body stays only when its address
    // is one the brief listed, compared as written — nothing that merely looks like it, starts
    // like it or would resolve to it. The stand-in links to every `linkprobe` line of the
    // outline; the site is https://www.example.com and the one link allowed is /en/blog/pumps.
    describe('the links a draft keeps', () => {
      const kept = [
        '/en/blog/pumps',
        '/en/blog/pumps/',
        '/en/blog/pumps?utm_source=ai#top',
        'https://www.example.com/en/blog/pumps',
        'https://www.example.com/en/blog/pumps/#top',
      ];
      const dropped = [
        // Another host that begins or is signed like the site's.
        'https://www.example.com.evil.com/en/blog/pumps',
        'https://www.example.comevil.com/en/blog/pumps',
        'https://www.example.com:8443/en/blog/pumps',
        'https://user@evil.com/en/blog/pumps',
        'https://www.example.com@evil.com/en/blog/pumps',
        'https://evil.com/en/blog/pumps',
        '//evil.com/en/blog/pumps',
        '//www.example.com/en/blog/pumps',
        // Paths a browser would resolve to somewhere else, or to the allowed one.
        '/en/blog/../blog/pumps/../../admin',
        '/en/blog/pumps/..',
        '/en/blog/pumps/../pumps',
        '/en/blog/./pumps',
        'https://www.example.com/en/blog/pumps/../../admin',
        // Percent-encoded spellings.
        '/en/blog/%70umps',
        '/en/blog/pumps%2F..',
        '/en/blog/pumps%2f..%2f..%2fadmin',
        '/en%2Fblog%2Fpumps',
        // Another language, another page, another scheme.
        '/de/blog/pumps',
        '/en/blog/pumps-2',
        '/en/blog',
        'en/blog/pumps',
        'javascript:alert',
        'javascript://www.example.com/en/blog/pumps',
        'data:text/html,/en/blog/pumps',
      ];
      const probes = [...kept, ...dropped];
      /** The link of each probe as the stored body has it: its address, or null without one. */
      const links = new Map<string, string | null>();

      beforeAll(async () => {
        const id = await ready({
          topic: 'Links that look allowed',
          outline: ['What it is', ...probes.map((href) => `linkprobe ${href}`)].join('\n'),
          linkLines: 'Pumps | /en/blog/pumps',
        });
        expect(await runDraftJob(context(), await queued(id))).toBe('done');
        // The model was shown every probe, and the one link it may use.
        const prompt = lastPrompt();
        for (const href of probes) expect(prompt).toContain(`linkprobe ${href}`);
        expect(prompt).toContain('- Pumps: /en/blog/pumps');
        const stored = await postRow((await getBrief(db, id)).postId!);
        const label = (n: number) => `probe-${String.fromCharCode(97 + n)}`;
        const walk = (node: unknown): void => {
          if (Array.isArray(node)) return node.forEach(walk);
          if (!node || typeof node !== 'object') return;
          const { text, marks, content } = node as {
            text?: string;
            marks?: { type: string; attrs?: { href?: string } }[];
            content?: unknown;
          };
          const n = probes.findIndex((_, index) => text === label(index));
          if (n >= 0) {
            links.set(probes[n]!, marks?.find((mark) => mark.type === 'link')?.attrs?.href ?? null);
          }
          walk(content);
        };
        walk(stored.body);
      });

      it('finds the words of every probe in the body', () => {
        expect([...links.keys()].sort()).toEqual([...probes].sort());
      });

      it.each(kept)('keeps the allowed link, as the brief wrote it: %s', (href) => {
        expect(links.get(href)).toBe('/en/blog/pumps');
      });

      it.each(dropped)('keeps the words and not the link: %s', (href) => {
        expect(links.has(href)).toBe(true);
        expect(links.get(href)).toBeNull();
      });
    });

    it('throws an answer away that arrives after the generation was cancelled', async () => {
      const posts = await postCount();
      const id = await ready();
      const job = await queued(id);
      // Cancelled while it waits: the job finds nothing to do and calls nothing.
      await cancelDraft(db, id, editor);
      expect(await getBrief(db, id)).toMatchObject({ status: 'draft', error: null });
      expect(await runDraftJob(context(), job)).toBe('stale');
      expect(completions()).toHaveLength(0);

      // Cancelled while the model writes: the call is made, its answer is not kept.
      const second = await queued(id);
      const cancelling: AiTransport = async (request) => {
        const reply = await services.transport(request);
        if (request.url.endsWith('chat/completions')) await cancelDraft(db, id, admin);
        return reply;
      };
      expect(
        await runDraftJob(context({ services: { ...services, transport: cancelling } }), second),
      ).toBe('discarded');
      expect(completions()).toHaveLength(1);
      expect(await postCount()).toBe(posts);
      expect(await getBrief(db, id)).toMatchObject({ status: 'draft', postId: null });
      expect((await audits('ai.draft_cancel', id)).map((a) => a.details)).toEqual([
        { was: 'running' },
        { was: 'queued' },
      ]);

      // Asked again while the first is still writing: only the new one counts.
      const third = await queued(id);
      let fourth: { briefId: string; jobId: string } | undefined;
      const replacing: AiTransport = async (request) => {
        const reply = await services.transport(request);
        if (!fourth && request.url.endsWith('chat/completions')) {
          await cancelDraft(db, id, editor);
          fourth = await queued(id);
        }
        return reply;
      };
      expect(
        await runDraftJob(context({ services: { ...services, transport: replacing } }), third),
      ).toBe('discarded');
      expect(await postCount()).toBe(posts);
      expect(await runDraftJob(context(), fourth!)).toBe('done');
      expect(await postCount()).toBe(posts + 1);
    });

    it('does not write for someone who may no longer ask, or with the module off', async () => {
      const posts = await postCount();
      const writerRole = await createRole(db, {
        key: 'writer',
        name: 'Writer',
        permissions: ['posts.edit'],
      });
      const person = {
        id: await createUser(db, {
          email: 'leaving@example.com',
          displayName: 'Leaving',
          password: 'a third long password',
          roleId: editorRole,
          locale: 'en',
        }),
        ip: '203.0.113.9',
      };
      const setRole = (roleId: string) =>
        db.update(schema.users).set({ roleId }).where(eq(schema.users.id, person.id));

      // Lost the permission to use AI.
      const first = await ready({}, person);
      const firstJob = await queued(first, person);
      await setRole(writerRole);
      expect(await runDraftJob(context(), firstJob)).toBe('failed');
      expect((await getBrief(db, first)).error).toBe('not_allowed');
      await setRole(editorRole);

      // Disabled.
      const second = await ready({}, person);
      const secondJob = await queued(second, person);
      await db
        .update(schema.users)
        .set({ disabledAt: new Date() })
        .where(eq(schema.users.id, person.id));
      expect(await runDraftJob(context(), secondJob)).toBe('failed');
      expect((await getBrief(db, second)).error).toBe('not_allowed');

      // The module went off while the job waited.
      const third = await ready();
      const thirdJob = await queued(third);
      await switchModule(db, registry, { id: 'ai', enabled: false }, admin);
      try {
        expect(await runDraftJob(context(), thirdJob)).toBe('failed');
        expect((await getBrief(db, third)).error).toBe('module_off');
      } finally {
        await switchModule(db, registry, { id: 'ai', enabled: true }, admin);
      }
      expect(completions()).toHaveLength(0);
      expect(await postCount()).toBe(posts);
    });

    it('closes a generation whose worker stopped after 20 minutes', async () => {
      const id = await ready();
      const job = await queued(id);
      const waiting = await ready();
      await queued(waiting);
      const now = Date.now();
      expect(await failStaleDrafts(db, new Date(now + 19 * 60_000))).toBe(0);
      // One that only waits its turn is left alone for hours (docs/adr/0081, B2).
      expect(await failStaleDrafts(db, new Date(now + 21 * 60_000))).toBe(0);
      // Taken by a worker that then went away.
      await db
        .update(schema.aiBriefs)
        .set({ status: 'running', startedAt: new Date(now) })
        .where(eq(schema.aiBriefs.id, id));
      const later = new Date(now + 21 * 60_000);
      expect(await getBrief(db, id, later)).toMatchObject({
        status: 'failed',
        error: 'interrupted',
      });
      expect((await listBriefs(db, later)).find((entry) => entry.id === waiting)).toMatchObject({
        status: 'queued',
      });
      const muchLater = new Date(now + (AI_BRIEF_LIMITS.queuedStaleMinutes + 1) * 60_000);
      expect((await listBriefs(db, muchLater)).find((entry) => entry.id === waiting)).toMatchObject(
        {
          status: 'failed',
          error: 'interrupted',
        },
      );
      // The job, should it still arrive, writes nothing; a person asks again.
      expect(await runDraftJob(context(), job)).toBe('stale');
      expect(completions()).toHaveLength(0);
      expect(await runDraftJob(context(), await queued(id))).toBe('done');
    });

    // C11 (docs/adr/0081)
    it('records a failure nobody foresaw instead of leaving the generation running', async () => {
      const id = await ready();
      const job = await queued(id);
      const broken = new Proxy(context().registry, {
        get(target, key, receiver) {
          if (key === 'all') {
            return () => {
              throw new Error('boom');
            };
          }
          return Reflect.get(target, key, receiver);
        },
      });
      expect(await runDraftJob(context({ registry: broken }), job)).toBe('failed');
      expect(await getBrief(db, id)).toMatchObject({ status: 'failed', error: 'internal' });
      expect(await runDraftJob(context(), await queued(id))).toBe('done');
    });

    it('leaves the post alone when its record is deleted, and the record when its post is', async () => {
      const id = await ready({ topic: 'Bearing care' });
      expect(await runDraftJob(context(), await queued(id))).toBe('done');
      const { postId } = await getBrief(db, id);
      const other = await ready({ topic: 'Valve care' });
      expect(await runDraftJob(context(), await queued(other))).toBe('done');
      const otherPost = (await getBrief(db, other)).postId!;

      await deleteBrief(db, id, admin);
      expect((await postRow(postId!)).title).toBe('Bearing care: a practical guide');
      expect(await altSuggestionsOf(db, postId!)).toEqual([]);

      await deletePost(db, otherPost, admin);
      expect(await getBrief(db, other)).toMatchObject({ status: 'done', postId: null });
      const copy = await copyBrief(db, other, editor);
      expect(await getBrief(db, copy)).toMatchObject({ topic: 'Valve care', status: 'draft' });
    });

    it('writes in the language of the brief', async () => {
      const id = await ready({ topic: 'Pumpenauswahl', locale: 'de' });
      expect(await runDraftJob(context(), await queued(id))).toBe('done');
      expect(lastPrompt()).toContain('German (de)');
      // The item is not live in German: nothing of it goes in.
      const { postId } = await getBrief(db, id);
      expect((await postRow(postId!, 'de')).source).toBe('ai');
    });
  });

  // Chapter 14, "核实提示"; docs/adr/0077.
  describe('the check of figures and standard numbers', () => {
    /** A draft that states figures: some the grounding holds, some nothing holds. */
    async function figures(more: Partial<BriefInput> = {}) {
      const id = await ready({
        topic: 'Pump duty unsourced',
        catalogItems: [itemId],
        outline: 'What it is\n- More than 500 customers rely on it',
        linkLines: 'Tank sizes up to 8000 l | /en/tanks',
        ...more,
      });
      expect(await runDraftJob(context(), await queued(id))).toBe('done');
      return { id, postId: (await getBrief(db, id)).postId! };
    }
    const content = async (postId: string, locale = 'en') => {
      const saved = await getPostTranslation(db, postId, locale);
      return { ...saved, description: saved.seo.metaDescription };
    };
    const refused = async (run: Promise<unknown>) => {
      try {
        await run;
      } catch (error) {
        if (error instanceof AiCheckError) return error.code;
        throw error;
      }
      throw new Error('expected an AiCheckError');
    };

    it('holds the facts, the specifications, the links and the brief as the model got them', async () => {
      const { id, postId } = await figures();
      expect((await row(id)).grounding?.links).toContain('- Tank sizes up to 8000 l: /en/tanks');
      const check = await draftCheckOf(db, postId, 'en');
      expect(check?.verified).toEqual([]);
      // The fact, the item's specification, the outline and the written link.
      expect(check?.index.standards).toHaveProperty('ISO 9001');
      expect(check?.index.numbers['50']).toEqual(['l/min']);
      expect(check?.index.numbers).toHaveProperty('500');
      expect(check?.index.numbers['8000']).toEqual(['l']);

      // 50 l/min, ISO 9001 and the 500 customers have grounds; a year and a count of steps
      // are no claims. What is left has none.
      const claims = postClaims(await content(postId), check!.index);
      expect(claims.map(({ key, fields, count }) => ({ key, fields, count }))).toEqual([
        { key: 'n:75:bar', fields: ['excerpt', 'body'], count: 3 },
        { key: 's:EN 12345', fields: ['body'], count: 1 },
        { key: 's:IP67', fields: ['body'], count: 1 },
      ]);
      expect(openClaims(check, await content(postId))).toBe(3);

      // Later changes of the facts change nothing: the grounding is the one of that moment.
      const factId = await saveFact(
        db,
        { id: '', group: 'products', name: 'Pressure', text: 'Up to 75 bar.' },
        admin,
      );
      expect(openClaims(await draftCheckOf(db, postId, 'en'), await content(postId))).toBe(3);
      await removeFact(db, factId.id, admin);
    });

    it('counts the brief only when it says so', async () => {
      const { postId } = await figures({ outline: 'What it is\n- A direct answer' });
      const claims = postClaims(
        await content(postId),
        (await draftCheckOf(db, postId, 'en'))!.index,
      );
      expect(claims.map((claim) => claim.key)).toContain('n:500:');
    });

    it('follows the text: corrected figures are gone, new ones without grounds appear', async () => {
      const { postId } = await figures();
      const saved = await getPostTranslation(db, postId, 'en');
      await savePost(
        media,
        postId,
        'en',
        {
          title: saved.title,
          slug: saved.slug,
          excerpt: 'Rated for 50 l/min.',
          body: doc('It delivers 50 l/min at 6 bar and weighs 120 kg. Meets ISO 9001.'),
          keyTakeaways: saved.keyTakeaways,
          seo: saved.seo,
        },
        editor,
      );
      const check = await draftCheckOf(db, postId, 'en');
      expect(postClaims(await content(postId), check!.index).map((claim) => claim.key)).toEqual([
        'n:6:bar',
        'n:120:kg',
      ]);
    });

    it('keeps what someone checked by hand, by the claim, and takes it back', async () => {
      const { id, postId } = await figures();
      expect(
        await setClaimVerified(db, postId, 'en', { key: 'n:75:bar', verified: true }, editor),
      ).toEqual(['n:75:bar']);
      // Once more changes nothing and writes nothing.
      await setClaimVerified(db, postId, 'en', { key: 'n:75:bar', verified: true }, editor);
      await setClaimVerified(db, postId, 'en', { key: 's:IP67', verified: true }, admin);
      expect((await row(id)).verifiedClaims).toEqual(['n:75:bar', 's:IP67']);
      const check = await draftCheckOf(db, postId, 'en');
      expect(openClaims(check, await content(postId))).toBe(1);
      expect(await audits('posts.ai_claim_verify', postId)).toHaveLength(2);
      expect((await audits('posts.ai_claim_verify', postId)).at(-1)).toMatchObject({
        actorName: 'Eddie Editor',
        details: { locale: 'en', claim: 'n:75:bar' },
      });

      expect(
        await setClaimVerified(db, postId, 'en', { key: 'n:75:bar', verified: false }, editor),
      ).toEqual(['s:IP67']);
      await setClaimVerified(db, postId, 'en', { key: 'n:75:bar', verified: false }, editor);
      expect(await audits('posts.ai_claim_unverify', postId)).toHaveLength(1);
      expect(openClaims(await draftCheckOf(db, postId, 'en'), await content(postId))).toBe(2);

      // Only the key of a claim, only for a draft that has a record.
      for (const key of ['', 'bar', 'n:75:bar\nx', '<script>', 5, null]) {
        expect(
          await refused(setClaimVerified(db, postId, 'en', { key, verified: true }, editor)),
        ).toBe('invalid');
      }
      expect(
        await refused(
          setClaimVerified(db, postId, 'de', { key: 's:IP67', verified: true }, editor),
        ),
      ).toBe('not_found');
      expect(
        await refused(
          setClaimVerified(db, linkedPost, 'en', { key: 's:IP67', verified: true }, editor),
        ),
      ).toBe('not_found');
      expect(
        await refused(setClaimVerified(db, 'x', 'en', { key: 's:IP67', verified: true }, editor)),
      ).toBe('not_found');
    });

    it('keeps at most 500 verifications', async () => {
      const { id, postId } = await figures();
      await db
        .update(schema.aiBriefs)
        .set({ verifiedClaims: Array.from({ length: 500 }, (_, i) => `n:${i + 1000}:`) })
        .where(eq(schema.aiBriefs.id, id));
      expect(
        await refused(
          setClaimVerified(db, postId, 'en', { key: 's:IP67', verified: true }, editor),
        ),
      ).toBe('limit');
      // Taking one back still works.
      expect(
        await setClaimVerified(db, postId, 'en', { key: 'n:1000:', verified: false }, editor),
      ).toHaveLength(499);
    });

    it('has nothing to check without the record, or for a copy in another language', async () => {
      const { id, postId } = await figures();
      await createPostTranslation(
        media,
        postId,
        { locale: 'de', title: 'Pumpen', slug: 'pumpen-kopie', copyFrom: 'en' },
        editor,
      );
      expect((await postRow(postId, 'de')).source).toBe('ai');
      expect(await draftCheckOf(db, postId, 'de')).toBeNull();
      expect(openClaims(null, await content(postId))).toBe(0);
      expect(await draftCheckOf(db, linkedPost, 'en')).toBeNull();
      expect(await draftCheckOf(db, 'x', 'en')).toBeNull();
      await deleteBrief(db, id, admin);
      expect(await draftCheckOf(db, postId, 'en')).toBeNull();
    });

    it('records how many were open at the review, and leaves no trace in what is published', async () => {
      const { id, postId } = await figures();
      await setClaimVerified(db, postId, 'en', { key: 'n:75:bar', verified: true }, editor);
      const open = openClaims(await draftCheckOf(db, postId, 'en'), await content(postId));
      await reviewPost(db, postId, 'en', admin, open);
      expect((await audits('posts.ai_review', postId))[0]).toMatchObject({
        details: { locale: 'en', openClaims: 2 },
      });
      await publishPost(db, postId, 'en', admin);

      // The post as stored, its revisions, the Delivery API and the preview: the text as the
      // model wrote it, and nothing of the marks, the verifications or the grounding.
      const delivery = await deliveryContext({
        db,
        storage: media.storage,
        origin: 'https://cms.example.com',
        registry,
      });
      const { slug } = await postRow(postId);
      const revisions = await postRevisions(db, postId, 'en');
      expect(revisions.length).toBeGreaterThan(0);
      const outputs = {
        stored: await postRow(postId),
        revision: await getPostRevision(db, postId, 'en', revisions[0]!.id),
        delivered: await deliveredPost(delivery, slug, new URLSearchParams({ locale: 'en' })),
        preview: await postForPreview(delivery, postId, 'en'),
      };
      for (const [name, output] of Object.entries(outputs)) {
        const text = JSON.stringify(output);
        expect(text, name).toContain('75 bar');
        for (const trace of ['flagged', 'verified', 'grounding', 'n:75:bar', 's:IP67', '<mark']) {
          expect(text, `${name}: ${trace}`).not.toContain(trace);
        }
      }
      expect((await row(id)).verifiedClaims).toEqual(['n:75:bar']);
    });
  });
});
