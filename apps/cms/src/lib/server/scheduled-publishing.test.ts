// Scheduled publishing (chapter 6, "定时发布"; chapter 2, pg-boss tasks; docs/adr/0021): a job
// on the `publish` queue publishes through publishPage / publishPost at its time, in the name of
// whoever scheduled it, from the working copy as it is then. Stale jobs do nothing, refusals are
// recorded, and nothing goes live before the time. Needs a PostgreSQL server (TEST_DATABASE_URL).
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
import { Jobs, JOBS_SCHEMA, PUBLISH_RETRY_LIMIT } from '@bluepax/jobs';
import { TestClock } from '@bluepax/jobs/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAudit } from './audit.ts';
import { findSchedule, SCHEDULE_MIN_LEAD_MS, type PublishQueue } from './content/schedules.ts';
import { activeModules, initializeInstance } from './instance.ts';
import { switchModule } from './module-switches.ts';
import { migrationSetNames, registry } from './modules.ts';
import { createCategory } from './modules/catalog/categories.ts';
import { createItem, getItemTranslation, saveItem } from './modules/catalog/items.ts';
import type { MediaContext } from './modules/media/library.ts';
import type { BlockOffer } from './modules/pages/blocks.ts';
import { PageError, type PageErrorCode } from './modules/pages/errors.ts';
import {
  changeStatus,
  createPage,
  createTranslation,
  deleteTranslation,
  discardWorkingCopy,
  getPage,
  getTranslation,
  listPages,
  pagesSetup,
  saveTranslation,
  unschedulePage,
  type ContentInput,
} from './modules/pages/pages.ts';
import { PostError } from './modules/posts/errors.ts';
import {
  changePostStatus,
  createPost,
  createPostTranslation,
  getPost,
  getPostTranslation,
  listPosts,
  savePost,
  unschedulePost,
  type PostInput,
} from './modules/posts/posts.ts';
import { createTerm } from './modules/posts/terms.ts';
import { createRole, createUser } from './modules/users/accounts.ts';
import {
  PUBLISHERS,
  runScheduledPublication,
  type ScheduledPublisher,
} from './scheduled-publishing.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));

/** A queue that only records what was sent and cancelled; jobs run when a test says so. */
function recordingQueue() {
  const sent: { id: string; scheduleId: string; startAfter: Date }[] = [];
  const cancelled: string[] = [];
  const queue: PublishQueue = {
    async send(_name, data, options) {
      sent.push({ id: options.id, scheduleId: data.scheduleId, startAfter: options.startAfter });
      return options.id;
    },
    async cancel(_name, ids) {
      cancelled.push(...(Array.isArray(ids) ? ids : [ids]));
    },
  };
  return { queue, sent, cancelled, last: () => sent.at(-1)! };
}

/** A time `minutes` from now, to the minute, as the editor's input would give. */
function inMinutes(minutes: number): Date {
  const at = new Date(Date.now() + minutes * 60_000);
  at.setUTCSeconds(0, 0);
  return at;
}

async function pageFailure(
  run: Promise<unknown>,
): Promise<{ code: PageErrorCode; fields: string[] }> {
  try {
    await run;
  } catch (error) {
    if (error instanceof PageError) return { code: error.code, fields: error.details.fields ?? [] };
    throw error;
  }
  throw new Error('expected a PageError');
}

