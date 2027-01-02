// AI translation (chapter 14, "翻译", "翻译的调用与写入", "审核", "译文的核实提示",
// "图片说明建议", "可能已过时"; docs/adr/0078): one language of a post, a page or a catalog
// item into another, as a draft that must be reviewed; one run per job whatever happens to
// the job; nothing written when anything fails; and nothing of a model's answer in the content
// but words. The providers are a stand-in on this machine (e2e/fake-ai.ts). Needs a PostgreSQL
// server (TEST_DATABASE_URL).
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
  type AiTranslationType,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AI_TRANSLATION_LIMITS } from '#lib/ai.ts';
import { listAudit } from '../../audit.ts';
import type { PublishQueue } from '../../content/schedules.ts';
import { initializeInstance } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { runScheduledPublication } from '../../scheduled-publishing.ts';
import { parseEncryptionKey } from '../../security/crypto.ts';
import { createCategory } from '../catalog/categories.ts';
import { CatalogError } from '../catalog/errors.ts';
import {
  copyItem,
  createItem,
  createItemTranslation,
  discardItemCopy,
  getItem,
  getItemTranslation,
  keepItemTranslation,
  listItems,
  publishItem,
  reviewItem,
  saveItem,
} from '../catalog/items.ts';
import type { MediaContext } from '../media/library.ts';
import type { BlockOffer } from '../pages/blocks.ts';
import { PageError } from '../pages/errors.ts';
import {
  createPage,
  createTranslation,
  discardWorkingCopy,
  getPage,
  getTranslation,
  keepPageTranslation,
  listPages,
  publishPage,
  reviewPage,
  saveTranslation,
} from '../pages/pages.ts';
import { PostError } from '../posts/errors.ts';
import {
  createPost,
  createPostTranslation,
  deletePostTranslation,
  discardPostCopy,
  getPost,
  getPostTranslation,
  keepPostTranslation,
  listPosts,
  publishPost,
  reviewPost,
  savePost,
} from '../posts/posts.ts';
import { createUser } from '../users/accounts.ts';
import { checkedTransport } from './adapters.ts';
import { postClaims, ungroundedClaims } from '#lib/ai-grounding.ts';
import { aiPing } from './calls.ts';
import { saveKeepTerms } from './facts.ts';
import {
  AiCheckError,
  aiCheckOf,
  contentClaims,
  openContentClaims,
  setContentClaimVerified,
} from './grounding.ts';
import { saveAiDefaults, saveAiProvider, testAiProvider, type AiServices } from './providers.ts';
import {
  adoptAltSuggestion,
  AiTranslationProblem,
  altSuggestionsFor,
  cancelTranslation,
  deleteTranslationRecord,
  failStaleTranslations,
  listTranslations,
  requestTranslations,
  retryTranslation,
  runTranslationJob,
  translationsOf,
  type TranslationJobContext,
  type TranslationRequest,
} from './translation.ts';

import { createFakeAi, type FakeAi } from '../../../../../../../e2e/fake-ai.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);
const encryptionKey = parseEncryptionKey(Buffer.alloc(32, 9).toString('base64'));

async function problem(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    if (error instanceof AiTranslationProblem) {
      return { code: error.code, fields: error.fields, locales: error.locales };
    }
    throw error;
  }
  throw new Error('expected an AiTranslationProblem');
}

async function codeOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (
      error instanceof PostError ||
      error instanceof PageError ||
      error instanceof CatalogError ||
      error instanceof AiCheckError
    ) {
      return error.code;
    }
    throw error;
  }
  throw new Error('expected a refusal');
}

const text = (value: string, marks?: unknown[]) => ({
  type: 'text' as const,
  text: value,
  ...(marks && { marks }),
});
const paragraph = (...content: unknown[]) => ({ type: 'paragraph' as const, content });
const doc = (...content: unknown[]) => ({ type: 'doc' as const, content });
const link = { type: 'link', attrs: { href: '/en/pumps' } };

