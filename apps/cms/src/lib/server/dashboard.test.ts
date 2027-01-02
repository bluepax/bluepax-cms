// The admin home (chapter 5, "仪表盘"; docs/adr/0050): which cards and reminders each account
// sees, modules that are off, the order of both presets, empty instances, limits and order,
// several languages of one item, where each state lands, honeypot and spam inquiries, and that
// every number equals the list it links to. Integration test: needs a PostgreSQL server
// (TEST_DATABASE_URL).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModuleId } from '@bluepax/core';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase, recordQueries, recordStatements } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PublishQueue } from './content/schedules.ts';
import {
  cardOrder,
  dashboard,
  daysBefore,
  DASHBOARD_LIST_SIZE,
  RECENT_BATCH,
  zonedDay,
  type DashboardInput,
} from './dashboard.ts';
import { activeModules, initializeInstance } from './instance.ts';
import { switchModule } from './module-switches.ts';
import { migrationSetNames, registry } from './modules.ts';
import { createCategory } from './modules/catalog/categories.ts';
import { changeItemStatus, createItem, listItems } from './modules/catalog/items.ts';
import { CATALOG_EDIT } from './modules/catalog/manifest.ts';
import { inquiryFilter, listInquiries } from './modules/inquiries/inquiries.ts';
import { INQUIRIES_MANAGE, INQUIRIES_VIEW } from './modules/inquiries/manifest.ts';
import { insightsCards } from './modules/insights/cards.ts';
import { INSIGHTS_MANAGE, INSIGHTS_VIEW } from './modules/insights/settings.ts';
import type { MediaContext } from './modules/media/library.ts';
import type { BlockOffer } from './modules/pages/blocks.ts';
import { PAGES_EDIT } from './modules/pages/manifest.ts';
import {
  changeStatus,
  createPage,
  createTranslation,
  listPages,
  pagesSetup,
  saveTranslation,
} from './modules/pages/pages.ts';
import { POSTS_AUTHORS, POSTS_TAXONOMY } from './modules/posts/manifest.ts';
import {
  changePostStatus,
  createPost,
  createPostTranslation,
  listPosts,
  savePost,
} from './modules/posts/posts.ts';
import { defaultEditor, testUser } from './testing.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../../../../packages/db/migrations', import.meta.url));
const ZONE = 'Asia/Shanghai';
const DAY = 86_400_000;
/** The cards of the insights module, in the corporate order (docs/adr/0061). */
const INSIGHTS = ['search-summary', 'conversion-summary', 'popular-posts'];
const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe('card order', () => {
  it('follows the site type and keeps every card', () => {
    expect(cardOrder('corporate')).toEqual([
      'pending-drafts',
      'new-inquiries',
      'scheduled',
      'recent-published',
      'search-summary',
      'conversion-summary',
      'popular-posts',
    ]);
    expect(cardOrder('blog')).toEqual([
      'pending-drafts',
      'recent-published',
      'scheduled',
      'new-inquiries',
      'popular-posts',
      'search-summary',
      'conversion-summary',
    ]);
  });

  it('counts days in the time zone it is given', () => {
    // 2026-12-20 17:30 UTC is already the 21st in Shanghai, still the 20th in New York.
    const now = new Date('2026-12-20T17:30:00Z');
    expect(zonedDay(now, 'Asia/Shanghai')).toBe('2026-12-21');
    expect(zonedDay(now, 'America/New_York')).toBe('2026-12-20');
    expect(daysBefore('2026-03-02', 6)).toBe('2026-02-24');
    expect(daysBefore('2027-01-03', 6)).toBe('2026-12-28');
  });
});

