// Working copies, version snapshots and rollback of pages (chapter 3, "工作副本与版本";
// chapter 12: "编辑已发布内容并保存后线上不变，发布后才生效；回滚只写入工作副本";
// docs/adr/0020). Needs a PostgreSQL server (TEST_DATABASE_URL).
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
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../audit.ts';
import { canAct, copyState } from '../../content/status.ts';
import { REVISIONS_KEPT, revisionCounts } from '../../content/working-copies.ts';
import { activeModules, initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import { deleteMedia, uploadMedia, usagesOf, type MediaContext } from '../media/library.ts';
import { saveFrontend } from '../site/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import type { BlockOffer } from './blocks.ts';
import { PageError, type PageErrorCode } from './errors.ts';
import {
  changeStatus,
  createPage,
  deletePage,
  deleteTranslation,
  discardWorkingCopy,
  getPage,
  getPageRevision,
  getTranslation,
  listPages,
  pageRevisions,
  pagesSetup,
  publishPage,
  rollbackTranslation,
  saveTranslation,
  type ContentInput,
} from './pages.ts';

async function failure(run: Promise<unknown>): Promise<{ code: PageErrorCode; fields: string[] }> {
  try {
    await run;
  } catch (error) {
    if (error instanceof PageError) return { code: error.code, fields: error.details.fields ?? [] };
    throw error;
  }
  throw new Error('expected a PageError');
}

describe('working copy rules (unit)', () => {
  it('reviews and publishes through the working copy when there is one', () => {
    // Without a working copy the rules of chapter 3 stay as they were.
    expect(canAct('draft', null, 'submit')).toBe(true);
    expect(canAct('published', null, 'publish')).toBe(false);
    expect(canAct('published', null, 'submit')).toBe(false);
    // With one, review applies to the copy and a published language can be published again.
    expect(canAct('published', 'draft', 'submit')).toBe(true);
    expect(canAct('published', 'draft', 'withdraw')).toBe(false);
    expect(canAct('published', 'in_review', 'withdraw')).toBe(true);
    expect(canAct('published', 'in_review', 'publish')).toBe(true);
    expect(canAct('unpublished', 'draft', 'publish')).toBe(true);
    expect(canAct('unpublished', 'draft', 'unpublish')).toBe(false);
    // A post's language and shared parts are in review only together.
    expect(copyState([])).toBeNull();
    expect(copyState([{ status: 'in_review' }, { status: 'draft' }])).toBe('draft');
    expect(copyState([{ status: 'in_review' }, { status: 'in_review' }])).toBe('in_review');
  });
});

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

describe.skipIf(!baseUrl)('page working copies', { timeout: 30_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let actor: { id: string; ip: string };
  let other: { id: string; ip: string };
  let offer: BlockOffer;
  let imageId: string;

  const content = (patch: Partial<ContentInput> = {}): ContentInput => ({
    title: 'About us',
    slug: 'about',
    seo: {},
    blocks: [],
    ...patch,
  });
  const hero = (title: string) => [{ type: 'hero', data: { title } }];

  /** The translation row: what the Delivery API serves for a published language. */
  async function live(pageId: string, locale = 'en') {
    const t = schema.pagesTranslations;
    const [row] = await db
      .select()
      .from(t)
      .where(and(eq(t.entityId, pageId), eq(t.locale, locale)));
    const blocks = await db
      .select({ type: schema.pageBlocks.type, data: schema.pageBlocks.data })
      .from(schema.pageBlocks)
      .where(eq(schema.pageBlocks.translationId, row!.id))
      .orderBy(schema.pageBlocks.sortOrder);
    return { ...row!, blocks };
  }

  async function audits(action: string, pageId: string) {
    return (await listAudit(db, { limit: 200 })).filter(
      (a) => a.action === action && a.targetId === pageId,
    );
  }

  /** A published page with one hero block. */
  async function publishedPage(slug: string, title = 'Live title'): Promise<string> {
    const id = await createPage(ctx, { locale: 'en', title, slug }, actor);
    await saveTranslation(ctx, id, 'en', content({ title, slug, blocks: hero(title) }), actor, {
      offer,
      status: 'publish',
    });
    return id;
  }

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'page_copies'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example Site',
      contentLanguages: ['en', 'ar'],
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
    actor = { id: adminId!, ip: '203.0.113.7' };
    const [editorRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.key, 'editor'));
    const [second] = await db
      .insert(schema.users)
      .values({
        email: 'second@example.com',
        displayName: 'Second Editor',
        passwordHash: 'not used',
        roleId: editorRole!.id,
      })
      .returning({ id: schema.users.id });
    other = { id: second!.id, ip: '203.0.113.8' };
    root = await mkdtemp(join(tmpdir(), 'bluepax-page-copies-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
    const png = await sharp({
      create: { width: 640, height: 400, channels: 3, background: { r: 200, g: 80, b: 40 } },
    })
      .png()
      .toBuffer();
    const limits = { image: 20, document: 50, video: 200 };
    imageId = (await uploadMedia(ctx, { name: 'banner.png', data: png }, null, limits, actor)).id;
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('keeps the live version when a published language is saved, and publishes the copy', async () => {
    const id = await publishedPage('services', 'Services');
    expect(await revisionCounts(db, 'page', id)).toEqual(new Map([['en', 1]]));
    const before = await live(id);
    const liveBlocks = (await getTranslation(db, id, 'en')).blocks;

    const saved = await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Services 2026', slug: 'services', blocks: hero('New hero') }),
      actor,
      { offer, version: (await getTranslation(db, id, 'en')).updatedAt.toISOString() },
    );
    expect(saved).toEqual({ status: 'published', workingCopy: true, slugChanged: false });
    // Nothing live changed: the row, its blocks and its time are as before.
    const after = await live(id);
    expect(after.title).toBe('Services');
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.blocks).toEqual(before.blocks);
    // The editor works on the copy.
    const edited = await getTranslation(db, id, 'en');
    expect(edited).toMatchObject({
      title: 'Services 2026',
      status: 'published',
      workingCopy: { status: 'draft' },
      liveUpdatedAt: before.updatedAt,
    });
    expect(edited.blocks[0]).toMatchObject({ type: 'hero', data: { title: 'New hero' } });
    expect((await getPage(db, id)).translations).toEqual([
      expect.objectContaining({ locale: 'en', status: 'published', copy: 'draft' }),
    ]);
    const listed = await listPages(db, { locale: 'en', query: 'services' });
    expect(listed.items[0]).toMatchObject({ title: 'Services', copy: 'draft' });
    expect((await audits('pages.update', id))[0]).toMatchObject({
      details: { locale: 'en', fields: ['title', 'blocks'], workingCopy: true },
    });

    // Saving the live content again removes the copy: nothing is left to publish.
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Services', slug: 'services', blocks: liveBlocks }),
      actor,
      { offer },
    );
    expect((await getTranslation(db, id, 'en')).workingCopy).toBeNull();
    expect((await failure(changeStatus(db, id, 'en', 'publish', actor))).code).toBe('no_changes');
    expect((await failure(discardWorkingCopy(db, id, 'en', actor))).code).toBe('no_changes');

    // Publishing the copy puts it live, removes it and stores a snapshot.
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Services 2026', slug: 'services', blocks: hero('New hero') }),
      actor,
      { offer },
    );
    const { revisionId } = await publishPage(db, id, 'en', actor);
    const published = await live(id);
    expect(published.title).toBe('Services 2026');
    expect(published.blocks).toEqual([
      expect.objectContaining({
        type: 'hero',
        data: expect.objectContaining({ title: 'New hero' }),
      }),
    ]);
    expect(published.publishedAt!.getTime()).toBeGreaterThan(before.publishedAt!.getTime());
    expect((await getTranslation(db, id, 'en')).workingCopy).toBeNull();
    expect(await revisionCounts(db, 'page', id)).toEqual(new Map([['en', 2]]));
    expect((await audits('pages.publish', id))[0]).toMatchObject({
      details: { locale: 'en', from: 'published', to: 'published', workingCopy: true, revisionId },
    });
    const history = await pageRevisions(db, id, 'en');
    expect(history.map((r) => r.title)).toEqual(['Services 2026', 'Services']);
    expect(history[0]).toMatchObject({ id: revisionId, publishedBy: 'Owner', slug: 'services' });
  });

  it('logs a slug change of a live address when it is published, not when it is saved', async () => {
    const id = await publishedPage('team');
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Live title', slug: 'people', blocks: hero('Live title') }),
      actor,
      { offer },
    );
    expect(await audits('pages.slug_change', id)).toEqual([]);
    expect((await live(id)).slug).toBe('team');
    // Another page cannot take a slug that a working copy claims.
    const other = await createPage(ctx, { locale: 'en', title: 'Other', slug: 'other' }, actor);
    expect(
      (
        await failure(
          saveTranslation(ctx, other, 'en', content({ slug: 'people' }), actor, { offer }),
        )
      ).code,
    ).toBe('slug_taken');
    // Neither can it become reserved.
    await expect(saveFrontend(db, { reservedSlugs: ['people'] }, actor)).rejects.toSatisfy(
      (error) => error instanceof InvalidInputError && error.reason === 'slug_in_use',
    );

    await publishPage(db, id, 'en', actor);
    expect((await live(id)).slug).toBe('people');
    expect(await audits('pages.slug_change', id)).toEqual([
      expect.objectContaining({
        details: { locale: 'en', from: 'team', to: 'people', published: true },
      }),
    ]);

    // Offline, edited and published again: the last live slug comes from the snapshots.
    await changeStatus(db, id, 'en', 'unpublish', actor);
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Live title', slug: 'our-team', blocks: hero('Live title') }),
      actor,
      { offer },
    );
    // An offline language without a working copy is not online: it changes directly.
    expect((await live(id)).slug).toBe('our-team');
    await publishPage(db, id, 'en', actor);
    expect((await audits('pages.slug_change', id))[0]).toMatchObject({
      details: { locale: 'en', from: 'people', to: 'our-team', published: true },
    });
  });

  it('loads a snapshot into the working copy only, and publishes it like any edit', async () => {
    const id = await publishedPage('history', 'First version');
    for (const title of ['Second version', 'Third version']) {
      await saveTranslation(
        ctx,
        id,
        'en',
        content({ title, slug: 'history', blocks: hero(title) }),
        actor,
        { offer, status: 'publish' },
      );
    }
    const history = await pageRevisions(db, id, 'en');
    expect(history.map((r) => r.title)).toEqual([
      'Third version',
      'Second version',
      'First version',
    ]);
    const first = history[2]!;
    expect(await getPageRevision(db, id, 'en', first.id)).toMatchObject({
      content: { title: 'First version' },
      changed: ['title', 'blocks'],
    });

    const liveBefore = await live(id);
    const result = await rollbackTranslation(ctx, id, 'en', first.id, actor, {
      offer,
      version: (await getTranslation(db, id, 'en')).updatedAt.toISOString(),
    });
    expect(result.workingCopy).toBe(true);
    // Chapter 12: a rollback only writes the working copy.
    const liveAfter = await live(id);
    expect(liveAfter.title).toBe('Third version');
    expect(liveAfter.updatedAt).toEqual(liveBefore.updatedAt);
    expect(liveAfter.blocks).toEqual(liveBefore.blocks);
    expect(await getTranslation(db, id, 'en')).toMatchObject({
      title: 'First version',
      workingCopy: { status: 'draft' },
    });
    expect((await audits('pages.rollback', id))[0]).toMatchObject({
      details: { locale: 'en', revisionId: first.id, workingCopy: true },
    });
    expect((await getPageRevision(db, id, 'en', first.id)).changed).toEqual([]);

    // Reviewed and published as usual.
    expect(await changeStatus(db, id, 'en', 'submit', other)).toBe('published');
    expect((await getTranslation(db, id, 'en')).workingCopy?.status).toBe('in_review');
    expect(
      (await listPages(db, { locale: 'en', status: 'in_review' })).items.map((i) => i.id),
    ).toContain(id);
    expect(await changeStatus(db, id, 'en', 'publish', actor)).toBe('published');
    expect((await live(id)).title).toBe('First version');
    expect((await pageRevisions(db, id, 'en')).map((r) => r.title)).toEqual([
      'First version',
      'Third version',
      'Second version',
      'First version',
    ]);
    expect(
      (
        await failure(
          rollbackTranslation(ctx, id, 'en', '00000000-0000-4000-8000-000000000000', actor, {
            offer,
          }),
        )
      ).code,
    ).toBe('revision_not_found');
  });

  it('refuses to overwrite a working copy someone changed since it was opened', async () => {
    const id = await publishedPage('conflicts');
    const opened = (await getTranslation(db, id, 'en')).updatedAt.toISOString();
    // Another editor saves first: the copy is created.
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'By the other editor', slug: 'conflicts', blocks: hero('x') }),
      other,
      { offer, version: opened },
    );
    const stale = (patch: Partial<ContentInput>) =>
      saveTranslation(ctx, id, 'en', content({ slug: 'conflicts', ...patch }), actor, {
        offer,
        version: opened,
      });
    expect((await failure(stale({ title: 'Mine' }))).code).toBe('edit_conflict');
    const copyVersion = (await getTranslation(db, id, 'en')).updatedAt.toISOString();
    expect(copyVersion).not.toBe(opened);
    // Discarding and rolling back check the version too.
    expect((await failure(discardWorkingCopy(db, id, 'en', actor, { version: opened }))).code).toBe(
      'edit_conflict',
    );
    const [revision] = await pageRevisions(db, id, 'en');
    expect(
      (
        await failure(
          rollbackTranslation(ctx, id, 'en', revision!.id, actor, { offer, version: opened }),
        )
      ).code,
    ).toBe('edit_conflict');
    // Publishing changes the version as well.
    await publishPage(db, id, 'en', other);
    expect((await failure(stale({ title: 'Mine again' }))).code).toBe('edit_conflict');
    expect((await live(id)).title).toBe('By the other editor');
  });

  it('keeps the latest 50 snapshots per language and one of a version published before', async () => {
    const id = await publishedPage('many', 'Version 0');
    // A version published before working copies existed has no snapshot.
    await db.delete(schema.revisions).where(eq(schema.revisions.entityId, id));
    const old = await live(id);
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Version 1', slug: 'many', blocks: hero('Version 1') }),
      actor,
      { offer, status: 'publish' },
    );
    const history = await pageRevisions(db, id, 'en');
    expect(history.map((r) => r.title)).toEqual(['Version 1', 'Version 0']);
    expect(history[1]!.publishedAt).toEqual(old.publishedAt);

    for (let i = 2; i <= REVISIONS_KEPT + 2; i++) {
      await saveTranslation(
        ctx,
        id,
        'en',
        content({ title: `Version ${i}`, slug: 'many', blocks: hero(`Version ${i}`) }),
        actor,
        { offer, status: 'publish' },
      );
    }
    const kept = await pageRevisions(db, id, 'en');
    expect(kept).toHaveLength(REVISIONS_KEPT);
    expect(kept[0]!.title).toBe(`Version ${REVISIONS_KEPT + 2}`);
    expect(kept.at(-1)!.title).toBe('Version 3');
  });

  it('counts the media of the working copy as used until it is published or discarded', async () => {
    const id = await publishedPage('media');
    await saveTranslation(
      ctx,
      id,
      'en',
      content({
        title: 'Live title',
        slug: 'media',
        blocks: [{ type: 'hero', data: { title: 'Live title', background: imageId } }],
      }),
      actor,
      { offer },
    );
    const used = async () =>
      (await usagesOf(db, imageId)).filter((u) => u.module === 'pages' && u.targetId === id);
    expect(await used()).toHaveLength(1);
    // Only the copy uses the image, yet it cannot be deleted.
    await expect(deleteMedia(ctx, imageId, actor)).rejects.toMatchObject({ code: 'in_use' });
    await discardWorkingCopy(db, id, 'en', actor);
    expect(await used()).toEqual([]);
    expect((await live(id)).blocks[0]!.data).toMatchObject({ background: null });
    expect((await audits('pages.discard', id))[0]).toMatchObject({ details: { locale: 'en' } });
  });

  it('keeps the working copy when a language goes offline, and removes it with the language', async () => {
    const id = await publishedPage('offline');
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Changed', slug: 'offline', blocks: hero('Changed') }),
      actor,
      { offer },
    );
    expect(await changeStatus(db, id, 'en', 'unpublish', actor)).toBe('unpublished');
    expect(await getTranslation(db, id, 'en')).toMatchObject({
      status: 'unpublished',
      title: 'Changed',
      workingCopy: { status: 'draft' },
    });
    // Edits go on into the copy, and publishing puts them live.
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Changed again', slug: 'offline', blocks: hero('Changed again') }),
      actor,
      { offer },
    );
    expect((await live(id)).title).toBe('Live title');
    await publishPage(db, id, 'en', actor);
    expect(await live(id)).toMatchObject({ title: 'Changed again', status: 'published' });

    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Pending', slug: 'offline', blocks: hero('Pending') }),
      actor,
      { offer },
    );
    await deletePage(db, id, actor);
    expect(await db.select().from(schema.drafts).where(eq(schema.drafts.entityId, id))).toEqual([]);
    expect(await revisionCounts(db, 'page', id)).toEqual(new Map());
  });

  it('removes the working copy and snapshots of a deleted language', async () => {
    const id = await publishedPage('languages');
    await saveTranslation(
      ctx,
      id,
      'en',
      content({ title: 'Changed', slug: 'languages', blocks: hero('Changed') }),
      actor,
      { offer },
    );
    const { createTranslation } = await import('./pages.ts');
    await createTranslation(
      ctx,
      id,
      { locale: 'ar', title: 'لغات', slug: 'languages', copyFrom: 'en' },
      actor,
    );
    // A new language starts from what the other language's editor shows: its working copy.
    expect((await getTranslation(db, id, 'ar')).blocks[0]).toMatchObject({
      data: { title: 'Changed' },
    });
    await deleteTranslation(db, id, 'en', actor);
    expect(await db.select().from(schema.drafts).where(eq(schema.drafts.entityId, id))).toEqual([]);
    expect(await revisionCounts(db, 'page', id)).toEqual(new Map());
  });
});
