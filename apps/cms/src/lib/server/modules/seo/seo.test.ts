// The redirect table and the 404 log in the database (docs/spec/README.md chapters 16, 17 and 25;
// docs/adr/0023): automatic 301s on slug changes, 410s on deletion, content first, manual
// entries, the CSV import, the one replay of the audit log, the 404 log with its daily limit,
// and the cleanup of both logs. Needs PostgreSQL (TEST_DATABASE_URL).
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
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audit, listAudit } from '../../audit.ts';
import {
  contentAddresses,
  currentRouting,
  resolvePath,
  type ContentRef,
} from '../../content/routes.ts';
import { activeModules, initializeInstance } from '../../instance.ts';
import { migrationSetNames, registry } from '../../modules.ts';
import type { MediaContext } from '../media/library.ts';
import type { BlockOffer } from '../pages/blocks.ts';
import {
  changeStatus,
  createPage,
  createTranslation,
  deletePage,
  deleteTranslation,
  pagesSetup,
  saveTranslation,
  type ContentInput,
} from '../pages/pages.ts';
import {
  createAuthor,
  deleteAuthor,
  deleteAuthorTranslation,
  saveAuthor,
  type AuthorInput,
} from '../posts/authors.ts';
import { createPost, deletePost, savePost, type PostInput } from '../posts/posts.ts';
import { createTerm, deleteTerm, saveTerm } from '../posts/terms.ts';
import { saveRouteTemplates } from '../site/settings.ts';
import { InvalidInputError } from '../site/values.ts';
import { SeoError, type SeoErrorCode, type SeoErrorDetails } from './errors.ts';
import {
  cleanupLogs,
  listNotFound,
  MAX_PATHS_PER_DAY,
  OVERFLOW_PATH,
  recordNotFound,
} from './not-found.ts';
import {
  deleteRedirect,
  exportRedirects,
  getRedirect,
  importRedirects,
  listRedirects,
  redirectCounts,
  saveRedirect,
} from './redirects.ts';
import { REPLAY_KEY, replayRedirectHistory } from './replay.ts';
import {
  readRobots,
  readSeoData,
  saveRobots,
  saveVerification,
  verificationTags,
} from './settings.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

/** The code and details of a SeoError. */
async function failure(run: Promise<unknown>): Promise<{ code: SeoErrorCode } & SeoErrorDetails> {
  try {
    await run;
  } catch (error) {
    if (error instanceof SeoError) return { code: error.code, ...error.details };
    throw error;
  }
  throw new Error('expected a SeoError');
}

const csv = (text: string) => new TextEncoder().encode(text);