describe.skipIf(!baseUrl)('dashboard', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let offer: BlockOffer;
  let actor: { id: string; ip: string };
  const ids: Record<string, string> = {};
  const queue: PublishQueue = {
    send: async (_name, _data, options) => options.id,
    cancel: async () => {},
  };
  const admin = testUser('admin', []);
  const okStatus = async () => ({ status: 'ok' as const });
  const LANGUAGES = [{ code: 'en' }, { code: 'zh-CN' }, { code: 'ar', dir: 'rtl' as const }];

  async function board(input: Partial<DashboardInput> = {}) {
    return dashboard({
      db,
      user: admin,
      active: await activeModules(db, registry),
      siteType: 'corporate',
      timeZone: ZONE,
      languages: LANGUAGES,
      primary: 'en',
      systemStatus: okStatus,
      insights: ({ manage, now }) => insightsCards(db, { country: '', manage, now }),
      ...input,
    });
  }

  const pageContent = (title: string, slug: string) => ({ title, slug, seo: {}, blocks: [] });
  const postInput = (title: string, slug: string) => ({
    title,
    slug,
    excerpt: '',
    body: doc(title),
    keyTakeaways: [],
    seo: {},
    shared: { cover: null, categoryIds: [], tagIds: [], authorIds: [] },
  });

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'dashboard'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    const config = configFromPreset({
      type: 'corporate',
      name: 'Example Corp',
      contentLanguages: ['en', 'zh-CN', 'ar'],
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
    for (const id of ['catalog', 'inquiries'] as const) {
      if (!(await activeModules(db, registry)).has(id)) {
        await switchModule(db, registry, { id, enabled: true }, actor);
      }
    }
    root = await mkdtemp(join(tmpdir(), 'bluepax-dashboard-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('shows empty cards on an empty instance, and no scheduled card', async () => {
    const empty = await board();
    expect(empty.cards).toEqual([
      'pending-drafts',
      'new-inquiries',
      'recent-published',
      ...INSIGHTS,
    ]);
    expect(empty.pending).toEqual({ total: 0, counts: [], latest: [] });
    expect(empty.scheduled).toBeNull();
    expect(empty.recent!.latest).toEqual([]);
    expect(empty.inquiries).toMatchObject({ total: 0, latest: [], days: 7 });
  });

  describe('with content', () => {
    beforeAll(async () => {
      // Pages: a plain draft; one in review in two languages; a live one whose working copy is in
      // review; one taken offline; one scheduled; one whose schedule failed.
      ids.draft = await createPage(
        ctx,
        { locale: 'en', title: 'Just a draft', slug: 'draft' },
        actor,
      );
      ids.review = await createPage(
        ctx,
        { locale: 'en', title: 'Review me', slug: 'review' },
        actor,
      );
      await changeStatus(db, ids.review, 'en', 'submit', actor);
      await createTranslation(
        ctx,
        ids.review,
        { locale: 'zh-CN', title: '请审核这一页'.repeat(30), slug: 'review' },
        actor,
      );
      await changeStatus(db, ids.review, 'zh-CN', 'submit', actor);
      ids.live = await createPage(ctx, { locale: 'en', title: 'About', slug: 'about' }, actor);
      await saveTranslation(ctx, ids.live, 'en', pageContent('About', 'about'), actor, {
        offer,
        status: 'publish',
      });
      await saveTranslation(ctx, ids.live, 'en', pageContent('About 2027', 'about'), actor, {
        offer,
      });
      await changeStatus(db, ids.live, 'en', 'submit', actor);
      ids.offline = await createPage(ctx, { locale: 'en', title: 'Old', slug: 'old' }, actor);
      await changeStatus(db, ids.offline, 'en', 'publish', actor);
      await changeStatus(db, ids.offline, 'en', 'unpublish', actor);
      ids.scheduled = await createPage(
        ctx,
        { locale: 'en', title: 'Launch', slug: 'launch' },
        actor,
      );
      await saveTranslation(ctx, ids.scheduled, 'en', pageContent('Launch', 'launch'), actor, {
        offer,
        schedule: { at: new Date(Date.now() + 3 * DAY), queue },
      });
      ids.failed = await createPage(ctx, { locale: 'en', title: 'Broken', slug: 'broken' }, actor);
      await saveTranslation(ctx, ids.failed, 'en', pageContent('Broken', 'broken'), actor, {
        offer,
        schedule: { at: new Date(Date.now() + 5 * DAY), queue },
      });
      await db
        .update(schema.publishSchedules)
        .set({ status: 'failed', error: 'not_allowed', failedAt: new Date() })
        .where(eq(schema.publishSchedules.entityId, ids.failed));

      // A post published in English and Arabic, then its shared fields put in review.
      ids.post = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello' }, actor);
      await savePost(ctx, ids.post, 'en', postInput('Hello', 'hello'), actor, {
        status: 'publish',
      });
      await createPostTranslation(
        ctx,
        ids.post,
        { locale: 'ar', title: 'مرحبا بالعالم', slug: 'marhaba' },
        actor,
      );
      await changePostStatus(db, ids.post, 'ar', 'publish', actor);
      await db.insert(schema.drafts).values({
        entityType: 'post',
        entityId: ids.post,
        locale: '',
        content: {},
        status: 'in_review',
      });

      // A catalog item, published.
      const [type] = await db
        .insert(schema.catalogTypes)
        .values({ key: 'products', name: { en: 'Products' }, sortOrder: 10 })
        .returning({ id: schema.catalogTypes.id });
      const category = await createCategory(
        db,
        { typeId: type!.id, locale: 'en', name: 'Pumps', slug: 'pumps' },
        actor,
      );
      ids.item = await createItem(
        ctx,
        { locale: 'en', name: 'Pump A100', slug: 'pump-a100', categoryId: category },
        actor,
      );
      await changeItemStatus(db, ids.item, 'en', 'publish', actor);

      // Inquiries of the last seven days in the viewer's zone, a handled one, honeypot spam, and two
      // just outside the days counted.
      const now = Date.now();
      const today = zonedDay(new Date(now), ZONE);
      const firstDay = daysBefore(today, 6);
      const startOf = (day: string) => new Date(`${day}T00:00:00+08:00`);
      const inquiry = (name: string, createdAt: Date, patch = {}) => ({
        locale: 'en',
        name,
        company: name === 'Ada' ? 'Example Pumps GmbH '.repeat(10) : '',
        message: 'Hello',
        email: 'visitor@example.com',
        clientIp: '203.0.113.50',
        userAgent: 'Mozilla/5.0 (Test)',
        turnstile: 'off' as const,
        createdAt,
        ...patch,
      });
      await db
        .insert(schema.inquiries)
        .values([
          inquiry('Ada', new Date(now - 60_000)),
          inquiry('Bea', new Date(now - 2 * DAY), { status: 'done' }),
          inquiry('Cy', startOf(firstDay)),
          inquiry('Bot', new Date(now - 30_000), { status: 'spam', honeypotAt: new Date(now) }),
          inquiry('Junk', new Date(now - 90_000), { status: 'spam' }),
          inquiry('Too old', new Date(startOf(firstDay).getTime() - 1000)),
        ]);
    }, 60_000);

    it('lists each language version in review once, with counts per kind and language', async () => {
      const { pending } = await board();
      expect(pending!.counts.map(({ kind, locale, count }) => ({ kind, locale, count }))).toEqual([
        // `review` (en) and `live` (its working copy) — the plain draft is not in review.
        { kind: 'page', locale: 'en', count: 2 },
        { kind: 'page', locale: 'zh-CN', count: 1 },
        // The post's shared copy puts both published languages in review.
        { kind: 'post', locale: 'en', count: 1 },
        { kind: 'post', locale: 'ar', count: 1 },
      ]);
      expect(pending!.total).toBe(5);
      expect(pending!.latest).toHaveLength(5);
      const keys = pending!.latest.map((e) => `${e.kind}/${e.id}/${e.locale}`);
      expect(new Set(keys).size).toBe(5);
      expect(keys).not.toContain(`page/${ids.draft}/en`);
      // Newest change first; titles stay in their own language and direction.
      const times = pending!.latest.map((e) => e.at.getTime());
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      const arabic = pending!.latest.find((e) => e.locale === 'ar')!;
      expect(arabic).toMatchObject({ title: 'مرحبا بالعالم', dir: 'rtl', kind: 'post' });
      expect(arabic.href).toBe(`/posts/${ids.post}?locale=ar`);
      const long = pending!.latest.find((e) => e.locale === 'zh-CN')!;
      expect(long.title).toHaveLength(180);
    });

    it('gives numbers equal to the lists they link to', async () => {
      const { pending, scheduled } = await board();
      const lists = {
        page: listPages,
        post: listPosts,
        catalog_item: listItems,
      } as const;
      for (const row of [...pending!.counts, ...scheduled!.counts]) {
        const url = new URL(row.href, 'https://cms.example.com');
        expect(url.pathname).toBe(
          { page: '/pages', post: '/posts', catalog_item: '/catalog' }[row.kind],
        );
        const locale = url.searchParams.get('locale')!;
        const status = url.searchParams.get('status') as 'in_review' | 'scheduled';
        const listed = await lists[row.kind](db, { locale, status });
        expect(listed.total, row.href).toBe(row.count);
      }
      // Every language and kind with nothing in review or scheduled is left out, and the lists
      // agree that there is nothing.
      expect((await listItems(db, { locale: 'en', status: 'in_review' })).total).toBe(0);
      expect((await listPages(db, { locale: 'ar', status: 'in_review' })).total).toBe(0);
    });

    it('puts failed schedules first and counts them as trouble', async () => {
      const { scheduled, cards } = await board();
      expect(cards).toContain('scheduled');
      expect(scheduled).toMatchObject({ total: 2, trouble: 1 });
      expect(scheduled!.next.map((e) => [e.id, e.status, e.overdue])).toEqual([
        [ids.failed, 'failed', false],
        [ids.scheduled, 'scheduled', false],
      ]);
      // A schedule still waiting long after its time (no worker?) is trouble too.
      await db
        .update(schema.publishSchedules)
        .set({ publishAt: new Date(Date.now() - 10 * 60_000) })
        .where(eq(schema.publishSchedules.entityId, ids.scheduled));
      try {
        const late = (await board()).scheduled!;
        expect(late.trouble).toBe(2);
        expect(late.next.find((e) => e.id === ids.scheduled)).toMatchObject({ overdue: true });
      } finally {
        await db
          .update(schema.publishSchedules)
          .set({ publishAt: new Date(Date.now() + 3 * DAY) })
          .where(eq(schema.publishSchedules.entityId, ids.scheduled));
      }
    });

    it('lists the latest publications still live, once per language version', async () => {
      const { recent } = await board();
      const keys = recent!.latest.map((e) => `${e.kind}/${e.id}/${e.locale}`);
      // The item last, then the post's two languages, then the live page; the offline page and
      // drafts are left out.
      expect(keys).toEqual([
        `catalog_item/${ids.item}/en`,
        `post/${ids.post}/ar`,
        `post/${ids.post}/en`,
        `page/${ids.live}/en`,
      ]);
      expect(keys).not.toContain(`page/${ids.offline}/en`);
      // The live title, not the working copy's.
      expect(recent!.latest.at(-1)!.title).toBe('About');
      expect(recent!.links).toEqual([
        { kind: 'page', href: '/pages?locale=en&status=published' },
        { kind: 'post', href: '/posts?locale=en&status=published' },
        { kind: 'catalog_item', href: '/catalog?locale=en&status=published' },
      ]);
    });

    it('reads past many publications of one page to find distinct ones', async () => {
      // More revisions of one language than a batch holds, all newer than the rest.
      const snapshot = { content: {}, shared: {} };
      await db.insert(schema.revisions).values(
        Array.from({ length: RECENT_BATCH + 10 }, (_, n) => ({
          entityType: 'page',
          entityId: ids.live!,
          locale: 'en',
          snapshot,
          publishedAt: new Date(Date.now() + DAY + n * 1000),
        })),
      );
      try {
        const { recent } = await board();
        expect(recent!.latest.map((e) => e.id)).toEqual([ids.live, ids.item, ids.post, ids.post]);
      } finally {
        await db.execute(
          sql`delete from revisions where entity_id = ${ids.live} and published_at > now() + interval '1 hour'`,
        );
      }
    });

    it('counts the inquiries of the last seven days without spam, like the list it links to', async () => {
      const { inquiries } = await board();
      expect(inquiries!.total).toBe(3);
      expect(inquiries!.latest.map((i) => i.name)).toEqual(['Ada', 'Bea', 'Cy']);
      expect(inquiries!.latest[0]!.company).toHaveLength(190);
      // The visitor's address and browser are not on the card.
      expect(Object.keys(inquiries!.latest[0]!).sort()).toEqual([
        'company',
        'createdAt',
        'id',
        'name',
      ]);
      const url = new URL(inquiries!.href, 'https://cms.example.com');
      expect(url.pathname).toBe('/inquiries');
      const listed = await listInquiries(db, inquiryFilter(url.searchParams), ZONE);
      expect(listed.total).toBe(inquiries!.total);
      expect(listed.items.map((i) => i.name)).toEqual(['Ada', 'Bea', 'Cy']);
    });

    it('lists at most five entries, newest first', async () => {
      const made: string[] = [];
      for (let n = 0; n < DASHBOARD_LIST_SIZE + 2; n += 1) {
        const id = await createPage(
          ctx,
          { locale: 'en', title: `Batch ${n}`, slug: `batch-${n}` },
          actor,
        );
        await changeStatus(db, id, 'en', 'submit', actor);
        made.push(id);
      }
      try {
        const { pending } = await board();
        expect(pending!.total).toBe(5 + made.length);
        expect(pending!.latest.map((e) => e.title)).toEqual([
          'Batch 6',
          'Batch 5',
          'Batch 4',
          'Batch 3',
          'Batch 2',
        ]);
        expect(pending!.counts[0]).toMatchObject({ kind: 'page', locale: 'en', count: 9 });
      } finally {
        for (const id of made) {
          await db
            .delete(schema.pagesTranslations)
            .where(eq(schema.pagesTranslations.entityId, id));
          await db.delete(schema.pages).where(eq(schema.pages.id, id));
        }
      }
    });

    describe('accounts', () => {
      it('gives admins every card and the reminders, in the corporate order', async () => {
        const full = await board({ systemStatus: async () => ({ status: 'warn' }) });
        expect(full.cards).toEqual([
          'pending-drafts',
          'new-inquiries',
          'scheduled',
          'recent-published',
          ...INSIGHTS,
        ]);
        expect(full.kinds).toEqual(['page', 'post', 'catalog_item']);
        // No SMTP and an empty default rule in a new instance (docs/adr/0047).
        expect(full.reminders).toEqual([
          { kind: 'system', status: 'warn' },
          { kind: 'mail_off' },
          { kind: 'nobody_told' },
        ]);
        expect((await board()).reminders.map((r) => r.kind)).toEqual(['mail_off', 'nobody_told']);
      });

      it('orders the same cards for a blog', async () => {
        expect((await board({ siteType: 'blog' })).cards).toEqual([
          'pending-drafts',
          'recent-published',
          'scheduled',
          'new-inquiries',
          'popular-posts',
          'search-summary',
          'conversion-summary',
        ]);
      });

      it('gives editors the content and inquiries, but no reminder and no system status', async () => {
        let asked = false;
        const editor = await board({
          user: defaultEditor(),
          systemStatus: async () => {
            asked = true;
            return { status: 'fail' };
          },
        });
        expect(editor.cards).toEqual([
          'pending-drafts',
          'new-inquiries',
          'scheduled',
          'recent-published',
          ...INSIGHTS,
        ]);
        // Editors see the dashboards' cards, without the way to their settings.
        expect(editor.insights!.settings).toBeNull();
        expect(editor.postsEditable).toBe(true);
        expect(editor.reminders).toEqual([]);
        expect(asked).toBe(false);
      });

      it('shows only the kinds an account may list', async () => {
        const pages = await board({ user: testUser('pages-only', [PAGES_EDIT]) });
        expect(pages.cards).toEqual(['pending-drafts', 'scheduled', 'recent-published']);
        expect(pages.kinds).toEqual(['page']);
        expect(pages.pending!.counts.every((c) => c.kind === 'page')).toBe(true);
        expect(pages.pending!.total).toBe(3);
        expect(pages.recent!.latest.map((e) => e.kind)).toEqual(['page']);
        expect(pages.inquiries).toBeNull();

        const catalog = await board({ user: testUser('catalog-only', [CATALOG_EDIT]) });
        expect(catalog.cards).toEqual(['pending-drafts', 'recent-published']);
        expect(catalog.pending!.total).toBe(0);
        expect(catalog.recent!.latest.map((e) => e.id)).toEqual([ids.item]);
      });

      it('shows nothing of posts to accounts with only categories or authors', async () => {
        const taxonomy = await board({
          user: testUser('taxonomy', [POSTS_TAXONOMY, POSTS_AUTHORS]),
        });
        expect(taxonomy).toMatchObject({
          cards: [],
          kinds: [],
          pending: null,
          scheduled: null,
          recent: null,
          inquiries: null,
          reminders: [],
        });
      });

      it('gives the insights cards to those who may see the dashboards, and only them', async () => {
        const viewer = await board({ user: testUser('insights-viewer', [INSIGHTS_VIEW]) });
        expect(viewer.cards).toEqual(INSIGHTS);
        expect(viewer.kinds).toEqual([]);
        expect(viewer.postsEditable).toBe(false);
        // Nothing is set up in this instance: each card says so instead of showing numbers.
        expect(viewer.insights).toMatchObject({
          days: 28,
          settings: null,
          search: { hasData: false, standing: { configured: false } },
          conversions: { hasData: false, standing: { configured: false } },
          popular: { hasData: false, posts: [] },
        });
        const manager = await board({
          user: testUser('insights-manager', [INSIGHTS_VIEW, INSIGHTS_MANAGE]),
        });
        expect(manager.insights!.settings).toBe('/insights/settings');
        // The settings permission alone does not open the dashboards (docs/adr/0055).
        let asked = false;
        const blind = await board({
          user: testUser('insights-settings-only', [INSIGHTS_MANAGE, PAGES_EDIT]),
          insights: async (options) => {
            asked = true;
            return insightsCards(db, { country: '', ...options });
          },
        });
        expect(asked).toBe(false);
        expect(blind.insights).toBeNull();
        expect(blind.cards).toEqual(['pending-drafts', 'scheduled', 'recent-published']);
      });

      it('gives inquiry readers only the inquiries card, and inquiry managers their reminders', async () => {
        const viewer = await board({ user: testUser('viewer', [INQUIRIES_VIEW]) });
        expect(viewer.cards).toEqual(['new-inquiries']);
        expect(viewer.reminders).toEqual([]);
        const manager = await board({
          user: testUser('manager', [INQUIRIES_VIEW, INQUIRIES_MANAGE]),
        });
        expect(manager.reminders).toEqual([{ kind: 'nobody_told' }]);
        const site = await board({ user: testUser('site', ['site.manage']) });
        expect(site.cards).toEqual([]);
        expect(site.reminders).toEqual([{ kind: 'mail_off' }]);
      });

      it('tells inquiry managers about pushes that failed in the last day', async () => {
        const [hook] = await db
          .insert(schema.inquiryWebhooks)
          .values({ name: 'CRM', template: 'generic', url: 'sealed', urlHint: 'https://crm…' })
          .returning({ id: schema.inquiryWebhooks.id });
        const two = await db
          .select({ id: schema.inquiries.id })
          .from(schema.inquiries)
          .where(inArray(schema.inquiries.name, ['Ada', 'Bea']));
        await db.insert(schema.inquiryWebhookDeliveries).values(
          two.map((inquiry) => ({
            webhookId: hook!.id,
            webhookName: 'CRM',
            template: 'generic' as const,
            inquiryId: inquiry.id,
            status: 'failed' as const,
          })),
        );
        try {
          const manager = await board({ user: testUser('manager', [INQUIRIES_MANAGE]) });
          expect(manager.reminders).toEqual([
            { kind: 'nobody_told' },
            { kind: 'push_failed', count: 2 },
          ]);
          expect((await board({ user: defaultEditor() })).reminders).toEqual([]);
        } finally {
          await db
            .delete(schema.inquiryWebhookDeliveries)
            .where(eq(schema.inquiryWebhookDeliveries.webhookId, hook!.id));
          await db.delete(schema.inquiryWebhooks).where(eq(schema.inquiryWebhooks.id, hook!.id));
        }
      });
    });

    describe('modules', () => {
      it('neither shows nor reads a module that is off', async () => {
        const active = new Set(await activeModules(db, registry));
        active.delete('inquiries' as ModuleId);
        active.delete('catalog' as ModuleId);
        let result: Awaited<ReturnType<typeof board>> | undefined;
        const queries = await recordQueries(async () => {
          result = await board({ active, systemStatus: async () => ({ status: 'warn' }) });
        });
        expect(result!.cards).toEqual([
          'pending-drafts',
          'scheduled',
          'recent-published',
          ...INSIGHTS,
        ]);
        expect(result!.kinds).toEqual(['page', 'post']);
        expect(result!.inquiries).toBeNull();
        // The system status is still there; the inquiry reminders are not.
        expect(result!.reminders).toEqual([{ kind: 'system', status: 'warn' }]);
        expect(queries.length).toBeGreaterThan(0);
        for (const query of queries) {
          expect(query).not.toMatch(/inquir|catalog_item|smtp/);
        }
      });

      it('neither shows nor reads the insights cards while the module is off', async () => {
        const active = new Set(await activeModules(db, registry));
        active.delete('insights' as ModuleId);
        let asked = false;
        let result: Awaited<ReturnType<typeof board>> | undefined;
        const queries = await recordQueries(async () => {
          result = await board({
            active,
            insights: async (options) => {
              asked = true;
              return insightsCards(db, { country: '', ...options });
            },
          });
        });
        expect(asked).toBe(false);
        expect(result!.insights).toBeNull();
        expect(result!.cards).toEqual([
          'pending-drafts',
          'new-inquiries',
          'scheduled',
          'recent-published',
        ]);
        for (const query of queries) {
          expect(query).not.toMatch(/gsc_|ga4_|data_source_syncs|insights\./);
        }
      });

      it('follows the real switch of the insights module', async () => {
        await switchModule(db, registry, { id: 'insights', enabled: false }, actor);
        try {
          const off = await board({ user: defaultEditor() });
          expect(off.cards).not.toContain('search-summary');
          expect(off.insights).toBeNull();
        } finally {
          await switchModule(db, registry, { id: 'insights', enabled: true }, actor);
        }
        expect((await board({ user: defaultEditor() })).cards).toEqual(
          expect.arrayContaining(INSIGHTS),
        );
      });

      it('follows the real switch of the inquiries module', async () => {
        await switchModule(db, registry, { id: 'inquiries', enabled: false }, actor);
        try {
          const off = await board({ user: defaultEditor() });
          expect(off.cards).not.toContain('new-inquiries');
          expect(off.inquiries).toBeNull();
        } finally {
          await switchModule(db, registry, { id: 'inquiries', enabled: true }, actor);
        }
        expect((await board({ user: defaultEditor() })).cards).toContain('new-inquiries');
      });
    });

    it('changes nothing', async () => {
      const queries = await recordQueries(() =>
        board({ systemStatus: async () => ({ status: 'ok' }) }),
      );
      for (const query of queries) {
        expect(query.trimStart()).toMatch(/^(select|\(select)/i);
      }
      // A bounded number of statements, whatever the data: per kind two for review, two for
      // schedules, one or more steps of recent publications, two for inquiries, three reminders;
      // and at most twelve for the three insights cards (see ga4.test.ts).
      expect(queries.length).toBeLessThanOrEqual(32);
    });

    it('reads recent publications and copies in review through their indexes', async () => {
      const statements = await recordStatements(() => board());
      const revisions = statements.find((s) => s.text.includes('from revisions r'))!;
      const review = statements.find((s) => s.text.includes('from drafts d'))!;
      // Forbid what an unusable index would fall back to: the order and the filter have to
      // match the indexes of core migration 0011, whatever the planner prefers on few rows.
      const plan = async (statement: { text: string; values: unknown[] }) => {
        const client = await pool.connect();
        try {
          await client.query('begin');
          await client.query('set local enable_seqscan = off');
          await client.query('set local enable_sort = off');
          const { rows } = await client.query(`explain ${statement.text}`, statement.values);
          await client.query('rollback');
          return rows.map((row) => String(row['QUERY PLAN'])).join('\n');
        } finally {
          client.release();
        }
      };
      const recentPlan = await plan(revisions);
      expect(recentPlan).toContain('revisions_published_idx');
      expect(recentPlan).not.toMatch(/\bSort\b/);
      expect(await plan(review)).toContain('drafts_in_review_idx');
    });

    it('agrees with the list after a language is published from review', async () => {
      await changeStatus(db, ids.review!, 'en', 'publish', actor);
      try {
        const { pending, recent } = await board();
        expect(pending!.counts.find((c) => c.kind === 'page' && c.locale === 'en')!.count).toBe(1);
        expect(recent!.latest[0]).toMatchObject({ id: ids.review, locale: 'en' });
        const listed = await listPages(db, { locale: 'en', status: 'in_review' });
        expect(listed.total).toBe(1);
      } finally {
        await db
          .update(schema.pagesTranslations)
          .set({ status: 'in_review' })
          .where(
            and(
              eq(schema.pagesTranslations.entityId, ids.review!),
              eq(schema.pagesTranslations.locale, 'en'),
            ),
          );
      }
    });
  });
});
