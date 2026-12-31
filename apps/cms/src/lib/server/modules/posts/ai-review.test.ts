// The review of AI text (chapter 14, "审核"; docs/adr/0076): a language whose text an AI wrote
// is an AI draft until someone who may publish confirms having reviewed it, and until then no
// way of publishing gets it live — the publish action, save-and-publish, a change of status,
// scheduling, a scheduled publication at its time, a copy into another language. The check
// belongs to the posts, so it holds while the ai module is off. Needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import type { PublishQueue } from '../../content/schedules.ts';
import { activeModules, initializeInstance } from '../../instance.ts';
import { switchModule } from '../../module-switches.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { runScheduledPublication } from '../../scheduled-publishing.ts';
import type { MediaContext } from '../media/library.ts';
import { PostError, type PostErrorCode } from './errors.ts';
import {
  changePostStatus,
  createAiDraft,
  createPost,
  createPostTranslation,
  getPost,
  getPostTranslation,
  listPosts,
  markAiText,
  postVersions,
  publishPost,
  reviewPost,
  rollbackPost,
  postRevisions,
  savePost,
  type AiDraftInput,
  type PostInput,
} from './posts.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

async function refusal(run: Promise<unknown>): Promise<PostErrorCode> {
  try {
    await run;
  } catch (error) {
    if (error instanceof PostError) return error.code;
    throw error;
  }
  throw new Error('expected a PostError');
}

function recordingQueue() {
  const sent: { id: string; scheduleId: string }[] = [];
  const queue: PublishQueue = {
    async send(_name, data, options) {
      sent.push({ id: options.id, scheduleId: data.scheduleId });
      return options.id;
    },
    async cancel() {},
  };
  return { queue, sent, last: () => sent.at(-1)! };
}

function inMinutes(minutes: number): Date {
  const at = new Date(Date.now() + minutes * 60_000);
  at.setUTCSeconds(0, 0);
  return at;
}