describe.skipIf(!baseUrl)('ai translation', { timeout: 180_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let media: MediaContext;
  let fake: FakeAi;
  let services: AiServices;
  let admin: { id: string; ip: string };
  let editor: { id: string; ip: string };
  let categoryId: string;
  let n = 0;

  const offer: BlockOffer = {
    blocks: ['hero', 'rich-text', 'stats', 'text-media'],
    modules: new Set(['pages', 'media']),
    businessTypes: new Set(),
  };

  /** Jobs as they were sent. */
  const sent: { translationId: string; jobId: string }[] = [];
  const jobs = {
    async send(_name: string, data: { translationId: string; jobId: string }) {
      sent.push(data);
      return 'job';
    },
  } as unknown as Parameters<typeof requestTranslations>[1];

  const context = (more: Partial<TranslationJobContext> = {}): TranslationJobContext => ({
    db,
    services,
    registry,
    ...more,
  });
  const completions = () => fake.state.requests.filter((r) => r.call === 'complete');
  const prompts = () =>
    completions().map((r) => (r.body!.messages as { content: string }[]).at(-1)!.content);
  const record = async (id: string) =>
    (await db.select().from(schema.aiTranslations).where(eq(schema.aiTranslations.id, id)))[0]!;
  const audits = async (action: string, targetId: string) =>
    (await listAudit(db, { limit: 500 })).filter(
      (a) => a.action === action && a.targetId === targetId,
    );

  /** Asks for translations and hands back the jobs the worker would get. */
  async function ask(
    type: AiTranslationType,
    entityId: string,
    to: string[] = ['de'],
    more: Partial<TranslationRequest> = {},
    actor = editor,
  ) {
    const before = sent.length;
    await requestTranslations(
      db,
      jobs,
      { type, entityId, from: 'en', to, overwrite: false, ...more },
      actor,
    );
    return sent.slice(before);
  }
  /** Asks for one translation and runs it. */
  async function translate(
    type: AiTranslationType,
    entityId: string,
    more: Partial<TranslationRequest> = {},
  ) {
    const [job] = await ask(type, entityId, ['de'], more);
    const outcome = await runTranslationJob(context(), job!);
    return { job: job!, outcome, record: await record(job!.translationId) };
  }

  const postInput = (title: string, more: Record<string, unknown> = {}) => ({
    title,
    slug: `post-${n}`,
    excerpt: 'How to size a pump.',
    body: doc(
      { type: 'heading', attrs: { level: 2 }, content: [text('Why it matters')] },
      paragraph(text('See '), text('our range', [link]), text(' of 50 l/min pumps.')),
    ),
    keyTakeaways: ['Start with the flow.'],
    seo: {
      metaTitle: 'Pump sizing guide',
      metaDescription: 'All about pump sizing.',
      canonical: 'https://www.example.com/en/canonical',
      keywords: ['pump sizing'],
    },
    ...more,
  });
  /** A post with an English version, saved (and published when asked). */
  async function post(title = 'Pump sizing', more: Record<string, unknown> = {}, live = false) {
    n += 1;
    const id = await createPost(media, { locale: 'en', title, slug: `post-${n}` }, admin);
    await savePost(media, id, 'en', postInput(title, more), admin, {
      ...(live && { status: 'publish' as const }),
    });
    return id;
  }
  const pageInput = (title: string, slug: string, more: Record<string, unknown> = {}) => ({
    title,
    slug,
    seo: { metaDescription: 'What we do.' },
    blocks: [
      {
        type: 'hero',
        data: {
          title: 'We keep plants running',
          buttons: [{ label: 'Contact us', url: '/en/contact' }],
        },
      },
      { type: 'stats', data: { items: [{ value: '1200', unit: 'pumps', label: 'installed' }] } },
      {
        type: 'rich-text',
        data: { title: 'Details', body: doc(paragraph(text('Rated for 16 bar.'))) },
      },
    ],
    ...more,
  });
  async function page(title = 'Services', more: Record<string, unknown> = {}, live = false) {
    n += 1;
    const slug = `page-${n}`;
    const id = await createPage(media, { locale: 'en', title, slug }, admin);
    await saveTranslation(media, id, 'en', pageInput(title, slug, more), admin, {
      offer,
      ...(live && { status: 'publish' as const }),
    });
    return id;
  }
  const itemInput = (name: string, slug: string, more: Record<string, unknown> = {}) => ({
    name,
    slug,
    description: doc(paragraph(text('A compact pump for small plants.'))),
    applications: ['Water treatment'],
    seo: { summary: 'The small one.' },
    ...more,
  });
  async function item(name = 'Pump A1', more: Record<string, unknown> = {}, live = false) {
    n += 1;
    const slug = `item-${n}`;
    const id = await createItem(media, { locale: 'en', name, slug, categoryId }, admin);
    await saveItem(media, id, 'en', itemInput(name, slug, more), admin, {
      ...(live && { status: 'publish' as const }),
    });
    return id;
  }

  beforeAll(async () => {
    fake = createFakeAi();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', () => resolve()));
    const prefix = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/ai`;
    services = { encryptionKey, transport: checkedTransport(prefix), localPrefix: prefix };

    pool = createPool(await freshTestDatabase(baseUrl!, 'aitranslation'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example Pumps',
      contentLanguages: ['en', 'de', 'fr'],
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
    editor = {
      id: await createUser(db, {
        email: 'editor@example.com',
        displayName: 'Eddie Editor',
        password: 'another long password',
        roleId: role!.id,
        locale: 'en',
      }),
      ip: '203.0.113.8',
    };
    root = await mkdtemp(join(tmpdir(), 'bluepax-aitranslation-'));
    media = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };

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

    const [type] = await db
      .insert(schema.catalogTypes)
      .values({ key: 'products', name: { en: 'Products' }, sortOrder: 10 })
      .onConflictDoUpdate({ target: schema.catalogTypes.key, set: { sortOrder: 10 } })
      .returning({ id: schema.catalogTypes.id });
    categoryId = await createCategory(
      db,
      { typeId: type!.id, locale: 'en', name: 'Pumps', slug: 'pumps' },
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

  describe('a post', () => {
    it('gets a new language version: a draft by AI, with the words translated and nothing else changed', async () => {
      const id = await post();
      const { outcome, record: done, job } = await translate('post', id);
      expect(outcome).toBe('done');
      expect(done).toMatchObject({
        status: 'done',
        error: null,
        jobId: null,
        created: true,
        callsTotal: 1,
        callsDone: 1,
        sourceLocale: 'en',
        targetLocale: 'de',
        title: 'Pump sizing',
        requestedBy: editor.id,
      });
      expect(completions()).toHaveLength(1);

      const german = await getPostTranslation(db, id, 'de');
      expect(german).toMatchObject({
        status: 'draft',
        source: 'ai',
        aiReview: null,
        stale: null,
        title: '[de] Pump sizing',
        // What the model gave for the address, made legal.
        slug: 'de-pump-sizing',
        excerpt: '[de] How to size a pump.',
        keyTakeaways: ['[de] Start with the flow.'],
      });
      expect(german.seo).toMatchObject({
        metaTitle: '[de] Pump sizing guide',
        metaDescription: '[de] All about pump sizing.',
        keywords: ['[de] pump sizing'],
        // Not carried over: the address of another language.
        canonical: '',
      });
      const body = german.body as { content: { type: string; content: unknown[] }[] };
      expect(body.content.map((node) => node.type)).toEqual(['heading', 'paragraph']);
      expect(body.content[0]!.content).toEqual([text('[de] Why it matters')]);
      expect(body.content[1]!.content).toEqual([
        text('[de] See '),
        expect.objectContaining({ text: 'our range', marks: [expect.objectContaining(link)] }),
        text(' of 50 l/min pumps.'),
      ]);
      expect((await getPost(db, id)).translations.find((t) => t.locale === 'de')).toMatchObject({
        ai: 'draft',
        stale: false,
      });

      // The prompt: the template with both languages, the words not to translate, the
      // numbered fields, and the output format the system adds.
      const [prompt] = prompts();
      expect(prompt).toContain('from English (en) into German (de)');
      expect(prompt).toContain('HydroMax');
      expect(prompt).toContain('<field id="1">Pump sizing</field>');
      expect(prompt).toContain('See <m1>our range</m1> of 50 l/min pumps.');
      expect(prompt).toContain('kind="slug">Pump sizing</field>');
      expect(prompt).toContain('Answer format.');
      // The call is counted under translation.
      const calls = await db.select().from(schema.aiCalls);
      expect(calls.at(-1)).toMatchObject({ purpose: 'translation', status: 'ok' });

      expect((await audits('ai.translation_request', id))[0]?.details).toMatchObject({
        from: 'en',
        to: ['de'],
      });
      expect((await audits('posts.translation_create', id))[0]?.details).toMatchObject({
        locale: 'de',
        source: 'ai',
        translatedFrom: 'en',
        translationId: job.translationId,
      });
    });

    it('cannot be published or scheduled before someone who may publish confirms the review', async () => {
      const id = await post();
      await translate('post', id);
      expect(await codeOf(publishPost(db, id, 'de', admin))).toBe('ai_unreviewed');
      expect(
        await codeOf(
          savePost(media, id, 'de', { ...postInput('x'), slug: 'de-x' }, admin, {
            status: 'publish',
          }),
        ),
      ).toBe('ai_unreviewed');
      await reviewPost(db, id, 'de', admin);
      await publishPost(db, id, 'de', admin);
      expect(await getPostTranslation(db, id, 'de')).toMatchObject({
        status: 'published',
        source: 'ai',
      });
    });

    it('translates once however often the job arrives, and each language on its own', async () => {
      const id = await post();
      const [german, french] = await ask('post', id, ['de', 'fr']);
      expect(await translationsOf(db, 'post', id)).toHaveLength(2);
      expect(await runTranslationJob(context(), german!)).toBe('done');
      expect(await runTranslationJob(context(), german!)).toBe('stale');
      expect(completions()).toHaveLength(1);
      // The other language fails by itself.
      fake.state.down.add('custom');
      expect(await runTranslationJob(context(), french!)).toBe('failed');
      expect(await record(french!.translationId)).toMatchObject({
        status: 'failed',
        error: 'unavailable',
      });
      expect((await getPost(db, id)).translations.map((t) => t.locale)).toEqual(['de', 'en']);
      // Nothing is retried on its own; a person asks again, and the old record goes.
      fake.state.down.clear();
      await retryTranslation(db, jobs, french!.translationId, false, editor);
      expect(await runTranslationJob(context(), sent.at(-1)!)).toBe('done');
      const records = await translationsOf(db, 'post', id);
      expect(records.map((r) => [r.to, r.status]).sort()).toEqual([
        ['de', 'done'],
        ['fr', 'done'],
      ]);
      expect((await getPostTranslation(db, id, 'fr')).title).toBe('[fr] Pump sizing');
    });

    it('refuses what cannot be translated, and a second run into the same language', async () => {
      const id = await post();
      const request = (more: Partial<TranslationRequest>) =>
        problem(
          requestTranslations(
            db,
            jobs,
            { type: 'post', entityId: id, from: 'en', to: ['de'], overwrite: false, ...more },
            editor,
          ),
        );
      expect(await request({ from: 'fr' })).toMatchObject({ code: 'invalid', fields: ['from'] });
      expect(await request({ from: 'xx' })).toMatchObject({ code: 'invalid', fields: ['from'] });
      expect(await request({ to: [] })).toMatchObject({ code: 'invalid', fields: ['to'] });
      expect(await request({ to: ['en'] })).toMatchObject({ code: 'invalid', fields: ['to'] });
      expect(await request({ to: ['de', 'xx'] })).toMatchObject({ fields: ['to'] });
      expect(await request({ entityId: 'nonsense' })).toMatchObject({ code: 'not_found' });
      expect(await request({ type: 'tag' as never })).toMatchObject({ code: 'not_found' });
      expect(sent).toHaveLength(0);
      await ask('post', id);
      expect(await request({})).toMatchObject({ code: 'running', locales: ['de'] });
    });

    it('writes nothing when the run is cancelled, also while the model answers', async () => {
      const id = await post();
      const [job] = await ask('post', id);
      await cancelTranslation(db, job!.translationId, editor);
      expect(await runTranslationJob(context(), job!)).toBe('stale');
      expect(completions()).toHaveLength(0);
      expect(await record(job!.translationId)).toMatchObject({
        status: 'failed',
        error: 'cancelled',
      });
      expect(await problem(cancelTranslation(db, job!.translationId, editor))).toMatchObject({
        code: 'not_running',
      });

      // Cancelled between the request and the answer: the answer is thrown away.
      const [second] = await ask('post', id);
      const cancelling: TranslationJobContext = context({
        services: {
          ...services,
          transport: async (request) => {
            const answer = await services.transport(request);
            await cancelTranslation(db, second!.translationId, editor);
            return answer;
          },
        },
      });
      expect(await runTranslationJob(cancelling, second!)).toBe('discarded');
      expect((await getPost(db, id)).translations.map((t) => t.locale)).toEqual(['en']);
    });

    it('fails as a whole and writes nothing when the answer is not what was asked for', async () => {
      const cases: [string, Record<string, unknown>, string][] = [
        ['no fields', { excerpt: 'Please garble this.' }, 'bad_format'],
        ['a field missing', { excerpt: 'Please dropfield here.' }, 'bad_format'],
        ['cut off', { excerpt: 'A long story.' }, 'truncated'],
        ['declined', { excerpt: 'Please refuse.' }, 'refused'],
      ];
      for (const [name, more, error] of cases) {
        const id = await post('Pump sizing', more);
        const { outcome, record: failed } = await translate('post', id);
        expect(outcome, name).toBe('failed');
        expect(failed, name).toMatchObject({ status: 'failed', error, jobId: null });
        expect((await getPost(db, id)).translations.map((t) => t.locale)).toEqual(['en']);
      }
    });

    it('keeps out whatever a model adds besides words', async () => {
      const id = await post('Pump sizing', {
        body: doc(paragraph(text('A hostile line with '), text('a link', [link]), text('.'))),
      });
      expect((await translate('post', id)).outcome).toBe('done');
      const german = await getPostTranslation(db, id, 'de');
      const stored = JSON.stringify(german);
      expect(stored).not.toContain('<script');
      expect(stored).not.toContain('elsewhere.example');
      expect(stored).not.toContain('<m99>');
      const body = german.body as { content: { content: { marks?: unknown[] }[] }[] };
      const marked = body.content[0]!.content.filter((node) => node.marks);
      expect(marked).toEqual([
        expect.objectContaining({ text: 'a link', marks: [expect.objectContaining(link)] }),
      ]);
    });

    // B6 (docs/adr/0081): formatting the answer gets wrong fails the run; nothing is written.
    it('fails when the answer carries a numbered tag the source does not have', async () => {
      const id = await post('Pump sizing', {
        body: doc(paragraph(text('A badmark line with '), text('a link', [link]), text('.'))),
      });
      const { outcome, record: failed } = await translate('post', id);
      expect(outcome).toBe('failed');
      expect(failed).toMatchObject({ error: 'bad_format' });
      expect((await getPost(db, id)).translations.map((t) => t.locale)).toEqual(['en']);
    });

    it('does not translate for who may not, or with the module off', async () => {
      const id = await post();
      const [job] = await ask('post', id);
      await switchModule(db, registry, { id: 'ai', enabled: false }, admin);
      try {
        expect(await runTranslationJob(context(), job!)).toBe('failed');
        expect((await record(job!.translationId)).error).toBe('module_off');
      } finally {
        await switchModule(db, registry, { id: 'ai', enabled: true }, admin);
      }
      const [second] = await ask('post', id);
      await db
        .update(schema.users)
        .set({ disabledAt: new Date() })
        .where(eq(schema.users.id, editor.id));
      try {
        expect(await runTranslationJob(context(), second!)).toBe('failed');
        expect((await record(second!.translationId)).error).toBe('not_allowed');
      } finally {
        await db
          .update(schema.users)
          .set({ disabledAt: null })
          .where(eq(schema.users.id, editor.id));
      }
      expect(completions()).toHaveLength(0);
    });

    it('fails when the source went, or the target appeared, while it waited', async () => {
      const id = await post();
      const [job] = await ask('post', id);
      await createPostTranslation(
        media,
        id,
        { locale: 'de', title: 'Von Hand', slug: 'hand' },
        admin,
      );
      expect(await runTranslationJob(context(), job!)).toBe('failed');
      expect((await record(job!.translationId)).error).toBe('target_changed');
      expect((await getPostTranslation(db, id, 'de')).title).toBe('Von Hand');
      expect(completions()).toHaveLength(0);

      const [french] = await ask('post', id, ['fr'], { from: 'de' });
      await deletePostTranslation(db, id, 'de', admin);
      expect(await runTranslationJob(context(), french!)).toBe('failed');
      expect((await record(french!.translationId)).error).toBe('source_gone');
    });

    it('replaces the text of a language that exists only when that was confirmed', async () => {
      const id = await post();
      await createPostTranslation(
        media,
        id,
        { locale: 'de', title: 'Von Hand', slug: 'von-hand' },
        admin,
      );
      await savePost(
        media,
        id,
        'de',
        {
          ...postInput('Von Hand'),
          slug: 'von-hand',
          seo: { canonical: 'https://www.example.com/de/eigene' },
        },
        admin,
      );
      expect(
        await problem(
          requestTranslations(
            db,
            jobs,
            { type: 'post', entityId: id, from: 'en', to: ['de'], overwrite: false },
            editor,
          ),
        ),
      ).toMatchObject({ code: 'exists', locales: ['de'] });
      const { outcome, record: done } = await translate('post', id, { overwrite: true });
      expect(outcome).toBe('done');
      expect(done.created).toBe(false);
      expect(await getPostTranslation(db, id, 'de')).toMatchObject({
        title: '[de] Pump sizing',
        // Its own address stays, and so does its canonical URL.
        slug: 'von-hand',
        source: 'ai',
        aiReview: null,
        workingCopy: null,
      });
      expect((await getPostTranslation(db, id, 'de')).seo.canonical).toBe(
        'https://www.example.com/de/eigene',
      );
      expect((await audits('ai.translation_request', id)).at(0)?.details).toMatchObject({
        overwrite: ['de'],
      });
    });

    it('leaves a live language online and writes into its working copy', async () => {
      const id = await post();
      await createPostTranslation(
        media,
        id,
        { locale: 'de', title: 'Live', slug: 'live-de' },
        admin,
      );
      await savePost(media, id, 'de', { ...postInput('Live'), slug: 'live-de' }, admin, {
        status: 'publish',
      });
      expect((await translate('post', id, { overwrite: true })).outcome).toBe('done');
      const german = await getPostTranslation(db, id, 'de');
      expect(german).toMatchObject({
        status: 'published',
        title: '[de] Pump sizing',
        source: 'ai',
        aiReview: null,
      });
      expect(german.workingCopy).not.toBeNull();
      const [row] = await db
        .select()
        .from(schema.postsTranslations)
        .where(
          and(eq(schema.postsTranslations.entityId, id), eq(schema.postsTranslations.locale, 'de')),
        );
      expect(row!.title).toBe('Live');
      // The working copy cannot go live before the review.
      expect(await codeOf(publishPost(db, id, 'de', admin))).toBe('ai_unreviewed');
      await reviewPost(db, id, 'de', admin);
      await publishPost(db, id, 'de', admin);
      expect((await getPostTranslation(db, id, 'de')).workingCopy).toBeNull();
    });

    it('splits long content into several calls, and gives up on content that needs too many', async () => {
      const long = (count: number) =>
        doc(
          ...Array.from({ length: count }, (_, i) =>
            paragraph(text(`Paragraph ${i} ${'word '.repeat(700)}`.trim())),
          ),
        );
      const id = await post('Pump sizing', { body: long(3) });
      const { outcome, record: done } = await translate('post', id);
      expect(outcome).toBe('done');
      expect(done.callsTotal).toBeGreaterThan(1);
      expect(done.callsDone).toBe(done.callsTotal);
      expect(completions()).toHaveLength(done.callsTotal);
      const body = (await getPostTranslation(db, id, 'de')).body as {
        content: { content: { text: string }[] }[];
      };
      expect(body.content).toHaveLength(3);
      expect(body.content[2]!.content[0]!.text.startsWith('[de] Paragraph 2')).toBe(true);

      // Stored directly: more than a save would take, to reach the limit of calls.
      const big = await post();
      await db
        .update(schema.postsTranslations)
        .set({ body: long(AI_TRANSLATION_LIMITS.maxCalls * 2 + 2) as never })
        .where(eq(schema.postsTranslations.entityId, big));
      fake.state.requests.length = 0;
      const failed = await translate('post', big);
      expect(failed.outcome).toBe('failed');
      expect(failed.record.error).toBe('too_long');
      expect(completions()).toHaveLength(0);
    });
  });

  describe('a page', () => {
    it('is translated block by block: the same blocks under new IDs, their settings untouched', async () => {
      const id = await page();
      const english = await getTranslation(db, id, 'en');
      const { outcome } = await translate('page', id);
      expect(outcome).toBe('done');
      const german = await getTranslation(db, id, 'de');
      expect(german).toMatchObject({
        status: 'draft',
        source: 'ai',
        aiReview: null,
        title: '[de] Services',
        slug: 'de-services',
      });
      expect(german.seo.metaDescription).toBe('[de] What we do.');
      expect(german.blocks.map((block) => block.type)).toEqual(['hero', 'stats', 'rich-text']);
      const ids = new Set([...english.blocks, ...german.blocks].map((block) => block.id));
      expect(ids.size).toBe(6);
      const [hero, stats, rich] = german.blocks as { data: Record<string, unknown> }[];
      expect(hero!.data).toMatchObject({
        title: '[de] We keep plants running',
        buttons: [expect.objectContaining({ label: '[de] Contact us', url: '/en/contact' })],
      });
      // The figure of a stat is not a word.
      expect(stats!.data).toEqual({
        items: [{ value: '1200', unit: '[de] pumps', label: '[de] installed' }],
      });
      expect(JSON.stringify(rich!.data)).toContain('[de] Rated for 16 bar.');
      expect((await audits('pages.translation_create', id))[0]?.details).toMatchObject({
        locale: 'de',
        source: 'ai',
        translatedFrom: 'en',
      });
    });

    it('waits for its review like a post, and a copy of it does too', async () => {
      const id = await page();
      await translate('page', id);
      expect((await getPage(db, id)).translations.find((t) => t.locale === 'de')).toMatchObject({
        ai: 'draft',
      });
      expect((await listPages(db, { locale: 'de' })).items.find((p) => p.id === id)).toMatchObject({
        ai: 'draft',
        stale: false,
      });
      expect(await codeOf(publishPage(db, id, 'de', admin))).toBe('ai_unreviewed');
      const german = await getTranslation(db, id, 'de');
      expect(
        await codeOf(
          saveTranslation(
            media,
            id,
            'de',
            { title: german.title, slug: german.slug, seo: german.seo, blocks: german.blocks },
            admin,
            { offer, status: 'publish' },
          ),
        ),
      ).toBe('ai_unreviewed');
      // Copying an AI draft into another language is no way around the review.
      await createTranslation(
        media,
        id,
        { locale: 'fr', title: 'Copie', slug: `copie-${n}`, copyFrom: 'de' },
        admin,
      );
      expect(await codeOf(publishPage(db, id, 'fr', admin))).toBe('ai_unreviewed');

      expect(await codeOf(reviewPage(db, id, 'en', admin))).toBe('ai_not_draft');
      await reviewPage(db, id, 'de', admin, 2);
      expect((await audits('pages.ai_review', id))[0]?.details).toEqual({
        locale: 'de',
        openClaims: 2,
      });
      expect((await getTranslation(db, id, 'de')).aiReview).toMatchObject({ by: 'Owner' });
      await publishPage(db, id, 'de', admin);
      expect((await getTranslation(db, id, 'de')).status).toBe('published');
      expect(await codeOf(reviewPage(db, id, 'de', admin))).toBe('ai_not_draft');
    });

    it('keeps its own address when it exists, and a number goes on an address that is taken', async () => {
      const first = await page('Services');
      const second = await page('Services');
      await translate('page', first);
      await translate('page', second);
      expect((await getTranslation(db, second, 'de')).slug).toMatch(/^de-services-\d+$/);
      // Translating again replaces the text, not the address.
      await translate('page', second, { overwrite: true });
      expect((await getTranslation(db, second, 'de')).slug).toMatch(/^de-services-\d+$/);
    });
  });

  describe('a catalog item', () => {
    it('gets its texts translated; the shared fields stay', async () => {
      const id = await item();
      const before = await getItem(db, id);
      const { outcome } = await translate('catalog_item', id);
      expect(outcome).toBe('done');
      expect(await getItemTranslation(db, id, 'de')).toMatchObject({
        status: 'draft',
        source: 'ai',
        aiReview: null,
        name: '[de] Pump A1',
        slug: 'de-pump-a1',
        applications: ['[de] Water treatment'],
      });
      expect(JSON.stringify((await getItemTranslation(db, id, 'de')).description)).toContain(
        '[de] A compact pump for small plants.',
      );
      const after = await getItem(db, id);
      expect({ ...after, translations: [], updatedAt: null }).toEqual({
        ...before,
        translations: [],
        updatedAt: null,
      });
      expect(after.translations.find((t) => t.locale === 'de')).toMatchObject({ ai: 'draft' });
    });

    it('waits for its review, and a copy of it does too', async () => {
      const id = await item();
      await translate('catalog_item', id);
      expect(
        (await listItems(db, { locale: 'de' })).items.find((entry) => entry.id === id),
      ).toMatchObject({ ai: 'draft', stale: false });
      // The category needs the language before an item can go live in it; the review comes
      // first all the same.
      expect(await codeOf(publishItem(db, id, 'de', admin))).toBe('ai_unreviewed');
      await createItemTranslation(
        media,
        id,
        { locale: 'fr', name: 'Copie', slug: `copie-${n}`, copyFrom: 'de' },
        admin,
      );
      expect(await codeOf(publishItem(db, id, 'fr', admin))).toBe('ai_unreviewed');
      expect(await codeOf(reviewItem(db, id, 'en', admin))).toBe('ai_not_draft');
      await reviewItem(db, id, 'de', admin);
      expect((await audits('catalog.item_ai_review', id))[0]?.details).toEqual({ locale: 'de' });
      expect((await getItemTranslation(db, id, 'de')).aiReview).toMatchObject({ by: 'Owner' });
      // Reviewed: what refuses now is the category, which has no German version.
      expect(await codeOf(publishItem(db, id, 'de', admin))).toBe('category_language');
    });
  });

  describe('a translation that may be out of date', () => {
    it('is marked when its source is published with other words, and only then', async () => {
      const id = await post('Pump sizing', {}, true);
      await translate('post', id);
      const german = async () => getPostTranslation(db, id, 'de');
      expect((await german()).stale).toBeNull();

      // Published again with the same words (another address): still current.
      await savePost(media, id, 'en', { ...postInput('Pump sizing'), slug: `moved-${n}` }, admin, {
        status: 'publish',
      });
      expect((await german()).stale).toBeNull();
      // Saved with other words, not published yet: nothing changed for readers.
      await savePost(
        media,
        id,
        'en',
        { ...postInput('Pump sizing, revised'), slug: `moved-${n}` },
        admin,
      );
      expect((await german()).stale).toBeNull();
      await publishPost(db, id, 'en', admin);
      expect((await german()).stale).toMatchObject({ from: 'en' });
      expect((await getPost(db, id)).translations.find((t) => t.locale === 'de')?.stale).toBe(true);
      expect((await listPosts(db, { locale: 'de' })).items.find((p) => p.id === id)?.stale).toBe(
        true,
      );
      // The mark does not keep it from being reviewed and published.
      await reviewPost(db, id, 'de', admin);
      await publishPost(db, id, 'de', admin);
      expect((await german()).stale).not.toBeNull();

      // "仍然有效": the mark goes, until the source is published with other words again.
      await keepPostTranslation(db, id, 'de', editor);
      expect((await german()).stale).toBeNull();
      expect((await audits('posts.translation_keep', id))[0]?.details).toEqual({
        locale: 'de',
        from: 'en',
      });
      expect(await codeOf(keepPostTranslation(db, id, 'de', editor))).toBe('not_found');
      await savePost(
        media,
        id,
        'en',
        { ...postInput('Pump sizing, revised'), slug: `moved-${n}` },
        admin,
        { status: 'unpublish' },
      );
      await publishPost(db, id, 'en', admin);
      expect((await german()).stale).toBeNull();
      await savePost(
        media,
        id,
        'en',
        { ...postInput('Pump sizing, third'), slug: `moved-${n}` },
        admin,
        { status: 'publish' },
      );
      expect((await german()).stale).not.toBeNull();

      // Translated again: current, and an AI draft once more.
      await translate('post', id, { overwrite: true });
      expect(await german()).toMatchObject({ stale: null, source: 'ai', aiReview: null });
      // A language written by hand is never marked.
      expect((await getPostTranslation(db, id, 'en')).stale).toBeNull();
    });

    it('works the same for pages and catalog items', async () => {
      const pageId = await page('Services', {}, true);
      await translate('page', pageId);
      const edited = await getTranslation(db, pageId, 'en');
      await saveTranslation(
        media,
        pageId,
        'en',
        { title: 'Our services', slug: edited.slug, seo: edited.seo, blocks: edited.blocks },
        admin,
        { offer, status: 'publish' },
      );
      expect((await getTranslation(db, pageId, 'de')).stale).toMatchObject({ from: 'en' });
      expect(
        (await listPages(db, { locale: 'de' })).items.find((p) => p.id === pageId)?.stale,
      ).toBe(true);
      await keepPageTranslation(db, pageId, 'de', editor);
      expect((await getTranslation(db, pageId, 'de')).stale).toBeNull();
      expect(await codeOf(keepPageTranslation(db, pageId, 'de', editor))).toBe('not_found');

      const itemId = await item('Pump B2', {}, true);
      await translate('catalog_item', itemId);
      const slug = (await getItemTranslation(db, itemId, 'en')).slug;
      await saveItem(media, itemId, 'en', itemInput('Pump B2 Plus', slug), admin, {
        status: 'publish',
      });
      expect((await getItemTranslation(db, itemId, 'de')).stale).toMatchObject({ from: 'en' });
      await keepItemTranslation(db, itemId, 'de', editor);
      expect((await getItemTranslation(db, itemId, 'de')).stale).toBeNull();
      expect((await audits('catalog.item_translation_keep', itemId))[0]?.details).toEqual({
        locale: 'de',
        from: 'en',
      });
    });
  });

  describe('the check of a translation', () => {
    it('lists the figures and standard numbers the source does not have', async () => {
      const id = await page('Services', {
        blocks: [
          {
            type: 'rich-text',
            data: {
              title: 'Details',
              body: doc(
                paragraph(text('Rated for 16 bar and certified to ISO 9001.')),
                paragraph(text('An unsourced line.')),
              ),
            },
          },
        ],
      });
      const { job } = await translate('page', id);
      const check = await aiCheckOf(db, 'page', id, 'de');
      expect(check?.kind).toBe('translation');
      const german = await getTranslation(db, id, 'de');
      const claims = contentClaims('page', german, check!);
      expect(claims.map((claim) => claim.text).sort()).toEqual(['75 bar', 'EN 12345']);
      expect(claims[0]!.fields).toEqual(['blocks']);
      expect(openContentClaims('page', german, check)).toBe(2);
      // The source language has no check: it was not written by AI.
      expect(await aiCheckOf(db, 'page', id, 'en')).toBeNull();

      const key = claims[0]!.key;
      expect(
        await setContentClaimVerified(db, 'page', id, 'de', { key, verified: true }, editor),
      ).toEqual([key]);
      expect(openContentClaims('page', german, await aiCheckOf(db, 'page', id, 'de'))).toBe(1);
      expect((await audits('pages.ai_claim_verify', id))[0]?.details).toEqual({
        locale: 'de',
        claim: key,
      });
      expect(
        await setContentClaimVerified(db, 'page', id, 'de', { key, verified: false }, editor),
      ).toEqual([]);
      expect(
        await codeOf(
          setContentClaimVerified(
            db,
            'page',
            id,
            'de',
            { key: 'nonsense', verified: true },
            editor,
          ),
        ),
      ).toBe('invalid');
      expect(
        await codeOf(
          setContentClaimVerified(db, 'page', id, 'en', { key, verified: true }, editor),
        ),
      ).toBe('not_found');

      // Without its record there is nothing to check against; the translation stays.
      await deleteTranslationRecord(db, job.translationId, editor);
      expect(await aiCheckOf(db, 'page', id, 'de')).toBeNull();
      expect((await getTranslation(db, id, 'de')).title).toBe('[de] Services');
    });

    it('takes figures without a word next to them as grounds, and sends none (#27)', async () => {
      const id = await post('Pump guide', {
        excerpt: '24/7',
        keyTakeaways: ['365', 'Runs quietly'],
        body: doc(paragraph(text('777')), paragraph(text('Words stand here.'))),
      });
      await translate('post', id);
      const check = await aiCheckOf(db, 'post', id, 'de');
      const german = await getPostTranslation(db, id, 'de');
      expect(german.excerpt).toBe('24/7');
      expect(prompts().join()).not.toMatch(/777|24\/7|365/);
      const claims = (content: typeof german) =>
        postClaims(
          {
            title: content.title,
            excerpt: content.excerpt,
            keyTakeaways: content.keyTakeaways,
            description: content.seo.metaDescription ?? '',
            body: content.body,
          },
          check!.index,
        ).map((claim) => claim.text);
      expect(claims(german)).toEqual([]);
      // A figure the source does not have is still named.
      expect(claims({ ...german, excerpt: '24/7, 888' })).toEqual(['888']);
      expect(
        claims({ ...german, body: doc(paragraph(text('778'))) as typeof german.body }),
      ).toEqual(['778']);

      const pageId = await page('Figures', {
        blocks: [
          { type: 'stats', data: { items: [{ value: '4200', unit: 'bar', label: 'Pressure' }] } },
          { type: 'rich-text', data: { title: 'Table', body: doc(paragraph(text('9100'))) } },
        ],
      });
      await translate('page', pageId);
      const pageCheck = await aiCheckOf(db, 'page', pageId, 'de');
      expect(ungroundedClaims('4200 and 9100, not 4300', pageCheck!.index)).toMatchObject([
        { text: '4300' },
      ]);
    });

    it('checks a translated post against its source, and a catalog item too', async () => {
      const id = await post('Pump sizing', {
        body: doc(paragraph(text('An unsourced claim about 50 l/min.'))),
      });
      await translate('post', id);
      const check = await aiCheckOf(db, 'post', id, 'de');
      expect(check?.kind).toBe('translation');
      const german = await getPostTranslation(db, id, 'de');
      const claims = contentClaims('post', german, check!);
      expect(claims.map((claim) => claim.text).sort()).toEqual(['75 bar', 'EN 12345']);

      const itemId = await item('Pump C3', {
        description: doc(paragraph(text('An unsourced note.'))),
      });
      await translate('catalog_item', itemId);
      const itemCheck = await aiCheckOf(db, 'catalog_item', itemId, 'de');
      const key = contentClaims(
        'catalog_item',
        await getItemTranslation(db, itemId, 'de'),
        itemCheck!,
      )[0]!.key;
      await setContentClaimVerified(
        db,
        'catalog_item',
        itemId,
        'de',
        { key, verified: true },
        editor,
      );
      expect((await audits('catalog.item_ai_claim_verify', itemId))[0]?.details).toEqual({
        locale: 'de',
        claim: key,
      });
    });
  });

  describe('image descriptions', () => {
    it('are suggested for images without one in the target language, and adopted by hand', async () => {
      const file = (name: string, k: number, alt: Record<string, string>) => ({
        kind: 'image',
        name,
        mimeType: 'image/jpeg',
        size: 1,
        sha256: String(k).repeat(64),
        key: `2026/12/${k}`,
        width: 10,
        height: 10,
        alt,
      });
      const [described, both, bare] = await db
        .insert(schema.media)
        .values([
          file('pump.jpg', 1, { en: 'A pump on a test bench' }),
          file('plant.jpg', 2, { en: 'A plant', de: 'Eine Anlage' }),
          file('none.jpg', 3, {}),
        ])
        .returning({ id: schema.media.id });
      const image = (mediaId: string) => ({ type: 'image', attrs: { mediaId } });
      const id = await post('Pump sizing', {
        body: doc(
          paragraph(text('With images.')),
          image(described!.id),
          image(both!.id),
          image(bare!.id),
        ),
      });
      const { record: done } = await translate('post', id);
      expect(prompts().at(-1)).toContain('kind="alt">A pump on a test bench</field>');
      expect(done.altSuggestions).toEqual([
        { mediaId: described!.id, alt: '[de] A pump on a test bench' },
      ]);
      // Nothing is written into the media library by the translation.
      const altOf = async (mediaId: string) =>
        (await db.select().from(schema.media).where(eq(schema.media.id, mediaId)))[0]!.alt;
      expect(await altOf(described!.id)).toEqual({ en: 'A pump on a test bench' });
      expect(await altSuggestionsFor(db, 'post', id, 'de')).toEqual([
        { mediaId: described!.id, alt: '[de] A pump on a test bench', name: 'pump.jpg' },
      ]);
      expect(await altSuggestionsFor(db, 'post', id, 'en')).toEqual([]);

      const target = { type: 'post' as const, entityId: id, locale: 'de' };
      expect(await problem(adoptAltSuggestion(db, target, bare!.id, admin))).toMatchObject({
        code: 'not_found',
      });
      expect(await adoptAltSuggestion(db, target, described!.id, admin)).toBe(true);
      expect(await altOf(described!.id)).toEqual({
        en: 'A pump on a test bench',
        de: '[de] A pump on a test bench',
      });
      expect((await audits('media.update', described!.id))[0]?.details).toMatchObject({
        fields: ['alt'],
        locale: 'de',
        source: 'ai',
      });
      expect(await altSuggestionsFor(db, 'post', id, 'de')).toEqual([]);

      // A description someone wrote meanwhile is not replaced.
      const second = await post('Pump sizing', { body: doc(image(described!.id)) });
      await db
        .update(schema.media)
        .set({ alt: { en: 'A pump' } })
        .where(eq(schema.media.id, described!.id));
      await translate('post', second);
      await db
        .update(schema.media)
        .set({ alt: { en: 'A pump', de: 'Von Hand' } })
        .where(eq(schema.media.id, described!.id));
      expect(await altSuggestionsFor(db, 'post', second, 'de')).toEqual([]);
      expect(
        await adoptAltSuggestion(
          db,
          { type: 'post', entityId: second, locale: 'de' },
          described!.id,
          admin,
        ),
      ).toBe(false);
      expect((await altOf(described!.id)).de).toBe('Von Hand');
    });
  });

  describe('the records', () => {
    it('are listed with who asked, and removed without touching the translation', async () => {
      const id = await post('Listed post');
      const { job } = await translate('post', id);
      const [latest] = await listTranslations(db);
      expect(latest).toMatchObject({
        id: job.translationId,
        type: 'post',
        entityId: id,
        title: 'Listed post',
        from: 'en',
        to: 'de',
        status: 'done',
        requestedBy: 'Eddie Editor',
        created: true,
      });
      const [busy] = await ask('post', id, ['fr']);
      expect(await problem(deleteTranslationRecord(db, busy!.translationId, editor))).toMatchObject(
        {
          code: 'locked',
        },
      );
      expect(
        await problem(retryTranslation(db, jobs, job.translationId, true, editor)),
      ).toMatchObject({ code: 'not_failed' });
      await deleteTranslationRecord(db, job.translationId, editor);
      expect((await audits('ai.translation_delete', id))[0]?.details).toMatchObject({ to: 'de' });
      expect(await problem(deleteTranslationRecord(db, job.translationId, editor))).toMatchObject({
        code: 'not_found',
      });
      expect((await getPostTranslation(db, id, 'de')).title).toBe('[de] Listed post');
    });

    it('close a run whose worker stopped, and keep to their limit', async () => {
      const id = await post();
      const [job] = await ask('post', id);
      // A record that only waits its turn is left alone for hours (docs/adr/0081, B2).
      const soon = new Date(Date.now() + (AI_TRANSLATION_LIMITS.staleMinutes + 1) * 60_000);
      const later = new Date(Date.now() + (AI_TRANSLATION_LIMITS.queuedStaleMinutes + 1) * 60_000);
      expect(await failStaleTranslations(db, new Date())).toBe(0);
      expect(await failStaleTranslations(db, soon)).toBe(0);
      expect(await failStaleTranslations(db, later)).toBeGreaterThan(0);
      expect(await record(job!.translationId)).toMatchObject({
        status: 'failed',
        error: 'interrupted',
        jobId: null,
      });
      // The job that turns up after all finds nothing to do.
      expect(await runTranslationJob(context(), job!)).toBe('stale');

      await db.delete(schema.aiTranslations);
      const old = new Date(Date.now() - 86_400_000);
      await db.insert(schema.aiTranslations).values(
        Array.from({ length: AI_TRANSLATION_LIMITS.records }, (_, i) => ({
          entityType: 'post' as const,
          entityId: id,
          sourceLocale: 'en',
          targetLocale: 'fr',
          status: 'done' as const,
          title: `old ${i}`,
          updatedAt: new Date(old.getTime() + i * 1000),
        })),
      );
      await ask('post', id, ['de', 'fr']);
      const all = await db
        .select({ title: schema.aiTranslations.title })
        .from(schema.aiTranslations);
      expect(all).toHaveLength(AI_TRANSLATION_LIMITS.records);
      const titles = all.map((row) => row.title);
      expect(titles).not.toContain('old 0');
      expect(titles).not.toContain('old 1');
      expect(titles).toContain('old 2');
    });
  });

  // The fixes of the independent review of 1.3 (docs/adr/0081). Each test fails on the code
  // as it was reviewed.
  describe('review fixes', () => {
    const versionOf = async (type: AiTranslationType, id: string, locale = 'de') =>
      (type === 'post'
        ? await getPostTranslation(db, id, locale)
        : type === 'page'
          ? await getTranslation(db, id, locale)
          : await getItemTranslation(db, id, locale)
      ).updatedAt.toISOString();
    const make = { post, page, catalog_item: item };
    const read = {
      post: (id: string, locale = 'de') => getPostTranslation(db, id, locale),
      page: (id: string, locale = 'de') => getTranslation(db, id, locale),
      catalog_item: (id: string, locale = 'de') => getItemTranslation(db, id, locale),
    };
    const review = { post: reviewPost, page: reviewPage, catalog_item: reviewItem };
    const publish = { post: publishPost, page: publishPage, catalog_item: publishItem };
    const KINDS = ['post', 'page', 'catalog_item'] as const;
    /** Saves the language by hand with another title, as its editor would. */
    async function editByHand(type: AiTranslationType, id: string, locale: string, title: string) {
      if (type === 'post') {
        const now = await getPostTranslation(db, id, locale);
        await savePost(media, id, locale, { ...postInput(title), slug: now.slug }, admin);
      } else if (type === 'page') {
        const now = await getTranslation(db, id, locale);
        await saveTranslation(
          media,
          id,
          locale,
          { title, slug: now.slug, seo: now.seo, blocks: now.blocks },
          admin,
          { offer },
        );
      } else {
        const now = await getItemTranslation(db, id, locale);
        await saveItem(media, id, locale, itemInput(title, now.slug), admin);
      }
    }
    /** A context whose provider runs `during` right before it answers the first call. */
    const interrupted = (during: () => Promise<void>) => {
      let ran = false;
      return context({
        services: {
          ...services,
          transport: async (request) => {
            if (!ran && request.url.endsWith('/chat/completions')) {
              ran = true;
              await during();
            }
            return services.transport(request);
          },
        },
      });
    };
    /** A category of its own with a German version, so an item in it can go live in German. */
    async function germanCategory() {
      n += 1;
      const [type] = await db
        .select({ id: schema.catalogTypes.id })
        .from(schema.catalogTypes)
        .where(eq(schema.catalogTypes.key, 'products'));
      const id = await createCategory(
        db,
        { typeId: type!.id, locale: 'en', name: `Valves ${n}`, slug: `valves-${n}` },
        admin,
      );
      await db.insert(schema.categoriesTranslations).values({
        entityId: id,
        locale: 'de',
        name: `Ventile ${n}`,
        slug: `ventile-${n}`,
        seo: (await db.select().from(schema.categoriesTranslations))[0]!.seo,
      });
      return id;
    }

    // A1
    it('keeps an unreviewed AI language an AI draft in a copy of the catalog item', async () => {
      const id = await item();
      await translate('catalog_item', id);
      const copyId = await copyItem(media, id, { categoryId }, admin);
      expect(await getItemTranslation(db, copyId, 'de')).toMatchObject({
        source: 'ai',
        aiReview: null,
      });
      expect(await getItemTranslation(db, copyId, 'en')).toMatchObject({ source: 'manual' });
      expect(await codeOf(publishItem(db, copyId, 'de', admin))).toBe('ai_unreviewed');
      // Reviewed text is the reviewer's: its copy is ordinary text.
      await reviewItem(db, id, 'de', admin);
      const second = await copyItem(media, id, { categoryId }, admin);
      expect(await getItemTranslation(db, second, 'de')).toMatchObject({ source: 'manual' });
      // AI text in the working copy of a live language is copied as an AI draft as well.
      const live = await item('Pump B2', {}, true);
      const own = await germanCategory();
      const liveDe = await item('Pump C3', {}, true);
      void liveDe;
      await db
        .update(schema.catalogItems)
        .set({ categoryId: own })
        .where(eq(schema.catalogItems.id, live));
      await createItemTranslation(
        media,
        live,
        { locale: 'de', name: 'Pumpe B2', slug: `pumpe-b2-${n}` },
        admin,
      );
      await publishItem(db, live, 'de', admin);
      await translate('catalog_item', live, { overwrite: true });
      const third = await copyItem(media, live, { categoryId: own }, admin);
      expect(await getItemTranslation(db, third, 'de')).toMatchObject({
        source: 'ai',
        aiReview: null,
        name: '[de] Pump B2',
      });
      expect(await codeOf(publishItem(db, third, 'de', admin))).toBe('ai_unreviewed');
    });

    it('lets a reviewed catalog item go live', async () => {
      n += 1;
      const own = await germanCategory();
      const slug = `item-${n}`;
      const id = await createItem(
        media,
        { locale: 'en', name: 'Valve', slug, categoryId: own },
        admin,
      );
      await saveItem(media, id, 'en', itemInput('Valve', slug), admin);
      await translate('catalog_item', id);
      expect(await codeOf(publishItem(db, id, 'de', admin))).toBe('ai_unreviewed');
      await reviewItem(db, id, 'de', admin);
      await publishItem(db, id, 'de', admin);
      expect(await getItemTranslation(db, id, 'de')).toMatchObject({
        status: 'published',
        source: 'ai',
      });
    });

    // The gate of a page on every way to go live (posts: posts/ai-review.test.ts).
    it('holds a page back from a schedule, at the time of one, and with the module off', async () => {
      const sentJobs: { id: string; scheduleId: string }[] = [];
      const queue: PublishQueue = {
        async send(_name, data, options) {
          sentJobs.push({ id: options.id, scheduleId: data.scheduleId });
          return options.id;
        },
        async cancel() {},
      };
      const at = new Date(Date.now() + 30 * 60_000);
      at.setUTCSeconds(0, 0);
      const id = await page();
      await translate('page', id);
      const german = await getTranslation(db, id, 'de');
      const input = {
        title: german.title,
        slug: german.slug,
        seo: german.seo,
        blocks: german.blocks,
      };
      expect(
        await codeOf(
          saveTranslation(media, id, 'de', input, admin, { offer, schedule: { at, queue } }),
        ),
      ).toBe('ai_unreviewed');
      expect((await getTranslation(db, id, 'de')).schedule).toBeNull();

      // Scheduled while it was text by hand; AI rewrites it before the time comes.
      const byHand = await page('Scheduled');
      await createTranslation(
        media,
        byHand,
        { locale: 'de', title: 'Geplant', slug: `geplant-${n}` },
        admin,
      );
      const before = await getTranslation(db, byHand, 'de');
      await saveTranslation(
        media,
        byHand,
        'de',
        { title: before.title, slug: before.slug, seo: before.seo, blocks: before.blocks },
        admin,
        { offer, schedule: { at, queue } },
      );
      await translate('page', byHand, { overwrite: true });
      const job = sentJobs.at(-1)!;
      expect(
        await runScheduledPublication(db, {
          id: job.id,
          data: { scheduleId: job.scheduleId },
          retryCount: 0,
        }),
      ).toBe('failed');
      expect(await getTranslation(db, byHand, 'de')).toMatchObject({
        status: 'draft',
        schedule: { status: 'failed', error: 'ai_unreviewed' },
      });

      await switchModule(db, registry, { id: 'ai', enabled: false }, admin);
      try {
        expect(await codeOf(publishPage(db, id, 'de', admin))).toBe('ai_unreviewed');
        expect(
          await codeOf(
            saveTranslation(media, id, 'de', input, admin, { offer, status: 'publish' }),
          ),
        ).toBe('ai_unreviewed');
        await reviewPage(db, id, 'de', admin);
        await publishPage(db, id, 'de', admin);
        expect((await getTranslation(db, id, 'de')).status).toBe('published');
      } finally {
        await switchModule(db, registry, { id: 'ai', enabled: true }, admin);
      }
    });

    // B1
    it.each(KINDS)(
      'confirms the review of the version the reviewer saw, not of a later one: %s',
      async (type) => {
        const id = await make[type]();
        await translate(type, id);
        const seen = await versionOf(type, id);
        // Someone has the language translated again while the reviewer reads.
        await new Promise((resolve) => setTimeout(resolve, 5));
        await translate(type, id, { overwrite: true });
        expect(await versionOf(type, id)).not.toBe(seen);
        expect(await codeOf(review[type](db, id, 'de', admin, undefined, seen))).toBe(
          'edit_conflict',
        );
        expect((await read[type](id)).aiReview).toBeNull();
        await review[type](db, id, 'de', admin, undefined, await versionOf(type, id));
        expect((await read[type](id)).aiReview).not.toBeNull();
      },
    );

    // B2
    it('lets a queued run wait for its turn, and still closes one whose worker stopped', async () => {
      await db.delete(schema.aiTranslations);
      const id = await post();
      const [waiting] = await ask('post', id, ['de']);
      const [running] = await ask('post', id, ['fr']);
      const minutes = (count: number) => new Date(Date.now() + count * 60_000);
      await db
        .update(schema.aiTranslations)
        .set({ status: 'running', startedAt: new Date(), progressAt: new Date() })
        .where(eq(schema.aiTranslations.id, running!.translationId));
      // One job at a time: after the minutes a running job may be silent, a queued one is
      // still only queued.
      expect(await failStaleTranslations(db, minutes(AI_TRANSLATION_LIMITS.staleMinutes + 1))).toBe(
        1,
      );
      expect(await record(running!.translationId)).toMatchObject({ error: 'interrupted' });
      expect(await record(waiting!.translationId)).toMatchObject({ status: 'queued' });
      expect(
        await failStaleTranslations(db, minutes(AI_TRANSLATION_LIMITS.queuedStaleMinutes - 1)),
      ).toBe(0);
      expect(
        await failStaleTranslations(db, minutes(AI_TRANSLATION_LIMITS.queuedStaleMinutes + 1)),
      ).toBe(1);
      expect(await record(waiting!.translationId)).toMatchObject({
        status: 'failed',
        error: 'interrupted',
      });
    });

    // B3
    it.each(KINDS)(
      'marks the translation as possibly out of date when its source changed while it ran: %s',
      async (type) => {
        const id = await make[type]('Source', {}, true);
        const [job] = await ask(type, id);
        const outcome = await runTranslationJob(
          interrupted(async () => {
            await editByHand(type, id, 'en', 'Source, second edition');
            await publish[type](db, id, 'en', admin);
          }),
          job!,
        );
        expect(outcome).toBe('done');
        const german = await read[type](id);
        // Translated from the first edition; the second is what is live.
        expect(JSON.stringify(german)).toContain('[de] Source');
        expect(JSON.stringify(german)).not.toContain('second edition');
        expect(german.stale).toMatchObject({ from: 'en' });
      },
    );

    // B4
    it.each(KINDS)(
      'leaves a target alone that someone edited after the translation was asked for: %s',
      async (type) => {
        const id = await make[type]();
        await translate(type, id);
        // Edited while the run waits in the queue: no call is made at all.
        const [queued] = await ask(type, id, ['de'], { overwrite: true });
        await new Promise((resolve) => setTimeout(resolve, 5));
        await editByHand(type, id, 'de', 'Von Hand');
        fake.state.requests.length = 0;
        expect(await runTranslationJob(context(), queued!)).toBe('failed');
        expect(await record(queued!.translationId)).toMatchObject({ error: 'target_changed' });
        expect(completions()).toHaveLength(0);
        expect(JSON.stringify(await read[type](id))).toContain('Von Hand');

        // Edited while the model writes: the answer is thrown away.
        const [again] = await ask(type, id, ['de'], { overwrite: true });
        const outcome = await runTranslationJob(
          interrupted(() => editByHand(type, id, 'de', 'Noch einmal von Hand')),
          again!,
        );
        expect(outcome).toBe('failed');
        expect(await record(again!.translationId)).toMatchObject({ error: 'target_changed' });
        expect(JSON.stringify(await read[type](id))).toContain('Noch einmal von Hand');
        // Asked again, with the target as it is now, it goes through.
        expect((await translate(type, id, { overwrite: true })).outcome).toBe('done');
      },
    );

    // B5
    it.each(KINDS)(
      'puts a live language back as it was when the AI text in its working copy is discarded: %s',
      async (type) => {
        const category = type === 'catalog_item' ? await germanCategory() : categoryId;
        n += 1;
        const id =
          type === 'catalog_item'
            ? await (async () => {
                const slug = `item-${n}`;
                const made = await createItem(
                  media,
                  { locale: 'en', name: 'Pump A1', slug, categoryId: category },
                  admin,
                );
                await saveItem(media, made, 'en', itemInput('Pump A1', slug), admin);
                return made;
              })()
            : await make[type]();
        // A German version by AI, reviewed and live.
        await translate(type, id);
        await review[type](db, id, 'de', admin);
        await publish[type](db, id, 'de', admin);
        const live = await read[type](id);
        expect(live).toMatchObject({ status: 'published', source: 'ai' });
        const first = live.aiReview;
        expect(first).not.toBeNull();

        // Translated again after its source changed: into the working copy; the language
        // waits for its review.
        await editByHand(type, id, 'en', 'Another title');
        const second = await translate(type, id, { overwrite: true });
        expect(second.outcome).toBe('done');
        expect(await read[type](id)).toMatchObject({ source: 'ai', aiReview: null });
        expect(await aiCheckOf(db, type, id, 'de')).not.toBeNull();

        const discard = {
          post: discardPostCopy,
          page: discardWorkingCopy,
          catalog_item: discardItemCopy,
        };
        await discard[type](db, id, 'de', admin);
        const back = await read[type](id);
        expect(back).toMatchObject({ status: 'published', source: 'ai', workingCopy: null });
        expect(back.aiReview).toEqual(first);
        // Nothing of the discarded run is left on the language: no check against its source.
        const [row] = await db
          .select({ id: schema.aiTranslations.id })
          .from(schema.aiTranslations)
          .where(eq(schema.aiTranslations.id, second.job.translationId));
        expect(row).toBeDefined();
        // The live text can be worked on and published like before.
        await editByHand(type, id, 'de', 'Von Hand');
        await publish[type](db, id, 'de', admin);
        expect(await read[type](id)).toMatchObject({ status: 'published', workingCopy: null });
      },
    );

    it('puts text by hand back as text by hand, and forgets the old state once the AI text is live', async () => {
      const id = await post('By hand', {}, true);
      await createPostTranslation(
        media,
        id,
        { locale: 'de', title: 'Von Hand', slug: `von-hand-${n}` },
        admin,
      );
      await publishPost(db, id, 'de', admin);
      await translate('post', id, { overwrite: true });
      expect(await codeOf(publishPost(db, id, 'de', admin))).toBe('ai_unreviewed');
      await discardPostCopy(db, id, 'de', admin);
      expect(await getPostTranslation(db, id, 'de')).toMatchObject({
        source: 'manual',
        aiReview: null,
        stale: null,
        title: 'Von Hand',
      });
      // Not an AI draft: there is nothing to publish, and nothing to review.
      expect(await codeOf(publishPost(db, id, 'de', admin))).toBe('no_changes');
      expect(await codeOf(reviewPost(db, id, 'de', admin))).toBe('ai_not_draft');

      // Published, the AI text is the language's: a later working copy by hand that is
      // discarded changes nothing about that.
      await translate('post', id, { overwrite: true });
      await reviewPost(db, id, 'de', admin);
      await publishPost(db, id, 'de', admin);
      await editByHand('post', id, 'de', 'Zwischenstand');
      await discardPostCopy(db, id, 'de', admin);
      expect(await getPostTranslation(db, id, 'de')).toMatchObject({
        source: 'ai',
        title: '[de] By hand',
      });
      expect((await getPostTranslation(db, id, 'de')).aiReview).not.toBeNull();
    });

    // B14
    it('writes a page translation while the same language is being saved, without a deadlock', async () => {
      const id = await page();
      await translate('page', id);
      const [job] = await ask('page', id, ['de'], { overwrite: true });
      // A save of the German version as `saveTranslation` takes its locks: the language row
      // first, the page row last.
      const saver = await pool.connect();
      let outcome: string | undefined;
      try {
        await saver.query('begin');
        await saver.query(
          `select id from pages_translations where entity_id = $1 and locale = 'de' for update`,
          [id],
        );
        const run = runTranslationJob(context(), job!).then((result) => (outcome = result));
        // The run has its answer and waits for the language.
        await expect
          .poll(
            async () =>
              (
                await pool.query(
                  `select count(*)::int as n from pg_stat_activity
                   where wait_event_type = 'Lock' and datname = current_database()`,
                )
              ).rows[0].n,
            { timeout: 20_000 },
          )
          .toBeGreaterThan(0);
        await saver.query(
          `update pages_translations set updated_at = now() + interval '1 second'
           where entity_id = $1 and locale = 'de'`,
          [id],
        );
        await saver.query('update pages set updated_at = now() where id = $1', [id]);
        await saver.query('commit');
        await run;
      } finally {
        await saver.query('rollback').catch(() => {});
        saver.release();
      }
      // The save came first, so the run finds another target than it was asked to replace —
      // which it says, instead of dying in a deadlock.
      expect(outcome).toBe('failed');
      expect(await record(job!.translationId)).toMatchObject({ error: 'target_changed' });
    });

    // B15
    it.each(KINDS)(
      'hints at nothing once the record that wrote the language is deleted: %s',
      async (type) => {
        const id = await make[type]();
        await translate(type, id);
        const second = await translate(type, id, { overwrite: true });
        expect(await aiCheckOf(db, type, id, 'de')).not.toBeNull();
        await deleteTranslationRecord(db, second.job.translationId, admin);
        // The first record is still there; it did not write what the language says now.
        expect(await aiCheckOf(db, type, id, 'de')).toBeNull();
        expect(await altSuggestionsFor(db, type, id, 'de')).toEqual([]);
      },
    );

    // C11
    it('records a failure when something unexpected breaks after the run was taken', async () => {
      const id = await post();
      const [job] = await ask('post', id);
      const broken = new Proxy(registry, {
        get(target, key, receiver) {
          if (key === 'all') {
            return () => {
              throw new Error('the database went away');
            };
          }
          return Reflect.get(target, key, receiver);
        },
      });
      expect(await runTranslationJob(context({ registry: broken }), job!)).toBe('failed');
      expect(await record(job!.translationId)).toMatchObject({
        status: 'failed',
        error: 'internal',
        jobId: null,
      });
      // Free again at once: nobody waits twenty minutes to ask again.
      expect((await translate('post', id)).outcome).toBe('done');
    });

    // D4
    it('makes room by dropping the records nobody needs before those of unreviewed drafts', async () => {
      await db.delete(schema.aiTranslations);
      const id = await post();
      await translate('post', id);
      const [needed] = await db.select().from(schema.aiTranslations);
      const old = new Date(Date.now() - 86_400_000);
      await db
        .update(schema.aiTranslations)
        .set({ updatedAt: new Date(old.getTime() - 60_000) })
        .where(eq(schema.aiTranslations.id, needed!.id));
      const other = await post();
      await db.insert(schema.aiTranslations).values(
        Array.from({ length: AI_TRANSLATION_LIMITS.records - 1 }, (_, i) => ({
          entityType: 'post' as const,
          entityId: other,
          sourceLocale: 'en',
          targetLocale: 'fr',
          status: i % 2 === 0 ? ('failed' as const) : ('done' as const),
          title: `old ${i}`,
          updatedAt: new Date(old.getTime() + i * 1000),
        })),
      );
      // The oldest record of all is the one an unreviewed draft is checked against: it stays.
      await ask('post', other, ['de']);
      const left = await db
        .select({ id: schema.aiTranslations.id, title: schema.aiTranslations.title })
        .from(schema.aiTranslations);
      expect(left).toHaveLength(AI_TRANSLATION_LIMITS.records);
      expect(left.map((row) => row.id)).toContain(needed!.id);
      expect(left.map((row) => row.title)).not.toContain('old 0');
      expect(await aiCheckOf(db, 'post', id, 'de')).not.toBeNull();
    });
  });
});