describe.skipIf(!baseUrl)('scheduled publishing', { timeout: 60_000 }, () => {
  let url: string;
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let offer: BlockOffer;
  let admin: { id: string; ip: string };
  let editor: { id: string; ip: string };
  let writerRole: string;
  let editorRole: string;
  let guides: string;
  let jobs: Jobs;
  let clock: TestClock;

  const page = (patch: Partial<ContentInput> = {}): ContentInput => ({
    title: 'Launch',
    slug: 'launch',
    seo: {},
    blocks: [],
    ...patch,
  });
  const doc = (text: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
  const post = (patch: Partial<PostInput> = {}): PostInput => ({
    title: 'Hello',
    slug: 'hello',
    excerpt: '',
    body: doc('Words'),
    keyTakeaways: [],
    seo: {},
    ...patch,
  });

  async function livePage(pageId: string, locale = 'en') {
    const t = schema.pagesTranslations;
    const [row] = await db
      .select()
      .from(t)
      .where(and(eq(t.entityId, pageId), eq(t.locale, locale)));
    return row!;
  }

  async function livePost(postId: string, locale = 'en') {
    const t = schema.postsTranslations;
    const [row] = await db
      .select()
      .from(t)
      .where(and(eq(t.entityId, postId), eq(t.locale, locale)));
    return row!;
  }

  async function audits(action: string, targetId: string) {
    return (await listAudit(db, { limit: 200 })).filter(
      (a) => a.action === action && a.targetId === targetId,
    );
  }

  /** Runs the job a recording queue sent last (or the given one) as the worker would. */
  const run = (job: { id: string; scheduleId: string }, retryCount = 0) =>
    runScheduledPublication(db, { id: job.id, data: { scheduleId: job.scheduleId }, retryCount });

  /** A page published in English with a hero block. */
  async function publishedPage(slug: string, title = 'Live'): Promise<string> {
    const id = await createPage(ctx, { locale: 'en', title, slug }, admin);
    await saveTranslation(
      ctx,
      id,
      'en',
      page({ title, slug, blocks: [{ type: 'hero', data: { title } }] }),
      admin,
      { offer, status: 'publish' },
    );
    return id;
  }

  /** What the worker of the real queue did with each job it took, in order. */
  const outcomes: string[] = [];
  let working = false;
  /** Starts the worker of the real queue (once) and forgets the earlier outcomes. */
  async function startWorker(): Promise<void> {
    outcomes.length = 0;
    if (working) return;
    working = true;
    await jobs.work('publish', async (job) => {
      outcomes.push(await runScheduledPublication(db, job));
    });
  }

  async function jobRows(): Promise<{ id: string; state: string; startAfter: Date }[]> {
    const result = await pool.query<{ id: string; state: string; startAfter: Date }>(
      `select id, state, start_after as "startAfter" from ${JOBS_SCHEMA}.job where name = 'publish' order by created_on`,
    );
    return result.rows;
  }

  beforeAll(async () => {
    url = await freshTestDatabase(baseUrl!, 'scheduled');
    pool = createPool(url, 4);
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
    admin = { id: adminId!, ip: '203.0.113.7' };
    const [role] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.key, 'editor'));
    editorRole = role!.id;
    writerRole = await createRole(db, {
      key: 'writer',
      name: 'Writer',
      permissions: ['pages.edit', 'posts.edit', 'media.edit'],
    });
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-scheduled-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
    guides = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'Guides', slug: 'guides' },
      admin,
    );
    // The real queue, with a clock the tests move: pg-boss's statements read its time.
    clock = new TestClock(new Date());
    jobs = new Jobs({ connectionString: url, worker: true, name: 'test', log: () => {}, clock });
    await jobs.start();
  });

  afterAll(async () => {
    await jobs?.stop(1000);
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('publishes a draft at its time through the queue, and catches up after the worker was away', async () => {
    const id = await createPage(ctx, { locale: 'en', title: 'Launch', slug: 'launch' }, admin);
    const at = inMinutes(60);
    const result = await saveTranslation(ctx, id, 'en', page({ title: 'Launch day' }), admin, {
      offer,
      schedule: { at, queue: jobs },
    });
    // Saved first, then scheduled; the language stays a draft until the time.
    expect(result).toEqual({
      status: 'draft',
      workingCopy: false,
      slugChanged: false,
      scheduledAt: at,
    });
    const row = await findSchedule(db, 'page', id, 'en');
    expect(row).toMatchObject({ status: 'scheduled', publishAt: at, scheduledBy: admin.id });
    expect(await jobRows()).toEqual([{ id: row!.jobId, state: 'created', startAfter: at }]);
    expect((await getTranslation(db, id, 'en')).schedule).toMatchObject({
      status: 'scheduled',
      scheduledBy: 'Owner',
      overdue: false,
    });
    expect(await audits('pages.schedule', id)).toMatchObject([
      { actorName: 'Owner', details: { locale: 'en', at: at.toISOString() } },
    ]);

    // No worker while the time passes (a stop, an upgrade): the job waits in the queue.
    await clock.setTime(at.getTime() + 3 * 60 * 60_000);
    expect((await livePage(id)).status).toBe('draft');
    // The worker comes back and takes it.
    await startWorker();
    await jobs.drain('publish');
    expect(outcomes).toEqual(['published']);
    const live = await livePage(id);
    expect(live).toMatchObject({ status: 'published', title: 'Launch day', updatedBy: admin.id });
    expect(await findSchedule(db, 'page', id, 'en')).toBeUndefined();
    // "由计划发布": in the scheduler's name, without an address, marked as scheduled.
    const [published] = await audits('pages.publish', id);
    expect(published).toMatchObject({
      actorName: 'Owner',
      ip: null,
      details: { locale: 'en', scheduled: { id: row!.id, at: at.toISOString() } },
    });
    expect((await jobRows()).map((j) => j.state)).toEqual(['completed']);
  });

  it('voids the old job when rescheduled or cancelled', async () => {
    const id = await createPage(ctx, { locale: 'en', title: 'Moved', slug: 'moved' }, admin);
    const q = recordingQueue();
    const first = inMinutes(30);
    await saveTranslation(ctx, id, 'en', page({ title: 'Moved', slug: 'moved' }), admin, {
      offer,
      schedule: { at: first, queue: q.queue },
    });
    const old = q.last();
    const second = inMinutes(90);
    await saveTranslation(ctx, id, 'en', page({ title: 'Moved', slug: 'moved' }), editor, {
      offer,
      schedule: { at: second, queue: q.queue },
    });
    const current = q.last();
    // One schedule per language: the same row, a new time and a new job; the old job cancelled.
    expect(current.scheduleId).toBe(old.scheduleId);
    expect(await findSchedule(db, 'page', id, 'en')).toMatchObject({
      publishAt: second,
      jobId: current.id,
      scheduledBy: editor.id,
    });
    expect(q.cancelled).toEqual([old.id]);
    expect((await audits('pages.schedule', id))[0]).toMatchObject({
      actorName: 'Eddie Editor',
      details: { at: second.toISOString(), previousAt: first.toISOString() },
    });
    // The old job comes due anyway (its cancellation is only tidiness): nothing happens.
    expect(await run(old)).toBe('stale');
    expect((await livePage(id)).status).toBe('draft');

    // Cancelling removes the schedule; its job then does nothing either.
    await unschedulePage(db, q.queue, id, 'en', admin);
    expect(await findSchedule(db, 'page', id, 'en')).toBeUndefined();
    expect(q.cancelled).toEqual([old.id, current.id]);
    expect((await audits('pages.unschedule', id))[0]).toMatchObject({
      actorName: 'Owner',
      details: { locale: 'en', at: second.toISOString(), reason: 'cancelled' },
    });
    expect(await run(current)).toBe('stale');
    expect((await livePage(id)).status).toBe('draft');
    expect(await pageFailure(unschedulePage(db, q.queue, id, 'en', admin))).toEqual({
      code: 'not_scheduled',
      fields: [],
    });
  });

  it('cancels the job of a schedule in pg-boss when it is rescheduled', async () => {
    const id = await createPage(ctx, { locale: 'en', title: 'Real', slug: 'real-queue' }, admin);
    await saveTranslation(ctx, id, 'en', page({ title: 'Real', slug: 'real-queue' }), admin, {
      offer,
      schedule: { at: new Date(clock.now() + 60 * 60_000), queue: jobs },
    });
    const firstJob = (await findSchedule(db, 'page', id, 'en'))!.jobId;
    await saveTranslation(ctx, id, 'en', page({ title: 'Real', slug: 'real-queue' }), admin, {
      offer,
      schedule: { at: new Date(clock.now() + 2 * 60 * 60_000), queue: jobs },
    });
    const secondJob = (await findSchedule(db, 'page', id, 'en'))!.jobId;
    const states = new Map((await jobRows()).map((j) => [j.id, j.state]));
    expect(states.get(firstJob)).toBe('cancelled');
    expect(states.get(secondJob)).toBe('created');
    await unschedulePage(db, jobs, id, 'en', admin);
    expect(new Map((await jobRows()).map((j) => [j.id, j.state])).get(secondJob)).toBe('cancelled');
  });

  it('refuses times less than a minute ahead and languages with nothing to publish', async () => {
    const q = recordingQueue();
    const id = await publishedPage('steady');
    const soon = new Date(Date.now() + SCHEDULE_MIN_LEAD_MS - 5_000);
    expect(
      await pageFailure(
        saveTranslation(ctx, id, 'en', page({ title: 'Live', slug: 'steady' }), admin, {
          offer,
          schedule: { at: soon, queue: q.queue },
        }),
      ),
    ).toEqual({ code: 'schedule_past', fields: ['scheduleAt'] });
    // Published and unchanged: the publish button is not offered, nor is scheduling.
    const live = await getTranslation(db, id, 'en');
    expect(
      await pageFailure(
        saveTranslation(
          ctx,
          id,
          'en',
          page({ title: 'Live', slug: 'steady', blocks: live.blocks }),
          admin,
          { offer, schedule: { at: inMinutes(10), queue: q.queue } },
        ),
      ),
    ).toEqual({ code: 'no_changes', fields: [] });
    expect(await findSchedule(db, 'page', id, 'en')).toBeUndefined();
  });

  it('publishes the working copy as it is at the time, edits after scheduling included', async () => {
    const q = recordingQueue();
    const id = await publishedPage('evolving', 'Version 1');
    const blocks = (await getTranslation(db, id, 'en')).blocks;
    await saveTranslation(
      ctx,
      id,
      'en',
      page({ title: 'Version 2', slug: 'evolving', blocks }),
      admin,
      { offer, schedule: { at: inMinutes(15), queue: q.queue } },
    );
    // Another editor keeps working on the copy; the live version does not move.
    const copy = await getTranslation(db, id, 'en');
    await saveTranslation(
      ctx,
      id,
      'en',
      page({ title: 'Version 3', slug: 'evolving', blocks: copy.blocks }),
      editor,
      { offer, version: copy.updatedAt.toISOString() },
    );
    expect((await livePage(id)).title).toBe('Version 1');
    // Submitting the copy for review leaves the schedule alone.
    await changeStatus(db, id, 'en', 'submit', editor);
    expect((await findSchedule(db, 'page', id, 'en'))?.status).toBe('scheduled');

    expect(await run(q.last())).toBe('published');
    expect(await livePage(id)).toMatchObject({ title: 'Version 3', updatedBy: admin.id });
    // The snapshot names the account that scheduled it as the publisher.
    const [latest] = await db
      .select({ publishedBy: schema.revisions.publishedBy })
      .from(schema.revisions)
      .where(and(eq(schema.revisions.entityId, id), eq(schema.revisions.locale, 'en')))
      .orderBy(desc(schema.revisions.publishedAt));
    expect(latest?.publishedBy).toBe(admin.id);
    expect((await getTranslation(db, id, 'en')).workingCopy).toBeNull();
    // A job that runs twice publishes once.
    expect(await run(q.last())).toBe('stale');
  });

  it('records why a publication was refused at its time and keeps the live version', async () => {
    const q = recordingQueue();
    const id = await publishedPage('clash-a', 'A');
    const blocks = (await getTranslation(db, id, 'en')).blocks;
    await saveTranslation(ctx, id, 'en', page({ title: 'A', slug: 'clash-new', blocks }), admin, {
      offer,
      schedule: { at: inMinutes(20), queue: q.queue },
    });
    const job = q.last();
    // Meanwhile another page took the slug (simulated: the checks of the editors refuse it).
    const other = await publishedPage('clash-b', 'B');
    await db
      .update(schema.pagesTranslations)
      .set({ slug: 'clash-new' })
      .where(eq(schema.pagesTranslations.entityId, other));

    expect(await run(job)).toBe('failed');
    expect(await livePage(id)).toMatchObject({ slug: 'clash-a', status: 'published' });
    const schedule = (await getTranslation(db, id, 'en')).schedule;
    expect(schedule).toMatchObject({ status: 'failed', error: 'slug_taken' });
    expect(schedule?.failedAt).toBeInstanceOf(Date);
    expect(await audits('pages.schedule_fail', id)).toMatchObject([
      {
        actorName: null,
        details: { locale: 'en', error: 'slug_taken', scheduledBy: admin.id },
      },
    ]);
    // The failure is shown until rescheduled (or cancelled); running again changes nothing.
    expect(await run(job)).toBe('stale');
    const listed = await listPages(db, { locale: 'en', status: 'scheduled' });
    expect(listed.items.find((i) => i.id === id)?.schedule).toMatchObject({ status: 'failed' });

    // Rescheduling after the cause is gone clears the error and publishes at the new time.
    await db
      .update(schema.pagesTranslations)
      .set({ slug: 'clash-b' })
      .where(eq(schema.pagesTranslations.entityId, other));
    const copy = await getTranslation(db, id, 'en');
    await saveTranslation(
      ctx,
      id,
      'en',
      page({ title: 'A', slug: 'clash-new', blocks: copy.blocks }),
      admin,
      {
        offer,
        version: copy.updatedAt.toISOString(),
        schedule: { at: inMinutes(5), queue: q.queue },
      },
    );
    expect(await findSchedule(db, 'page', id, 'en')).toMatchObject({
      status: 'scheduled',
      error: null,
      errorDetails: null,
      failedAt: null,
    });
    expect(await run(q.last())).toBe('published');
    expect((await livePage(id)).slug).toBe('clash-new');
  });

  it('refuses to publish for an account that may no longer publish', async () => {
    const q = recordingQueue();
    const author = await createUser(db, {
      email: 'demoted@example.com',
      displayName: 'Demoted',
      password: 'a third long password',
      roleId: editorRole,
      locale: 'en',
    });
    const id = await createPage(ctx, { locale: 'en', title: 'Demo', slug: 'demo' }, admin);
    await saveTranslation(
      ctx,
      id,
      'en',
      page({ title: 'Demo', slug: 'demo' }),
      { id: author, ip: '' },
      {
        offer,
        schedule: { at: inMinutes(5), queue: q.queue },
      },
    );
    // The account loses the publish permission (moved to a role that only writes).
    await db.update(schema.users).set({ roleId: writerRole }).where(eq(schema.users.id, author));
    expect(await run(q.last())).toBe('failed');
    expect((await livePage(id)).status).toBe('draft');
    expect((await getTranslation(db, id, 'en')).schedule).toMatchObject({
      status: 'failed',
      error: 'not_allowed',
    });
  });

  it('drops the schedule when the language is published by hand, taken offline, discarded or deleted', async () => {
    const q = recordingQueue();
    const blocksOf = async (id: string) => (await getTranslation(db, id, 'en')).blocks;
    const scheduleChange = async (id: string, slug: string, title: string) => {
      await saveTranslation(
        ctx,
        id,
        'en',
        page({ title, slug, blocks: await blocksOf(id) }),
        admin,
        {
          offer,
          schedule: { at: inMinutes(45), queue: q.queue },
        },
      );
      return q.last();
    };
    const reasons = async (id: string) =>
      (await audits('pages.unschedule', id)).map((a) => (a.details as { reason: string }).reason);

    const byHand = await publishedPage('by-hand');
    const job1 = await scheduleChange(byHand, 'by-hand', 'Now');
    await changeStatus(db, byHand, 'en', 'publish', admin);
    expect(await findSchedule(db, 'page', byHand, 'en')).toBeUndefined();
    expect(await reasons(byHand)).toEqual(['published']);
    expect(await run(job1)).toBe('stale');

    const offline = await publishedPage('offline');
    const job2 = await scheduleChange(offline, 'offline', 'Later');
    await changeStatus(db, offline, 'en', 'unpublish', admin);
    expect(await findSchedule(db, 'page', offline, 'en')).toBeUndefined();
    expect(await reasons(offline)).toEqual(['unpublished']);
    // Not back online at the time.
    expect(await run(job2)).toBe('stale');
    expect((await livePage(offline)).status).toBe('unpublished');

    const discarded = await publishedPage('discarded');
    await scheduleChange(discarded, 'discarded', 'Changed');
    await discardWorkingCopy(db, discarded, 'en', admin);
    expect(await findSchedule(db, 'page', discarded, 'en')).toBeUndefined();
    expect(await reasons(discarded)).toEqual(['discarded']);

    const deleted = await publishedPage('deleted-language');
    await createTranslation(
      ctx,
      deleted,
      { locale: 'ar', title: 'محذوف', slug: 'deleted-language' },
      admin,
    );
    await saveTranslation(
      ctx,
      deleted,
      'ar',
      page({ title: 'محذوف', slug: 'deleted-language' }),
      admin,
      { offer, schedule: { at: inMinutes(45), queue: q.queue } },
    );
    expect(await findSchedule(db, 'page', deleted, 'ar')).toBeDefined();
    await deleteTranslation(db, deleted, 'ar', admin);
    expect(await findSchedule(db, 'page', deleted, 'ar')).toBeUndefined();
    expect(await run(q.last())).toBe('stale');
  });

  it('shows schedules in the lists and the language tabs', async () => {
    const q = recordingQueue();
    const id = await createPage(ctx, { locale: 'en', title: 'Listed', slug: 'listed' }, admin);
    const at = inMinutes(120);
    await saveTranslation(ctx, id, 'en', page({ title: 'Listed', slug: 'listed' }), admin, {
      offer,
      schedule: { at, queue: q.queue },
    });
    const listed = await listPages(db, { locale: 'en', status: 'scheduled' });
    const item = listed.items.find((i) => i.id === id);
    expect(item?.schedule).toEqual({ publishAt: at, status: 'scheduled', overdue: false });
    expect(item?.languages.find((l) => l.locale === 'en')?.schedule?.publishAt).toEqual(at);
    expect(
      (await listPages(db, { locale: 'en', status: 'draft' })).items.map((i) => i.id),
    ).toContain(id);
    expect((await getPage(db, id)).translations[0]?.schedule?.status).toBe('scheduled');
    // Overdue: still waiting two minutes after its time (no worker?).
    await db
      .update(schema.publishSchedules)
      .set({ publishAt: new Date(Date.now() - 5 * 60_000) })
      .where(eq(schema.publishSchedules.entityId, id));
    expect((await getTranslation(db, id, 'en')).schedule?.overdue).toBe(true);
  });

  it('retries unexpected errors and records the last one', async () => {
    const q = recordingQueue();
    const id = await createPage(ctx, { locale: 'en', title: 'Flaky', slug: 'flaky' }, admin);
    await saveTranslation(ctx, id, 'en', page({ title: 'Flaky', slug: 'flaky' }), admin, {
      offer,
      schedule: { at: inMinutes(5), queue: q.queue },
    });
    const broken: Record<string, ScheduledPublisher> = {
      ...PUBLISHERS,
      page: {
        ...PUBLISHERS.page!,
        publish: async () => {
          throw new Error('connection terminated');
        },
      },
    };
    const job = q.last();
    const attempt = (retryCount: number) =>
      runScheduledPublication(
        db,
        { id: job.id, data: { scheduleId: job.scheduleId }, retryCount },
        broken,
      );
    await expect(attempt(0)).rejects.toThrow('connection terminated');
    expect((await findSchedule(db, 'page', id, 'en'))?.status).toBe('scheduled');
    await expect(attempt(PUBLISH_RETRY_LIMIT)).rejects.toThrow('connection terminated');
    expect(await findSchedule(db, 'page', id, 'en')).toMatchObject({
      status: 'failed',
      error: 'error',
      errorDetails: { message: 'connection terminated' },
    });
  });

  describe('posts', () => {
    /** A post published in English and Arabic, in the category guides. */
    async function bilingualPost(slug: string): Promise<string> {
      const id = await createPost(ctx, { locale: 'en', title: 'Live', slug }, admin);
      await savePost(
        ctx,
        id,
        'en',
        post({
          title: 'Live',
          slug,
          shared: { cover: null, categoryIds: [guides], tagIds: [], authorIds: [] },
        }),
        admin,
        { status: 'publish' },
      );
      await createPostTranslation(ctx, id, { locale: 'ar', title: 'مباشر', slug }, admin);
      await changePostStatus(db, id, 'ar', 'publish', admin);
      return id;
    }

    it('publishes a post at its time and lists it as scheduled until then', async () => {
      const q = recordingQueue();
      const id = await createPost(ctx, { locale: 'en', title: 'Soon', slug: 'soon' }, admin);
      const at = inMinutes(30);
      const result = await savePost(ctx, id, 'en', post({ title: 'Soon', slug: 'soon' }), admin, {
        schedule: { at, queue: q.queue },
      });
      expect(result.scheduledAt).toEqual(at);
      expect((await getPostTranslation(db, id, 'en')).schedule).toMatchObject({
        status: 'scheduled',
      });
      const listed = await listPosts(db, { locale: 'en', status: 'scheduled' });
      expect(listed.items.map((i) => i.id)).toEqual([id]);
      expect((await getPost(db, id)).translations[0]?.schedule?.publishAt).toEqual(at);
      expect((await livePost(id)).status).toBe('draft');

      expect(await run(q.last())).toBe('published');
      const live = await livePost(id);
      expect(live.status).toBe('published');
      expect(live.publishedAt).toBeInstanceOf(Date);
      expect((await audits('posts.publish', id))[0]?.details).toMatchObject({
        scheduled: { at: at.toISOString() },
      });
    });

    it('asks to confirm the languages the shared changes reach when scheduling, and keeps the answer', async () => {
      const q = recordingQueue();
      const id = await bilingualPost('shared-reach');
      const editShared = (options: { confirmShared?: string[] }) =>
        savePost(
          ctx,
          id,
          'en',
          post({
            title: 'Live',
            slug: 'shared-reach',
            shared: { cover: null, categoryIds: [], tagIds: [], authorIds: [] },
          }),
          admin,
          { ...options, schedule: { at: inMinutes(30), queue: q.queue } },
        );
      // Without the confirmation nothing is saved or scheduled.
      try {
        await editShared({});
        throw new Error('expected shared_confirm');
      } catch (error) {
        expect(error).toBeInstanceOf(PostError);
        expect((error as PostError).code).toBe('shared_confirm');
        expect((error as PostError).details.locales).toEqual(['ar']);
      }
      expect(await findSchedule(db, 'post', id, 'en')).toBeUndefined();
      expect(q.sent).toHaveLength(0);

      await editShared({ confirmShared: ['ar'] });
      expect(await findSchedule(db, 'post', id, 'en')).toMatchObject({ confirmShared: ['ar'] });
      expect((await audits('posts.schedule', id))[0]?.details).toMatchObject({
        confirmShared: ['ar'],
      });
      expect(await run(q.last())).toBe('published');
      // The shared fields went live for both languages; Arabic's dateModified moved with them.
      const [links] = await db
        .select({ n: schema.postCategoryLinks.categoryId })
        .from(schema.postCategoryLinks)
        .where(eq(schema.postCategoryLinks.postId, id));
      expect(links).toBeUndefined();
      expect((await livePost(id, 'ar')).modifiedAt).toBeInstanceOf(Date);
    });

    it('fails at the time when the shared changes reach languages nobody confirmed', async () => {
      const q = recordingQueue();
      const id = await bilingualPost('late-shared');
      // Scheduled while the shared fields were unchanged: nothing to confirm.
      await savePost(ctx, id, 'en', post({ title: 'Changed', slug: 'late-shared' }), admin, {
        schedule: { at: inMinutes(30), queue: q.queue },
      });
      expect(await findSchedule(db, 'post', id, 'en')).toMatchObject({ confirmShared: [] });
      // Then someone changes the shared fields, which would reach the live Arabic version too.
      const summary = await getPost(db, id);
      await savePost(
        ctx,
        id,
        'en',
        post({
          title: 'Changed',
          slug: 'late-shared',
          shared: { cover: null, categoryIds: [], tagIds: [], authorIds: [] },
        }),
        editor,
        { sharedVersion: summary.updatedAt.toISOString() },
      );
      expect(await run(q.last())).toBe('failed');
      expect((await getPostTranslation(db, id, 'en')).schedule).toMatchObject({
        status: 'failed',
        error: 'shared_confirm',
        errorDetails: { locales: ['ar'] },
      });
      expect((await livePost(id)).title).toBe('Live');
      // Cancelling clears the failure.
      await unschedulePost(db, q.queue, id, 'en', admin);
      expect(await findSchedule(db, 'post', id, 'en')).toBeUndefined();
    });
  });

  describe('catalog items', () => {
    const catalog = (enabled: boolean) =>
      switchModule(db, registry, { id: 'catalog', enabled, confirm: 0 }, admin);
    beforeAll(() => catalog(true));

    it('publishes an item when its time has come, not before (docs/adr/0037)', async () => {
      const [type] = await db
        .insert(schema.catalogTypes)
        .values({ key: 'products', name: { en: 'Products' } })
        .returning({ id: schema.catalogTypes.id });
      const categoryId = await createCategory(
        db,
        { typeId: type!.id, locale: 'en', name: 'Pumps', slug: 'pumps' },
        admin,
      );
      const id = await createItem(
        ctx,
        { locale: 'en', name: 'Soon', slug: 'soon-item', categoryId },
        admin,
      );
      // The real queue, on its clock (which earlier tests moved ahead of the wall clock).
      const at = new Date(clock.now() + 45 * 60_000);
      at.setUTCSeconds(0, 0);
      await saveItem(
        ctx,
        id,
        'en',
        { name: 'Soon', slug: 'soon-item', description: doc('Words'), applications: [], seo: {} },
        admin,
        { schedule: { at, queue: jobs } },
      );
      const row = await findSchedule(db, 'catalog_item', id, 'en');
      expect(row).toMatchObject({ status: 'scheduled', publishAt: at });
      const job = async () => (await jobRows()).find((j) => j.id === row!.jobId);
      expect(await job()).toMatchObject({ state: 'created', startAfter: at });

      // A minute before the time a running worker gets nothing: the item stays a draft.
      await startWorker();
      await clock.setTime(at.getTime() - 60_000);
      await jobs.drain('publish');
      expect(outcomes).toEqual([]);
      expect((await getItemTranslation(db, id, 'en')).status).toBe('draft');
      expect((await job())?.state).toBe('created');

      // At the time the same worker takes the job and publishes through publishItem.
      await clock.setTime(at.getTime() + 1000);
      await jobs.drain('publish');
      expect(outcomes).toEqual(['published']);
      expect(await getItemTranslation(db, id, 'en')).toMatchObject({
        status: 'published',
        schedule: null,
      });
      expect((await job())?.state).toBe('completed');
      expect((await audits('catalog.item_publish', id))[0]?.details).toMatchObject({
        locale: 'en',
        scheduled: { id: row!.id, at: at.toISOString() },
      });
    });

    it('publishes nothing while the module is off, and leaves the decision to people (#24)', async () => {
      const [category] = await db.select().from(schema.categories).limit(1);
      const q = recordingQueue();
      const item = async (slug: string, minutes: number) => {
        const id = await createItem(
          ctx,
          { locale: 'en', name: slug, slug, categoryId: category!.id },
          admin,
        );
        await schedule(id, slug, minutes);
        return { id, job: q.last() };
      };
      const schedule = (id: string, slug: string, minutes: number) =>
        saveItem(
          ctx,
          id,
          'en',
          { name: slug, slug, description: doc('Words'), applications: [], seo: {} },
          admin,
          { schedule: { at: inMinutes(minutes), queue: q.queue } },
        );
      const due = await item('due-while-off', 30);
      const later = await item('due-later', 90);
      const other = await createPage(ctx, { locale: 'en', title: 'Core', slug: 'core' }, admin);
      await saveTranslation(ctx, other, 'en', page({ title: 'Core', slug: 'core' }), admin, {
        offer,
        schedule: { at: inMinutes(30), queue: q.queue },
      });
      const core = q.last();

      // Switched off after it was scheduled: the time comes and nothing goes live.
      await catalog(false);
      expect(await run(due.job)).toBe('failed');
      expect(await getItemTranslation(db, due.id, 'en')).toMatchObject({
        status: 'draft',
        schedule: { status: 'failed', error: 'module_off', errorDetails: { module: 'catalog' } },
      });
      expect(await audits('catalog.item_publish', due.id)).toEqual([]);
      expect((await audits('catalog.schedule_fail', due.id))[0]).toMatchObject({
        actorName: null,
        details: { locale: 'en', error: 'module_off', scheduledBy: admin.id },
      });
      // Other kinds of content and the queue's second try are as before.
      expect(await run(core)).toBe('published');
      expect(await run(due.job, 1)).toBe('stale');

      // On again: what came due meanwhile stays a draft until someone decides …
      await catalog(true);
      expect(await run(due.job)).toBe('stale');
      expect((await getItemTranslation(db, due.id, 'en')).status).toBe('draft');
      // … and what was not due yet is published at its time.
      expect(await run(later.job)).toBe('published');
      // It can be scheduled anew.
      await schedule(due.id, 'due-while-off', 30);
      expect((await getItemTranslation(db, due.id, 'en')).schedule).toMatchObject({
        status: 'scheduled',
        error: null,
      });
      expect(await run(q.last())).toBe('published');
      expect((await getItemTranslation(db, due.id, 'en')).status).toBe('published');
    });
  });
});