describe.skipIf(!baseUrl)('the review of AI drafts', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let admin: { id: string; ip: string };

  const doc = (text: string) => ({
    type: 'doc' as const,
    content: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text }] }],
  });
  const draft = (patch: Partial<AiDraftInput> = {}): AiDraftInput => ({
    locale: 'en',
    title: 'Written by a model',
    slug: 'written-by-a-model',
    excerpt: 'A summary.',
    body: doc('Words a model wrote.'),
    keyTakeaways: ['One point.'],
    description: 'A description.',
    ...patch,
  });
  const input = (title: string, slug: string, text = 'Words a model wrote.'): PostInput => ({
    title,
    slug,
    excerpt: '',
    body: doc(text),
    keyTakeaways: [],
    seo: {},
  });
  const aiDraft = (patch: Partial<AiDraftInput> = {}) =>
    db.transaction((tx) => createAiDraft(tx, draft(patch), admin, { briefId: 'b1' }));

  async function row(postId: string, locale = 'en') {
    const t = schema.postsTranslations;
    const [found] = await db
      .select()
      .from(t)
      .where(and(eq(t.entityId, postId), eq(t.locale, locale)));
    return found!;
  }

  async function audits(action: string, targetId: string) {
    return (await listAudit(db, { limit: 200 })).filter(
      (a) => a.action === action && a.targetId === targetId,
    );
  }

  beforeAll(async () => {
    const url = await freshTestDatabase(baseUrl!, 'aireview');
    pool = createPool(url, 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Notes',
      contentLanguages: ['en', 'de'],
      primaryLanguage: 'en',
      adminLocale: 'en',
      frontendBaseUrl: 'https://blog.example.com',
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-aireview-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('creates an AI draft: one language, not live, not reviewed, with its fields', async () => {
    const { id, slug } = await aiDraft({ keywords: ['one', 'one', ' two '] });
    expect(slug).toBe('written-by-a-model');
    const stored = await row(id);
    expect(stored).toMatchObject({
      status: 'draft',
      source: 'ai',
      aiReviewedAt: null,
      aiReviewedBy: null,
      title: 'Written by a model',
      excerpt: 'A summary.',
      keyTakeaways: ['One point.'],
      bodyText: 'Words a model wrote.',
      publishedAt: null,
    });
    expect(stored.seo).toMatchObject({
      metaDescription: 'A description.',
      keywords: ['one', 'two'],
    });
    const post = await getPost(db, id);
    expect(post.translations.map((t) => [t.locale, t.ai])).toEqual([['en', 'draft']]);
    expect((await getPostTranslation(db, id, 'en')).aiReview).toBeNull();
    const listed = await listPosts(db, { locale: 'en', query: 'Written by a model' });
    expect(listed.items[0]).toMatchObject({ id, ai: 'draft' });
    expect((await postVersions(db, id))?.translations[0]).toMatchObject({
      source: 'ai',
      aiReviewedAt: null,
    });
    expect((await audits('posts.create', id))[0]?.details).toMatchObject({
      source: 'ai',
      briefId: 'b1',
      slug,
    });
  });

  it('gives a taken or reserved slug the next free number', async () => {
    const first = await aiDraft({ slug: 'same-topic' });
    const second = await aiDraft({ slug: 'same-topic' });
    const third = await aiDraft({ slug: 'same-topic' });
    expect([first.slug, second.slug, third.slug]).toEqual([
      'same-topic',
      'same-topic-2',
      'same-topic-3',
    ]);
    // `blog` is a fixed segment of the route templates.
    expect((await aiDraft({ slug: 'blog' })).slug).toBe('blog-2');
  });

  it('checks the content like a save: nothing an editor could not have saved gets in', async () => {
    expect(await refusal(aiDraft({ title: '' }))).toBe('invalid');
    expect(await refusal(aiDraft({ slug: 'Not A Slug' }))).toBe('invalid');
    const script = {
      type: 'doc' as const,
      content: [{ type: 'script', content: [{ type: 'text', text: 'alert(1)' }] }],
    };
    expect(await refusal(aiDraft({ body: script as never }))).toBe('invalid');
    const external = {
      type: 'doc' as const,
      content: [{ type: 'image', attrs: { src: 'https://elsewhere.example/a.png' } }],
    };
    expect(await refusal(aiDraft({ body: external as never }))).toBe('invalid');
    expect(await refusal(aiDraft({ locale: 'fr' }))).toBe('invalid');
  });

  it('refuses every way of publishing an AI draft nobody reviewed', async () => {
    const { id } = await aiDraft({ slug: 'no-way-out' });
    const content = input('Written by a model', 'no-way-out');
    // The publish path itself.
    expect(await refusal(publishPost(db, id, 'en', admin))).toBe('ai_unreviewed');
    // A change of status without saving.
    expect(await refusal(changePostStatus(db, id, 'en', 'publish', admin))).toBe('ai_unreviewed');
    // The editor's publish button: save, then publish.
    expect(await refusal(savePost(ctx, id, 'en', content, admin, { status: 'publish' }))).toBe(
      'ai_unreviewed',
    );
    // Scheduling.
    const q = recordingQueue();
    expect(
      await refusal(
        savePost(ctx, id, 'en', content, admin, {
          schedule: { at: inMinutes(30), queue: q.queue },
        }),
      ),
    ).toBe('ai_unreviewed');
    expect(q.sent).toEqual([]);
    expect((await row(id)).status).toBe('draft');
    expect((await getPostTranslation(db, id, 'en')).schedule).toBeNull();
    // Nothing of a refused save-and-publish stays behind.
    const edited = input('Changed with the click', 'no-way-out');
    expect(await refusal(savePost(ctx, id, 'en', edited, admin, { status: 'publish' }))).toBe(
      'ai_unreviewed',
    );
    expect((await row(id)).title).toBe('Written by a model');
  });

  it('leaves the other steps open: saving, submitting for review, withdrawing', async () => {
    const { id } = await aiDraft({ slug: 'still-editable' });
    await savePost(ctx, id, 'en', input('Edited by hand', 'still-editable'), admin);
    expect(await changePostStatus(db, id, 'en', 'submit', admin)).toBe('in_review');
    // "In review" is the editorial status; it is not the review of the AI text.
    expect(await refusal(publishPost(db, id, 'en', admin))).toBe('ai_unreviewed');
    expect(await changePostStatus(db, id, 'en', 'withdraw', admin)).toBe('draft');
    expect((await row(id)).source).toBe('ai');
  });

  it('publishes after the review, and records who reviewed it', async () => {
    const { id } = await aiDraft({ slug: 'reviewed-then-live' });
    const { reviewedAt } = await reviewPost(db, id, 'en', admin);
    expect(reviewedAt).toBeInstanceOf(Date);
    const translation = await getPostTranslation(db, id, 'en');
    expect(translation.aiReview).toEqual({ at: reviewedAt, by: 'Owner' });
    expect((await getPost(db, id)).translations[0]?.ai).toBe('reviewed');
    expect((await audits('posts.ai_review', id))[0]).toMatchObject({
      actorName: 'Owner',
      details: { locale: 'en' },
    });
    // A second confirmation has nothing to confirm.
    expect(await refusal(reviewPost(db, id, 'en', admin))).toBe('ai_not_draft');

    await publishPost(db, id, 'en', admin);
    const live = await row(id);
    expect(live).toMatchObject({ status: 'published', source: 'ai' });
    expect(live.aiReviewedAt).toEqual(reviewedAt);
  });

  it('keeps a reviewed language reviewed through edits by hand and a rollback', async () => {
    const { id } = await aiDraft({ slug: 'edited-later' });
    await reviewPost(db, id, 'en', admin);
    await savePost(ctx, id, 'en', input('First', 'edited-later', 'One.'), admin, {
      status: 'publish',
    });
    await savePost(ctx, id, 'en', input('Second', 'edited-later', 'Two.'), admin, {
      status: 'publish',
    });
    expect((await row(id)).aiReviewedAt).not.toBeNull();
    const [, first] = await postRevisions(db, id, 'en');
    await rollbackPost(ctx, id, 'en', first!.id, admin);
    await publishPost(db, id, 'en', admin);
    expect(await row(id)).toMatchObject({ status: 'published', title: 'First' });
  });

  it('needs the review again when AI writes the language anew', async () => {
    const { id } = await aiDraft({ slug: 'rewritten' });
    await reviewPost(db, id, 'en', admin);
    await publishPost(db, id, 'en', admin);
    await savePost(ctx, id, 'en', input('Rewritten', 'rewritten', 'New words.'), admin);
    await db.transaction((tx) => markAiText(tx, id, 'en'));
    expect(await row(id)).toMatchObject({ source: 'ai', aiReviewedAt: null, aiReviewedBy: null });
    // The live version stays; its changes wait for the review.
    expect((await row(id)).status).toBe('published');
    expect(await refusal(publishPost(db, id, 'en', admin))).toBe('ai_unreviewed');
    await reviewPost(db, id, 'en', admin);
    await publishPost(db, id, 'en', admin);
    expect((await row(id)).title).toBe('Rewritten');
  });

  it('applies to text by hand that AI rewrote, and to a publication scheduled before', async () => {
    const q = recordingQueue();
    const id = await createPost(ctx, { locale: 'en', title: 'By hand', slug: 'by-hand' }, admin);
    await savePost(ctx, id, 'en', input('By hand', 'by-hand'), admin, {
      schedule: { at: inMinutes(30), queue: q.queue },
    });
    await db.transaction((tx) => markAiText(tx, id, 'en'));
    const job = q.last();
    const outcome = await runScheduledPublication(db, {
      id: job.id,
      data: { scheduleId: job.scheduleId },
      retryCount: 0,
    });
    expect(outcome).toBe('failed');
    expect((await row(id)).status).toBe('draft');
    expect((await getPostTranslation(db, id, 'en')).schedule).toMatchObject({
      status: 'failed',
      error: 'ai_unreviewed',
    });
    expect((await audits('posts.schedule_fail', id))[0]?.details).toMatchObject({
      error: 'ai_unreviewed',
    });
  });

  it('makes a copy of an unreviewed AI draft an AI draft too', async () => {
    const { id } = await aiDraft({ slug: 'copied' });
    await createPostTranslation(
      ctx,
      id,
      { locale: 'de', title: 'Kopie', slug: 'kopie', copyFrom: 'en' },
      admin,
    );
    expect(await row(id, 'de')).toMatchObject({ source: 'ai', aiReviewedAt: null });
    expect(await refusal(publishPost(db, id, 'de', admin))).toBe('ai_unreviewed');

    // A copy of a reviewed language, and a language started empty, are text by hand.
    const other = await aiDraft({ slug: 'copied-after-review' });
    await reviewPost(db, other.id, 'en', admin);
    await createPostTranslation(
      ctx,
      other.id,
      { locale: 'de', title: 'Geprüft', slug: 'geprueft', copyFrom: 'en' },
      admin,
    );
    expect((await row(other.id, 'de')).source).toBe('manual');
    const blank = await aiDraft({ slug: 'blank-language' });
    await createPostTranslation(
      ctx,
      blank.id,
      { locale: 'de', title: 'Leer', slug: 'leer' },
      admin,
    );
    expect((await row(blank.id, 'de')).source).toBe('manual');
  });

  it('has nothing to confirm on text written by hand', async () => {
    const id = await createPost(ctx, { locale: 'en', title: 'Manual', slug: 'manual' }, admin);
    expect(await refusal(reviewPost(db, id, 'en', admin))).toBe('ai_not_draft');
    expect((await getPost(db, id)).translations[0]?.ai).toBeNull();
    await savePost(ctx, id, 'en', input('Manual', 'manual'), admin, { status: 'publish' });
    expect((await row(id)).status).toBe('published');
  });

  it('holds while the ai module is off, and the review can still be confirmed', async () => {
    const { id } = await aiDraft({ slug: 'module-off' });
    await switchModule(db, registry, { id: 'ai', enabled: false }, admin);
    expect((await activeModules(db, registry)).has('ai')).toBe(false);
    try {
      expect(await refusal(publishPost(db, id, 'en', admin))).toBe('ai_unreviewed');
      expect(
        await refusal(
          savePost(ctx, id, 'en', input('Written by a model', 'module-off'), admin, {
            status: 'publish',
          }),
        ),
      ).toBe('ai_unreviewed');
      await reviewPost(db, id, 'en', admin);
      await publishPost(db, id, 'en', admin);
      expect((await row(id)).status).toBe('published');
    } finally {
      await switchModule(db, registry, { id: 'ai', enabled: true }, admin);
    }
  });
});
