// Working copies, version snapshots and rollback of posts, with the fields shared by all
// languages (chapter 6, "工作副本与版本": "发布某一语言时，共享字段一并生效，影响其他已发布语言时
// 先提示"; docs/adr/0020). Needs a PostgreSQL server (TEST_DATABASE_URL).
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
import { and, asc, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { revisionCounts } from '../../content/working-copies.ts';
import { activeModules, initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { deleteMedia, uploadMedia, usagesOf, type MediaContext } from '../media/library.ts';
import { createPage, pagesSetup, publishPage, saveTranslation } from '../pages/pages.ts';
import { createAuthor, deleteAuthor } from './authors.ts';
import { PostError, type PostErrorCode } from './errors.ts';
import {
  changePostStatus,
  createPost,
  createPostTranslation,
  deletePost,
  discardPostCopy,
  getPost,
  getPostRevision,
  getPostTranslation,
  listPosts,
  postRevisions,
  publishPost,
  rollbackPost,
  savePost,
  type PostInput,
} from './posts.ts';
import { createTerm, deleteTerm } from './terms.ts';

async function failure(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    if (error instanceof PostError) {
      return { code: error.code as PostErrorCode, details: error.details };
    }
    throw error;
  }
  throw new Error('expected a PostError');
}

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

describe.skipIf(!baseUrl)('post working copies', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let coverId: string;
  let guides: string;
  let news: string;

  const content = (patch: Partial<PostInput> = {}): PostInput => ({
    title: 'Hello world',
    slug: 'hello-world',
    excerpt: '',
    body: doc('First words'),
    keyTakeaways: [],
    seo: {},
    ...patch,
  });
  const shared = (patch: Record<string, unknown> = {}) => ({
    cover: null,
    categoryIds: [],
    tagIds: [],
    authorIds: [],
    ...patch,
  });

  /** What the Delivery API serves: the translation row and the post's links. */
  async function live(postId: string, locale = 'en') {
    const t = schema.postsTranslations;
    const [row] = await db
      .select()
      .from(t)
      .where(and(eq(t.entityId, postId), eq(t.locale, locale)));
    const [post] = await db.select().from(schema.posts).where(eq(schema.posts.id, postId));
    const categories = await db
      .select({ id: schema.postCategoryLinks.categoryId })
      .from(schema.postCategoryLinks)
      .where(eq(schema.postCategoryLinks.postId, postId))
      .orderBy(asc(schema.postCategoryLinks.sortOrder));
    return { ...row!, cover: post!.cover, categoryIds: categories.map((c) => c.id) };
  }

  async function audits(action: string, postId: string) {
    return (await listAudit(db, { limit: 200 })).filter(
      (a) => a.action === action && a.targetId === postId,
    );
  }

  /** A post published in English (and Arabic with `ar`), in the category guides. */
  async function publishedPost(slug: string, options: { ar?: boolean } = {}): Promise<string> {
    const id = await createPost(ctx, { locale: 'en', title: 'Live', slug }, actor);
    await savePost(
      ctx,
      id,
      'en',
      content({ title: 'Live', slug, shared: shared({ categoryIds: [guides] }) }),
      actor,
      { status: 'publish' },
    );
    if (options.ar) {
      await createPostTranslation(ctx, id, { locale: 'ar', title: 'مباشر', slug }, actor);
      await changePostStatus(db, id, 'ar', 'publish', actor);
    }
    return id;
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'post_copies'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Notes',
      contentLanguages: ['en', 'ar'],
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
    actor = { id: adminId!, ip: '203.0.113.7' };
    root = await mkdtemp(join(tmpdir(), 'bluepax-post-copies-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    const png = await sharp({
      create: { width: 640, height: 400, channels: 3, background: { r: 30, g: 60, b: 200 } },
    })
      .png()
      .toBuffer();
    const limits = { image: 20, document: 50, video: 200 };
    coverId = (await uploadMedia(ctx, { name: 'cover.png', data: png }, null, limits, actor)).id;
    guides = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'Guides', slug: 'guides' },
      actor,
    );
    news = await createTerm(db, 'category', { locale: 'en', name: 'News', slug: 'news' }, actor);
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('keeps the live language and shared fields until the post is published', async () => {
    const id = await publishedPost('first');
    const before = await live(id);
    const result = await savePost(
      ctx,
      id,
      'en',
      content({
        title: 'Edited',
        slug: 'first',
        body: doc('New words'),
        shared: shared({ cover: coverId, categoryIds: [news, guides] }),
      }),
      actor,
      { sharedVersion: (await getPost(db, id)).updatedAt.toISOString() },
    );
    expect(result).toEqual({
      status: 'published',
      workingCopy: true,
      slugChanged: false,
      version: (await getPostTranslation(db, id, 'en')).updatedAt.toISOString(),
    });
    // Live: unchanged, dates included.
    const after = await live(id);
    expect(after).toMatchObject({
      title: 'Live',
      cover: null,
      categoryIds: [guides],
      modifiedAt: before.modifiedAt,
      updatedAt: before.updatedAt,
    });
    // The editor shows both working copies.
    expect(await getPost(db, id)).toMatchObject({
      cover: coverId,
      categoryIds: [news, guides],
      sharedCopy: { status: 'draft' },
      translations: [expect.objectContaining({ locale: 'en', copy: 'draft' })],
    });
    expect(await getPostTranslation(db, id, 'en')).toMatchObject({
      title: 'Edited',
      workingCopy: { status: 'draft' },
    });
    expect((await listPosts(db, { locale: 'en', query: 'first' })).items[0]).toMatchObject({
      title: 'Live',
      copy: 'draft',
    });
    // The cover of the shared copy is in use.
    await expect(deleteMedia(ctx, coverId, actor)).rejects.toMatchObject({ code: 'in_use' });

    // Only English is live: publishing needs no confirmation.
    await publishPost(db, id, 'en', actor);
    expect(await live(id)).toMatchObject({
      title: 'Edited',
      cover: coverId,
      categoryIds: [news, guides],
    });
    expect((await live(id)).modifiedAt!.getTime()).toBeGreaterThan(before.modifiedAt!.getTime());
    expect((await getPost(db, id)).sharedCopy).toBeNull();
    const [revision] = await postRevisions(db, id, 'en');
    expect(await getPostRevision(db, id, 'en', revision!.id)).toMatchObject({
      content: { title: 'Edited' },
      shared: { cover: coverId, categoryIds: [news, guides] },
      changed: [],
    });
  });

  it('asks before shared changes go live in other published languages', async () => {
    const id = await publishedPost('both', { ar: true });
    const arBefore = await live(id, 'ar');
    // Edited from the Arabic editor: only the shared fields change.
    await savePost(
      ctx,
      id,
      'ar',
      content({
        title: 'مباشر',
        slug: 'both',
        body: { type: 'doc', content: [] },
        shared: shared({ categoryIds: [news] }),
      }),
      actor,
    );
    // The Arabic fields stayed as they are: only the shared fields have a working copy.
    expect((await getPost(db, id)).sharedCopy).not.toBeNull();
    expect((await getPostTranslation(db, id, 'ar')).workingCopy).toBeNull();
    expect((await getPost(db, id)).translations.map((t) => t.copy)).toEqual(['draft', 'draft']);
    // Publishing Arabic would change the live English post too.
    expect(await failure(publishPost(db, id, 'ar', actor))).toEqual({
      code: 'shared_confirm',
      details: { locales: ['en'] },
    });
    expect((await failure(publishPost(db, id, 'ar', actor, { confirmShared: ['fr'] }))).code).toBe(
      'shared_confirm',
    );
    expect((await live(id, 'en')).categoryIds).toEqual([guides]);

    await publishPost(db, id, 'ar', actor, { confirmShared: ['en'] });
    const en = await live(id, 'en');
    expect(en.categoryIds).toEqual([news]);
    // English changed with the shared fields: its dateModified moves, it gets no snapshot.
    expect(en.modifiedAt!.getTime()).toBeGreaterThan(arBefore.modifiedAt!.getTime());
    expect(await revisionCounts(db, 'post', id)).toEqual(
      new Map([
        ['ar', 2],
        ['en', 1],
      ]),
    );
    expect((await audits('posts.publish', id))[0]).toMatchObject({
      details: { locale: 'ar', shared: true, locales: ['en'], workingCopy: true },
    });

    // The save-and-publish form passes the confirmation along.
    await savePost(
      ctx,
      id,
      'en',
      content({ title: 'Live', slug: 'both', shared: shared({ categoryIds: [guides] }) }),
      actor,
    );
    expect(
      (
        await failure(
          savePost(ctx, id, 'en', content({ title: 'Live', slug: 'both' }), actor, {
            status: 'publish',
          }),
        )
      ).code,
    ).toBe('shared_confirm');
    await savePost(ctx, id, 'en', content({ title: 'Live', slug: 'both' }), actor, {
      status: 'publish',
      confirmShared: ['ar'],
    });
    expect((await live(id, 'ar')).categoryIds).toEqual([guides]);
  });

  it('reviews, discards and rolls back the language and shared working copies together', async () => {
    const id = await publishedPost('review');
    await savePost(
      ctx,
      id,
      'en',
      content({ title: 'Reviewed', slug: 'review', shared: shared({ categoryIds: [news] }) }),
      actor,
    );
    expect(await changePostStatus(db, id, 'en', 'submit', actor)).toBe('published');
    expect((await getPost(db, id)).translations[0]!.copy).toBe('in_review');
    expect(
      (await listPosts(db, { locale: 'en', status: 'in_review' })).items.map((p) => p.id),
    ).toContain(id);
    expect(await changePostStatus(db, id, 'en', 'withdraw', actor)).toBe('published');
    expect((await getPostTranslation(db, id, 'en')).workingCopy?.status).toBe('draft');

    await discardPostCopy(db, id, 'en', actor);
    expect(await getPost(db, id)).toMatchObject({ categoryIds: [guides], sharedCopy: null });
    expect(await getPostTranslation(db, id, 'en')).toMatchObject({
      title: 'Live',
      workingCopy: null,
    });
    expect((await failure(discardPostCopy(db, id, 'en', actor))).code).toBe('no_changes');
    expect((await failure(publishPost(db, id, 'en', actor))).code).toBe('no_changes');

    // A second version goes live, then the first comes back through the working copy.
    await savePost(
      ctx,
      id,
      'en',
      content({ title: 'Second', slug: 'review', shared: shared({ categoryIds: [news] }) }),
      actor,
      { status: 'publish' },
    );
    const [, first] = await postRevisions(db, id, 'en');
    expect(first).toMatchObject({ title: 'Live' });
    const opened = (await getPostTranslation(db, id, 'en')).updatedAt.toISOString();
    await rollbackPost(ctx, id, 'en', first!.id, actor, { version: opened });
    // Chapter 28: only the working copy changed.
    expect(await live(id)).toMatchObject({ title: 'Second', categoryIds: [news] });
    expect(await getPostTranslation(db, id, 'en')).toMatchObject({ title: 'Live' });
    expect(await getPost(db, id)).toMatchObject({ categoryIds: [guides] });
    expect((await audits('posts.rollback', id))[0]).toMatchObject({
      details: { locale: 'en', revisionId: first!.id },
    });
    // The version it was opened at is gone now.
    expect(
      (await failure(rollbackPost(ctx, id, 'en', first!.id, actor, { version: opened }))).code,
    ).toBe('edit_conflict');
    await publishPost(db, id, 'en', actor);
    expect(await live(id)).toMatchObject({ title: 'Live', categoryIds: [guides] });
  });

  it('keeps categories, tags, authors and posts in working copies from being deleted', async () => {
    const id = await publishedPost('references');
    const temporary = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'Temporary', slug: 'temporary' },
      actor,
    );
    const tag = await createTerm(db, 'tag', { locale: 'en', name: 'Tag', slug: 'tag' }, actor);
    const writer = await createAuthor(db, { locale: 'en', name: 'Writer', slug: 'writer' }, actor);
    await savePost(
      ctx,
      id,
      'en',
      content({
        title: 'Live',
        slug: 'references',
        shared: shared({ categoryIds: [temporary], tagIds: [tag], authorIds: [writer] }),
      }),
      actor,
    );
    expect((await failure(deleteTerm(db, 'category', temporary, actor))).code).toBe('has_posts');
    expect((await failure(deleteAuthor(db, writer, actor))).code).toBe('has_posts');
    // A deleted tag goes from the working copy too, so publishing still works.
    await deleteTerm(db, 'tag', tag, actor);
    expect((await getPost(db, id)).tagIds).toEqual([]);

    // A page's working copy that features the post keeps it from being deleted.
    const offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
    const pageId = await createPage(ctx, { locale: 'en', title: 'Home', slug: 'home' }, actor);
    await publishPage(db, pageId, 'en', actor);
    await saveTranslation(
      ctx,
      pageId,
      'en',
      {
        title: 'Home',
        slug: 'home',
        seo: {},
        blocks: [{ type: 'featured-posts', data: { mode: 'manual', postIds: [id] } }],
      },
      actor,
      { offer },
    );
    expect(await failure(deletePost(db, id, actor))).toMatchObject({
      code: 'in_use',
      details: { items: ['en: Home'] },
    });

    await publishPost(db, id, 'en', actor);
    expect(await live(id)).toMatchObject({ categoryIds: [temporary] });
    expect(await getPost(db, id)).toMatchObject({ tagIds: [], authorIds: [writer] });
  });

  it('applies a pending publication date and removes the history with the post', async () => {
    const id = await publishedPost('dated');
    const past = '2021-05-01T10:00:00.000Z';
    await savePost(
      ctx,
      id,
      'en',
      content({ title: 'Live', slug: 'dated', publishedAt: past }),
      actor,
    );
    expect((await live(id)).publishedAt!.toISOString()).not.toBe(past);
    expect((await getPostTranslation(db, id, 'en')).pendingPublishedAt?.toISOString()).toBe(past);
    await publishPost(db, id, 'en', actor);
    expect((await live(id)).publishedAt!.toISOString()).toBe(past);

    const cover = (await usagesOf(db, coverId)).filter((u) => u.targetId === id);
    expect(cover).toEqual([]);
    await savePost(
      ctx,
      id,
      'en',
      content({ title: 'Pending', slug: 'dated', shared: shared({ cover: coverId }) }),
      actor,
    );
    await deletePost(db, id, actor);
    expect(await db.select().from(schema.drafts).where(eq(schema.drafts.entityId, id))).toEqual([]);
    expect(await revisionCounts(db, 'post', id)).toEqual(new Map());
  });
});