describe.skipIf(!baseUrl)('seo: redirects and the 404 log', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let offer: BlockOffer;
  let admin: { id: string; ip: string };

  const page = (patch: Partial<ContentInput> = {}): ContentInput => ({
    title: 'About',
    slug: 'about',
    seo: {},
    blocks: [],
    ...patch,
  });
  const post = (patch: Partial<PostInput> = {}): PostInput => ({
    title: 'Hello',
    slug: 'hello',
    excerpt: '',
    body: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }],
    },
    keyTakeaways: [],
    seo: {},
    ...patch,
  });
  const author = (patch: Partial<AuthorInput> = {}): AuthorInput => ({
    name: 'Writer',
    slug: 'writer',
    jobTitle: '',
    bio: '',
    seo: {},
    avatar: null,
    sameAs: [],
    publicPage: true,
    userId: null,
    ...patch,
  });

  const publish = (id: string, slug: string, locale = 'en') =>
    saveTranslation(ctx, id, locale, page({ title: slug, slug }), admin, {
      offer,
      status: 'publish',
    });
  async function publishedPage(slug: string): Promise<string> {
    const id = await createPage(ctx, { locale: 'en', title: slug, slug }, admin);
    await publish(id, slug);
    return id;
  }
  const address = async (ref: ContentRef, locale = 'en') =>
    (await contentAddresses(db, await currentRouting(db), ref))[locale]!;
  const resolve = async (path: string) => resolvePath(db, await currentRouting(db), path);

  async function entries() {
    const r = schema.redirects;
    return db
      .select({
        from: r.fromPath,
        to: r.toPath,
        status: r.status,
        source: r.source,
        contentType: r.contentType,
        contentId: r.contentId,
        locale: r.locale,
      })
      .from(r)
      .orderBy(asc(r.fromPath));
  }
  const entry = async (from: string) => (await entries()).find((e) => e.from === from);
  const table = async () =>
    Object.fromEntries((await entries()).map((e) => [e.from, e.status === 410 ? 410 : e.to]));

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'seo'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'blog',
      name: 'Example Notes',
      contentLanguages: ['en', 'zh-CN'],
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-seo-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
  });

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('gives a published slug change a 301, collapses chains and claims an address published again', async () => {
    const id = await publishedPage('our-story');
    const first = await address({ type: 'page', id });
    expect(first).toBe('/en/our-story');
    await publish(id, 'story');
    const second = await address({ type: 'page', id });
    expect(await entry(first)).toEqual({
      from: first,
      to: second,
      status: 301,
      source: 'auto',
      contentType: 'page',
      contentId: id,
      locale: 'en',
    });
    expect(await resolve(first)).toEqual({ status: 301, location: second });
    expect(await resolve('/EN/Our-Story/')).toMatchObject({ status: 301, location: second });

    await publish(id, 'history');
    const third = await address({ type: 'page', id });
    expect(await table()).toMatchObject({ [first]: third, [second]: third });

    // Back to the first slug: the address is live again, so its entry goes (content first).
    await publish(id, 'our-story');
    expect(await table()).toEqual({ [second]: first, [third]: first });
    expect((await resolve(first)).status).toBe(200);

    const [latest] = await listAudit(db, { limit: 1 });
    expect(latest).toMatchObject({ action: 'seo.redirects_auto' });
    expect(latest!.details).toMatchObject({
      reason: 'slug_change',
      written: [{ from: third, to: first, status: 301 }],
      followed: [second],
      removed: [first],
    });
  });

  it('writes nothing for slug changes of drafts', async () => {
    const before = await table();
    const id = await createPage(ctx, { locale: 'en', title: 'Draft', slug: 'draft-one' }, admin);
    await saveTranslation(ctx, id, 'en', page({ slug: 'draft-two' }), admin, { offer });
    await deletePage(db, id, admin);
    expect(await table()).toEqual(before);
  });

  it('marks deleted addresses gone (410) with the entries that led to them', async () => {
    const id = await publishedPage('retired');
    await publish(id, 'retired-2');
    const old = '/en/retired';
    const current = await address({ type: 'page', id });
    await deletePage(db, id, admin);
    expect(await entry(current)).toMatchObject({ status: 410, to: null, contentType: 'page' });
    expect(await entry(old)).toMatchObject({ status: 410, to: null });
    expect(await resolve(current)).toEqual({ status: 410 });
    expect(await resolve(old)).toEqual({ status: 410 });

    // A language taken offline before it is deleted had an address too.
    const offline = await publishedPage('offline-later');
    await createTranslation(
      ctx,
      offline,
      { locale: 'zh-CN', title: '下线', slug: 'xiaxian' },
      admin,
    );
    await changeStatus(db, offline, 'en', 'unpublish', admin);
    await deleteTranslation(db, offline, 'en', admin);
    expect(await entry('/en/offline-later')).toMatchObject({ status: 410 });
    // The Chinese draft was never published: no entry.
    await deletePage(db, offline, admin);
    expect(await entry('/zh-cn/xiaxian')).toBeUndefined();

    // Publishing at a gone address claims it again.
    const again = await publishedPage('retired-2');
    expect(await address({ type: 'page', id: again })).toBe(current);
    expect(await entry(current)).toBeUndefined();
    expect(await entry(old)).toMatchObject({ status: 410 });
  });

  it('follows tags, categories, authors and posts', async () => {
    const tag = await createTerm(db, 'tag', { locale: 'en', name: 'Tips', slug: 'tips' }, admin);
    const tagBefore = await address({ type: 'tag', id: tag });
    await saveTerm(
      ctx,
      'tag',
      tag,
      'en',
      { name: 'Hints', slug: 'hints', description: '', seo: {} },
      admin,
    );
    const tagAfter = await address({ type: 'tag', id: tag });
    expect(await entry(tagBefore)).toMatchObject({ to: tagAfter, contentType: 'tag' });
    await deleteTerm(db, 'tag', tag, admin);
    expect(await table()).toMatchObject({ [tagBefore]: 410, [tagAfter]: 410 });

    const writer = await createAuthor(db, { locale: 'en', name: 'Writer', slug: 'writer' }, admin);
    await saveAuthor(ctx, writer, 'en', author({ slug: 'the-writer' }), admin);
    expect(await entry('/en/authors/writer')).toMatchObject({
      to: '/en/authors/the-writer',
      contentType: 'author',
    });
    // A private author page has no address to move; deleting the author leaves the last one it
    // had live behind, never one it only had while private.
    await saveAuthor(ctx, writer, 'en', author({ slug: 'quiet', publicPage: false }), admin);
    expect(await entry('/en/authors/the-writer')).toBeUndefined();
    await deleteAuthor(db, writer, admin);
    expect(await entry('/en/authors/quiet')).toBeUndefined();
    expect(await table()).toMatchObject({
      '/en/authors/writer': 410,
      '/en/authors/the-writer': 410,
    });

    const postId = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello' }, admin);
    await savePost(ctx, postId, 'en', post(), admin, { status: 'publish' });
    await savePost(ctx, postId, 'en', post({ slug: 'hello-again' }), admin, { status: 'publish' });
    expect(await entry('/en/blog/hello')).toMatchObject({ to: '/en/blog/hello-again' });
    await deletePost(db, postId, admin);
    expect(await table()).toMatchObject({ '/en/blog/hello': 410, '/en/blog/hello-again': 410 });
  });

  it('moves an author page that was switched off from the last addresses it had live', async () => {
    const zh = { name: '编辑', slug: 'bianji' };
    const save = (locale: string, patch: Partial<AuthorInput>) =>
      saveAuthor(ctx, id, locale, author(patch), admin);
    const kept = async () =>
      (await db.select().from(schema.offlineAddresses))
        .filter((row) => row.entityType === 'author' && row.entityId === id)
        .map((row) => row.path)
        .sort();
    const id = await createAuthor(db, { locale: 'en', name: 'Editor', slug: 'editor' }, admin);
    await save('zh-CN', zh);

    // Switched off and renamed in the same save, renamed again, and in the other language.
    await save('en', { slug: 'editor-2', publicPage: false });
    expect(await kept()).toEqual(['/en/authors/editor', '/zh-cn/authors/bianji']);
    await save('en', { slug: 'editor-3', publicPage: false });
    await save('zh-CN', { ...zh, slug: 'zhubian', publicPage: false });
    expect(await entry('/en/authors/editor')).toBeUndefined();
    expect(await kept()).toEqual(['/en/authors/editor', '/zh-cn/authors/bianji']);

    // Switched on with one more slug: every language moves, from its last live address only.
    await save('en', { slug: 'chief-editor' });
    expect(await entry('/en/authors/editor')).toMatchObject({
      to: '/en/authors/chief-editor',
      status: 301,
      contentType: 'author',
      contentId: id,
      locale: 'en',
    });
    expect(await entry('/zh-cn/authors/bianji')).toMatchObject({ to: '/zh-cn/authors/zhubian' });
    expect(await entry('/en/authors/editor-2')).toBeUndefined();
    expect(await entry('/en/authors/editor-3')).toBeUndefined();
    expect(await kept()).toEqual([]);

    // Off and on again without a change: nothing new, nothing left behind.
    const before = await table();
    await save('en', { slug: 'chief-editor', publicPage: false });
    await save('en', { slug: 'chief-editor' });
    expect(await table()).toEqual(before);
    expect(await kept()).toEqual([]);

    // The author page's template changes while it is off.
    await save('en', { slug: 'chief-editor', publicPage: false });
    const setAuthorRoute = (author: string) =>
      saveRouteTemplates(db, { routes: { author }, confirmed: null }, admin);
    const { templates } = await currentRouting(db);
    await setAuthorRoute('/{locale}/team/{slug}');
    await save('en', { slug: 'chief-editor' });
    expect(await table()).toMatchObject({
      '/en/authors/chief-editor': '/en/team/chief-editor',
      '/en/authors/editor': '/en/team/chief-editor',
      '/zh-cn/authors/zhubian': '/zh-cn/team/zhubian',
    });

    // Another author took the address meanwhile: it stays with that one.
    await save('en', { slug: 'chief-editor', publicPage: false });
    await save('en', { slug: 'retired-editor', publicPage: false });
    const heir = await createAuthor(
      db,
      { locale: 'en', name: 'Heir', slug: 'chief-editor' },
      admin,
    );
    await save('en', { slug: 'retired-editor' });
    expect(await entry('/en/team/chief-editor')).toBeUndefined();
    expect((await resolve('/en/team/chief-editor')).status).toBe(200);
    await deleteAuthor(db, heir, admin);

    // Deleted while off: 410 at the last live addresses, language by language.
    await save('en', { slug: 'retired-editor', publicPage: false });
    await save('en', { slug: 'never-live', publicPage: false });
    await deleteAuthorTranslation(db, id, 'zh-CN', admin);
    expect(await entry('/zh-cn/team/zhubian')).toMatchObject({ status: 410 });
    expect(await entry('/en/team/retired-editor')).toBeUndefined();
    expect(await kept()).toEqual(['/en/team/retired-editor']);
    await deleteAuthor(db, id, admin);
    expect(await entry('/en/team/retired-editor')).toMatchObject({ status: 410 });
    expect(await entry('/en/team/never-live')).toBeUndefined();
    expect(await kept()).toEqual([]);
    await setAuthorRoute(templates.author);
  });

  it('checks manual entries: form, taken and live sources, loops and gone targets', async () => {
    const live = await address({ type: 'page', id: await publishedPage('contact') });
    expect(
      await failure(saveRedirect(db, null, { from: 'no', to: '', status: '302' }, admin)),
    ).toMatchObject({ code: 'invalid', fields: ['status', 'from'] });
    expect(
      await failure(saveRedirect(db, null, { from: '/x', to: '/y', status: '410' }, admin)),
    ).toMatchObject({ code: 'invalid', fields: ['to'] });

    const id = await saveRedirect(
      db,
      null,
      { from: ' /Old-Contact/ ', to: live, status: '301' },
      admin,
    );
    expect(await getRedirect(db, id)).toMatchObject({
      from: '/old-contact',
      to: live,
      status: 301,
      source: 'manual',
      updatedBy: 'Owner',
    });
    expect(
      await failure(
        saveRedirect(db, null, { from: '/old-contact', to: '/a', status: '301' }, admin),
      ),
    ).toMatchObject({ code: 'from_taken', fields: ['from'] });
    expect(
      await failure(saveRedirect(db, null, { from: live, to: '/a', status: '301' }, admin)),
    ).toMatchObject({ code: 'from_live', fields: ['from'] });

    await saveRedirect(db, null, { from: '/loop-a', to: '/loop-b', status: '301' }, admin);
    expect(
      await failure(
        saveRedirect(db, null, { from: '/loop-b', to: '/loop-a', status: '301' }, admin),
      ),
    ).toMatchObject({ code: 'loop', fields: ['to'] });
    await saveRedirect(db, null, { from: '/closed', to: '', status: '410' }, admin);
    expect(
      await failure(
        saveRedirect(db, null, { from: '/to-closed', to: '/closed', status: '301' }, admin),
      ),
    ).toMatchObject({ code: 'target_gone', fields: ['to'] });

    // A new entry at an entry's target: the earlier one follows it.
    await saveRedirect(
      db,
      null,
      { from: '/loop-b', to: 'https://example.org/b', status: '301' },
      admin,
    );
    expect(await entry('/loop-a')).toMatchObject({ to: 'https://example.org/b', source: 'manual' });
    expect(await resolve('/loop-a')).toEqual({ status: 301, location: 'https://example.org/b' });

    // Editing moves the source (a new entry); an automatic entry becomes manual but keeps its
    // content.
    const moved = await saveRedirect(
      db,
      id,
      { from: '/older-contact', to: live, status: '301' },
      admin,
    );
    expect(await entry('/old-contact')).toBeUndefined();
    expect(await getRedirect(db, moved)).toMatchObject({ from: '/older-contact', to: live });
    const auto = (await listRedirects(db, { source: 'auto' })).items[0]!;
    await saveRedirect(
      db,
      auto.id,
      { from: auto.from, to: '/en/contact?from=old', status: '301' },
      admin,
    );
    expect(await getRedirect(db, auto.id)).toMatchObject({
      source: 'manual',
      contentType: auto.contentType,
      contentId: auto.contentId,
      to: '/en/contact?from=old',
    });

    await deleteRedirect(db, moved, admin);
    expect((await failure(getRedirect(db, moved))).code).toBe('not_found');
    expect((await failure(deleteRedirect(db, moved, admin))).code).toBe('not_found');
    expect((await failure(getRedirect(db, 'not-a-uuid'))).code).toBe('not_found');

    const actions = (await listAudit(db, { limit: 20 })).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(['seo.redirect_create', 'seo.redirect_update', 'seo.redirect_delete']),
    );
    expect((await listRedirects(db, { q: 'LOOP' })).items.map((i) => i.from).sort()).toEqual([
      '/loop-a',
      '/loop-b',
    ]);
    expect((await listRedirects(db, { status: 410 })).items.every((i) => i.status === 410)).toBe(
      true,
    );
    // A page after the last one is the last one: deleting its only entry leaves the address there.
    const loops = { q: 'LOOP', pageSize: 1 };
    expect(await listRedirects(db, { ...loops, page: 9 })).toMatchObject({ page: 2, total: 2 });
    expect((await listRedirects(db, { ...loops, page: 9 })).items).toHaveLength(1);
    expect(await listRedirects(db, { q: 'no-such-entry', page: 9 })).toMatchObject({ page: 1 });
    const counts = await redirectCounts(db);
    expect(counts.total).toBe((await entries()).length);
    expect(counts.moved + counts.gone).toBe(counts.total);
    expect(counts.external).toBe(2);
  });

  it('imports a CSV file as a whole, or reports every problem and writes nothing', async () => {
    const live = await address({ type: 'page', id: await publishedPage('pricing') });
    expect(await failure(importRedirects(db, csv('a,b,c\n/x,/y,301\n'), admin))).toMatchObject({
      code: 'csv',
      file: 'header',
    });
    expect(await failure(importRedirects(db, csv('from,to,status\n\n'), admin))).toMatchObject({
      file: 'empty',
    });
    expect(
      await failure(importRedirects(db, new Uint8Array([0x66, 0xff, 0xfe, 0x0a]), admin)),
    ).toMatchObject({ file: 'encoding' });

    const before = await table();
    const bad = [
      'from,to,status',
      '/ok,/fine,301',
      'bad,/x,301',
      '/y,,302',
      '/z,/w',
      '/ok,/again,',
      '/g,/somewhere,410',
      `${live},/x,301`,
      '/l1,/l2,301',
      '/l2,/l1,301',
      '/to-gone,/closed,301',
    ].join('\n');
    expect(await failure(importRedirects(db, csv(bad), admin))).toEqual({
      code: 'csv',
      rows: [
        { line: 3, code: 'from' },
        { line: 4, code: 'status' },
        { line: 5, code: 'columns' },
        { line: 6, code: 'duplicate' },
        { line: 7, code: 'to_not_allowed' },
        { line: 8, code: 'from_live' },
        { line: 10, code: 'loop' },
        { line: 11, code: 'target_gone' },
      ],
    });
    expect(await table()).toEqual(before);

    const good =
      '\uFEFFFrom,To,Status\r\n/csv-a,/csv-b,\r\n"/csv-c","/csv-b",301\r\n/csv-gone,,410\r\n';
    expect(await importRedirects(db, csv(good), admin)).toEqual({
      rows: 3,
      created: 3,
      updated: 0,
      followed: 0,
    });
    expect(await table()).toMatchObject({
      '/csv-a': '/csv-b',
      '/csv-c': '/csv-b',
      '/csv-gone': 410,
    });
    expect((await entry('/csv-a'))!.source).toBe('import');
    // A new source that entries led to: they follow it. An existing source is overwritten.
    const next = `from,to,status\n/csv-b,${live},301\n/csv-gone,https://example.org/b,301\n`;
    expect(await importRedirects(db, csv(next), admin)).toEqual({
      rows: 2,
      created: 1,
      updated: 1,
      followed: 2,
    });
    expect(await table()).toMatchObject({
      '/csv-a': live,
      '/csv-b': live,
      '/csv-c': live,
      '/csv-gone': 'https://example.org/b',
    });

    // The export reads back as it is.
    const exported = await exportRedirects(db);
    expect(exported.startsWith('from,to,status\r\n')).toBe(true);
    expect(exported).toContain(`/csv-a,${live},301\r\n`);
    expect(exported).toContain('/csv-gone,https://example.org/b,301\r\n');
    const total = (await entries()).length;
    expect(await importRedirects(db, csv(exported), admin)).toMatchObject({
      rows: total,
      created: 0,
      updated: total,
    });
    const [latest] = await listAudit(db, { limit: 1 });
    expect(latest).toMatchObject({ action: 'seo.redirects_import' });
  });

  it('reads back an exported table without changing a rule, percent signs included (#20)', async () => {
    await db.delete(schema.redirects);
    const rules: [string, string][] = [
      ['/old', '/sku-%2541'],
      ['/from-%2541', '/new'],
      ['/sale-50%25', '/sale'],
      ['/plain', '/sku-%2541?code=%2541&size=50%25#part-%2541'],
      ['/outside', 'https://example.com/a%2541?q=%2541#x%25'],
      ['/%E4%B8%AD%E6%96%87-100%25', '/%C3%BCber-100%25'],
      ['/quoted,%22a%22', '/b,%22c%22'],
      ['/twice-%252541', '/thrice-%252541'],
    ];
    for (const [from, to] of rules)
      await saveRedirect(db, null, { from, to, status: '301' }, admin);
    await saveRedirect(db, null, { from: '/gone-%2541', to: '', status: '410' }, admin);
    const before = await table();
    expect(before).toMatchObject({
      '/old': '/sku-%41',
      '/from-%41': '/new',
      '/sale-50%': '/sale',
      '/plain': '/sku-%41?code=%2541&size=50%25#part-%2541',
      '/twice-%2541': '/thrice-%2541',
      '/gone-%41': 410,
    });
    const exported = await exportRedirects(db);
    const total = rules.length + 1;
    expect(await importRedirects(db, csv(exported), admin)).toEqual({
      rows: total,
      created: 0,
      updated: total,
      followed: 0,
    });
    expect(await table()).toEqual(before);
    expect(await exportRedirects(db)).toBe(exported);
  });

  it('imports nothing when a cell is not closed or goes on after its quotes (#21)', async () => {
    await db.delete(schema.redirects);
    await saveRedirect(db, null, { from: '/existing', to: '/initial', status: '301' }, admin);
    const before = await table();
    const rows = async (text: string) =>
      (await failure(importRedirects(db, csv(text), admin))) as unknown;
    expect(await rows('from,to,status\n/existing,/change,301\n/last,"/end"extra,301\n')).toEqual({
      code: 'csv',
      rows: [{ line: 3, code: 'quotes' }],
    });
    expect(await rows('from,to,status\n/existing,/change,301\n/last,/end,"301')).toEqual({
      code: 'csv',
      rows: [{ line: 3, code: 'quotes' }],
    });
    // An open quote takes the following lines with it: the line it starts on is named.
    expect(await rows('from,to,status\n/a,"/b,301\n/c,/d,301\nbad,/e,301\n')).toEqual({
      code: 'csv',
      rows: [{ line: 2, code: 'quotes' }],
    });
    // A lone quote is no empty line, and other lines are still checked.
    expect(await rows('from,to,status\nbad,/x,301\n/a,/b,301\n"')).toEqual({
      code: 'csv',
      rows: [
        { line: 2, code: 'from' },
        { line: 4, code: 'quotes' },
      ],
    });
    for (const header of [
      '"from,to,status"',
      '"from,to",status',
      'from,to,status,',
      '"from"x,to,status',
      '"from,to,status',
    ]) {
      expect(await rows(`${header}\n/existing,/change,301\n`), header).toEqual({
        code: 'csv',
        file: 'header',
      });
    }
    expect(await table()).toEqual(before);
    // What was fine stays fine: every cell quoted, spaces after a closing quote.
    expect(
      await importRedirects(
        db,
        csv('"from","to","status"\r\n"/existing" ,"/change"  ,\r\n"/q","/a""b",301'),
        admin,
      ),
    ).toMatchObject({ rows: 2, created: 1, updated: 1 });
    expect(await table()).toMatchObject({ '/existing': '/change', '/q': '/a"b' });
  });

  it('replays the slug and route changes logged before the table once', async () => {
    await db.delete(schema.redirects);
    await db.delete(schema.auditLog);
    const id = await publishedPage('current-slug');
    const current = await address({ type: 'page', id });
    const log = (action: string, details: Record<string, unknown>, targetId = id) =>
      audit(db, { action, actorId: admin.id, targetType: 'page', targetId, details });
    // A slug change under an older page template, then the change of the template.
    await log('pages.slug_change', { locale: 'en', from: 'legacy', to: 'current-slug' });
    await log('site.routes_change', {
      before: { page: '/{locale}/pages/{slug}' },
      after: { page: '/{locale}/{slug}' },
      addresses: [{ type: 'page', id, locale: 'en', from: '/en/pages/current-slug', to: current }],
    });
    // Changes of addresses that were not live are skipped.
    await log('pages.slug_change', { locale: 'en', from: 'draft', to: 'x', published: false });
    await log('posts.author_slug_change', { locale: 'en', from: 'a', to: 'b', public: false });

    expect(await replayRedirectHistory(db)).toBe(2);
    expect(await table()).toEqual({
      '/en/pages/legacy': current,
      '/en/pages/current-slug': current,
    });
    expect(await entry('/en/pages/legacy')).toMatchObject({
      source: 'auto',
      contentType: 'page',
      contentId: id,
    });
    const [marker] = await db
      .select({ value: schema.settings.value })
      .from(schema.settings)
      .where(eq(schema.settings.key, REPLAY_KEY));
    expect(marker!.value).toMatchObject({ entries: 4, written: 2 });
    expect(await replayRedirectHistory(db)).toBeNull();
  });

  it('logs 404 reports per path and day, with a daily limit of paths', async () => {
    const day1 = new Date('2026-03-10T12:00:00Z');
    expect(
      await recordNotFound(
        db,
        [
          {
            path: '/Missing/?utm_source=x',
            referrer: 'https://search.example/q?x=1',
            userAgent: 'Bot\u0000/1',
          },
          { path: '/missing', referrer: 'javascript:alert(1)' },
          // PostgreSQL cannot store U+0000: the referrer is dropped, the report kept.
          { path: '/missing', referrer: 'https://search.example/\u0000' },
          { path: 'nope' },
          { path: '/other' },
          // Too long for an index (3,000 bytes): left out, the rest of the batch is kept.
          {
            path: `/${Array.from({ length: 999 }, (_, n) => String.fromCodePoint(0x4e00 + n * 17)).join('')}`,
          },
        ],
        day1,
      ),
    ).toBe(4);
    await recordNotFound(
      db,
      [{ path: '/missing', userAgent: 'Later' }],
      new Date('2026-03-12T08:00:00Z'),
    );
    const day3 = new Date('2026-03-12T20:00:00Z');
    const week = await listNotFound(db, { days: 7 }, day3);
    expect(week).toMatchObject({ total: 2, overflow: 0 });
    expect(week.items[0]).toMatchObject({
      path: '/missing',
      hits: 4,
      days: 2,
      lastReferrer: 'https://search.example/q?x=1',
      lastUserAgent: 'Later',
      redirect: null,
    });
    expect(week.items[0]!.firstSeenAt.toISOString()).toBe(day1.toISOString());
    expect(week.items[1]).toMatchObject({ path: '/other', hits: 1, lastReferrer: null });
    expect((await listNotFound(db, { days: 1 }, day3)).items.map((i) => i.path)).toEqual([
      '/missing',
    ]);
    expect((await listNotFound(db, { days: 7, q: 'OTH' }, day3)).total).toBe(1);

    await saveRedirect(db, null, { from: '/missing', to: '/en/contact', status: '301' }, admin);
    expect((await listNotFound(db, { days: 7 }, day3)).items[0]!.redirect).toMatchObject({
      status: 301,
      to: '/en/contact',
    });

    // A day full of paths: reports of known paths still count, new ones go to `*`.
    const full = new Date('2026-03-20T10:00:00Z');
    await db.execute(sql`
      insert into not_found_log (day, path, hits, first_seen_at, last_seen_at)
      select '2026-03-20', '/filler-' || i, 1, ${full}, ${full}
      from generate_series(1, ${MAX_PATHS_PER_DAY - 1}) as i`);
    await recordNotFound(
      db,
      [{ path: '/last-one' }, { path: '/one-too-many' }, { path: '/filler-1' }],
      full,
    );
    await recordNotFound(db, [{ path: '/another' }, { path: '/another' }], full);
    const rows = await db
      .select({ path: schema.notFoundLog.path, hits: schema.notFoundLog.hits })
      .from(schema.notFoundLog)
      .where(
        sql`${schema.notFoundLog.day} = '2026-03-20' and ${schema.notFoundLog.path} in ('/last-one', '/one-too-many', '/filler-1', ${OVERFLOW_PATH})`,
      )
      .orderBy(schema.notFoundLog.path);
    expect(rows).toEqual([
      { path: OVERFLOW_PATH, hits: 3 },
      { path: '/filler-1', hits: 2 },
      { path: '/last-one', hits: 1 },
    ]);
    const that = await listNotFound(db, { days: 1, pageSize: 1 }, full);
    expect(that).toMatchObject({ total: MAX_PATHS_PER_DAY, overflow: 3 });
    expect(that.items.map((i) => i.path)).toEqual(['/filler-1']);
  });

  it('cleans up the 404 log and the audit log after their retention', async () => {
    const now = new Date('2026-06-09T00:00:00Z');
    await db.insert(schema.auditLog).values([
      { action: 'test.old', at: new Date('2025-06-08T00:00:00Z') },
      { action: 'test.kept', at: new Date('2025-06-11T00:00:00Z') },
    ]);
    const before = await db.$count(schema.notFoundLog);
    const result = await cleanupLogs(db, { notFoundDays: 90, auditDays: 365 }, now);
    // 90 days with today: 2026-03-12 is the first day kept, the two rows of 2026-03-10 go.
    expect(result).toEqual({ notFound: 2, audit: 1 });
    expect(await db.$count(schema.notFoundLog)).toBe(before - 2);
    const actions = (await db.select({ action: schema.auditLog.action }).from(schema.auditLog)).map(
      (a) => a.action,
    );
    expect(actions).toContain('test.kept');
    expect(actions).not.toContain('test.old');
  });

  it('keeps robots and verification settings, refusing clashing meta names', async () => {
    // The setting keeps the switch and the further rules; the crawlers robots.txt turns away are
    // ticks on the crawler list (crawlers.test.ts).
    expect(await readSeoData(db, 'seo.robots')).toEqual({ index: true, extra: '' });
    expect(await readRobots(db)).toEqual({ index: true, blockedAiCrawlers: [], extra: '' });
    expect(
      await saveRobots(
        db,
        { index: false, blockedAiCrawlers: ['GPTBot', 'CCBot'], extra: 'Disallow: /tmp' },
        admin,
      ),
    ).toEqual({ index: false, blockedAiCrawlers: ['GPTBot', 'CCBot'], extra: 'Disallow: /tmp' });
    expect(await readSeoData(db, 'seo.robots')).toEqual({ index: false, extra: 'Disallow: /tmp' });
    expect(await readRobots(db)).toMatchObject({
      index: false,
      blockedAiCrawlers: ['GPTBot', 'CCBot'],
    });
    await expect(
      saveRobots(db, { index: true, blockedAiCrawlers: ['NotACrawler'], extra: '' }, admin),
    ).rejects.toThrow(InvalidInputError);
    // Nothing of a refused form is kept.
    expect(await readRobots(db)).toMatchObject({ index: false });

    await expect(
      saveVerification(
        db,
        {
          google: '',
          bing: '',
          baidu: '',
          yandex: '',
          others: [{ name: 'msvalidate.01', content: 'x' }],
        },
        admin,
      ),
    ).rejects.toThrow(InvalidInputError);
    const saved = await saveVerification(
      db,
      {
        google: 'g-token',
        bing: '',
        baidu: 'b-token',
        yandex: '',
        others: [{ name: 'p:domain_verify', content: 'p' }],
      },
      admin,
    );
    expect(verificationTags(saved)).toEqual([
      { name: 'google-site-verification', content: 'g-token' },
      { name: 'baidu-site-verification', content: 'b-token' },
      { name: 'p:domain_verify', content: 'p' },
    ]);
    const [latest] = await listAudit(db, { limit: 1 });
    expect(latest).toMatchObject({
      action: 'seo.update',
      details: { 'seo.verification': ['baidu', 'google', 'others'] },
    });
    expect(JSON.stringify(latest!.details)).not.toContain('g-token');
  });
});
