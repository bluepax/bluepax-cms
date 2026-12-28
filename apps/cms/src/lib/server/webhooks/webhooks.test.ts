// Webhooks (docs/spec/README.md chapter 18; docs/adr/0022): events are written in the change's
// transaction with the paths from the route templates, handed to the queue by delivery ID, sent
// signed to a real HTTP receiver that checks them with @bluepax/cms-client's verifyWebhook, and
// retried, failed, resent and cleaned up as decided. Needs PostgreSQL (TEST_DATABASE_URL).
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { memoryDeliveryStore, verifyWebhook, type WebhookPayload } from '@bluepax/cms-client';
import { webhookPayloadSchema } from '@bluepax/cms-client/contract';
import {
  createDatabase,
  createPool,
  migrationSets,
  runMigrations,
  schema,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { WEBHOOK_RETRY_LIMIT } from '@bluepax/jobs';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAudit } from '../audit.ts';
import { contentAddresses, currentRouting, listRef, type ContentRef } from '../content/routes.ts';
import { activeModules, initializeInstance } from '../instance.ts';
import { migrationSetNames, registry } from '../modules.ts';
import { saveFrontendBaseUrl } from '../modules/api/frontend.ts';
import {
  getDelivery,
  listDeliveries,
  resendDelivery,
  rotateWebhookSecret,
  saveWebhookSettings,
  sendTestEvent,
  WebhookError,
  webhookState,
} from '../modules/api/webhooks.ts';
import {
  replaceMedia,
  reprocessMedia,
  uploadMedia,
  type MediaContext,
} from '../modules/media/library.ts';
import { processMedia } from '../modules/media/processing.ts';
import type { BlockOffer } from '../modules/pages/blocks.ts';
import {
  changeStatus,
  createPage,
  createTranslation,
  deletePage,
  pagesSetup,
  publishPage,
  saveTranslation,
  setHomePage,
  type ContentInput,
} from '../modules/pages/pages.ts';
import { PageError } from '../modules/pages/errors.ts';
import { createPost, savePost, type PostInput } from '../modules/posts/posts.ts';
import { createTerm, deleteTerm, saveTerm } from '../modules/posts/terms.ts';
import { createNavItem } from '../modules/site/navigation.ts';
import { saveContact, saveGeneral } from '../modules/site/settings.ts';
import { cleanupWebhookDeliveries } from './cleanup.ts';
import { runWebhookDelivery } from './deliver.ts';
import { emitSiteUpdated, MAX_PATHS, webhookPayload } from './outbox.ts';
import { relayDeliveries } from './relay.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../packages/db/migrations', import.meta.url),
);
const limits = { image: 20, document: 50, video: 200 };

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

describe.skipIf(!baseUrl)('webhooks', { timeout: 60_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let ctx: MediaContext;
  let offer: BlockOffer;
  let admin: { id: string; ip: string };
  const key = randomBytes(32);
  let secret: string;
  let server: Server;
  let receiverUrl: string;
  const received: Received[] = [];
  /** How the receiver answers the next requests. */
  let answer: (req: Received) => {
    status: number;
    body?: string;
    delayMs?: number;
    location?: string;
  } = () => ({ status: 204 });

  const page = (patch: Partial<ContentInput> = {}): ContentInput => ({
    title: 'About',
    slug: 'about',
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

  async function deliveries(): Promise<WebhookPayload[]> {
    const rows = await db
      .select({ payload: schema.webhookDeliveries.payload })
      .from(schema.webhookDeliveries)
      .orderBy(asc(schema.webhookDeliveries.createdAt), asc(schema.webhookDeliveries.event));
    return rows.map((r) => webhookPayloadSchema.parse(r.payload));
  }
  const events = async () => (await deliveries()).map((d) => d.event);

  async function addresses(ref: ContentRef): Promise<Record<string, string>> {
    return contentAddresses(db, await currentRouting(db), ref);
  }

  async function publishedPage(slug: string, locale = 'en'): Promise<string> {
    const id = await createPage(ctx, { locale, title: slug, slug }, admin);
    await saveTranslation(ctx, id, locale, page({ title: slug, slug }), admin, {
      offer,
      status: 'publish',
    });
    return id;
  }

  async function configure(allowPrivate = true) {
    await saveWebhookSettings(db, { url: receiverUrl, allowPrivate }, admin);
    secret = await rotateWebhookSecret(db, key, admin);
  }

  /** Runs one attempt of a delivery as the worker would. */
  const attempt = (deliveryId: string, retryCount = 0, timeoutMs = 2_000) =>
    runWebhookDelivery(
      { db, key, userAgent: 'BluePax-CMS-Webhook/test', timeoutMs },
      { data: { deliveryId }, retryCount },
    );

  beforeAll(async () => {
    const url = await freshTestDatabase(baseUrl!, 'webhooks');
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-webhooks-'));
    ctx = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
    offer = (await pagesSetup(db, registry, await activeModules(db, registry))).offer;

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const request = { headers: req.headers, body: Buffer.concat(chunks).toString() };
        received.push(request);
        const reply = answer(request);
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(reply.status, reply.location ? { Location: reply.location } : {});
          res.end(reply.body ?? '');
        }, reply.delayMs ?? 0);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bluepax-webhook`;
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.delete(schema.webhookDeliveries);
    received.length = 0;
    answer = () => ({ status: 204 });
  });

  it('writes nothing while the URL or the secret is missing', async () => {
    await publishedPage('quiet');
    expect(await events()).toEqual([]);
    await saveWebhookSettings(db, { url: receiverUrl, allowPrivate: true }, admin);
    expect((await webhookState(db)).configured).toBe(false);
    await publishedPage('still-quiet');
    expect(await events()).toEqual([]);
    await expect(sendTestEvent(db, admin)).rejects.toThrow(WebhookError);
  });

  it('keeps the secret encrypted, shows it once, and audits settings without it', async () => {
    await configure();
    expect(secret).toMatch(/^bpxw_[A-Za-z0-9_-]{43}$/);
    const [row] = await db.select().from(schema.frontends);
    expect(row!.webhookSecret).not.toContain(secret);
    expect(row!.webhookSecret).not.toContain(secret.slice(5));
    const state = await webhookState(db);
    expect(state).toMatchObject({ url: receiverUrl, allowPrivate: true, configured: true });
    expect(JSON.stringify(state)).not.toContain(secret);
    const entries = (await listAudit(db, { limit: 50 })).filter((a) =>
      a.action.startsWith('api.webhook'),
    );
    expect(entries.map((a) => a.action)).toEqual(
      expect.arrayContaining(['api.webhook_update', 'api.webhook_secret_rotate']),
    );
    expect(JSON.stringify(entries)).not.toContain(secret);
  });

  it('refuses URLs that are not http(s) or carry credentials', async () => {
    for (const url of ['ftp://example.com/hook', 'https://user:pw@example.com/hook', 'not a url']) {
      await expect(saveWebhookSettings(db, { url, allowPrivate: false }, admin)).rejects.toThrow();
    }
    expect((await webhookState(db)).url).toBe(receiverUrl);
  });

  it('announces a published page with its addresses in every language, only after commit', async () => {
    const id = await publishedPage('team');
    const [published] = await deliveries();
    expect(published).toMatchObject({
      event: 'content.published',
      contentType: 'page',
      contentId: id,
      locale: 'en',
      allPaths: false,
      pathChange: null,
    });
    const en = (await addresses({ type: 'page', id })).en!;
    expect(published!.paths).toEqual([en]);
    expect(Date.parse(published!.occurredAt)).toBeGreaterThan(Date.now() - 60_000);

    // A second language: both addresses (hreflang of each changes).
    await createTranslation(ctx, id, { locale: 'ar', title: 'فريق', slug: 'team' }, admin);
    await db.delete(schema.webhookDeliveries);
    await publishPage(db, id, 'ar', admin);
    const both = await addresses({ type: 'page', id });
    expect((await deliveries())[0]!.paths).toEqual([both.ar, both.en].sort());

    // A refused publication writes nothing, and an event rolls back with its transaction.
    await db.delete(schema.webhookDeliveries);
    await expect(publishPage(db, id, 'en', admin)).rejects.toThrow(PageError);
    await expect(
      db.transaction(async (tx) => {
        await emitSiteUpdated(tx);
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    expect(await events()).toEqual([]);
  });

  it('adds content.slug_changed with the old and the new path when a live slug moves', async () => {
    const id = await publishedPage('pricing');
    const before = (await addresses({ type: 'page', id })).en!;
    await db.delete(schema.webhookDeliveries);
    // The edit goes into the working copy: nothing changes on the frontend yet.
    await saveTranslation(ctx, id, 'en', page({ title: 'Pricing', slug: 'plans' }), admin, {
      offer,
    });
    expect(await events()).toEqual([]);
    await publishPage(db, id, 'en', admin);
    const after = (await addresses({ type: 'page', id })).en!;
    const list = await deliveries();
    expect(list.map((d) => d.event).sort()).toEqual([
      'content.published',
      'content.slug_changed',
      'redirects.updated',
    ]);
    const moved = list.find((d) => d.event === 'content.slug_changed')!;
    expect(moved).toMatchObject({ locale: 'en', pathChange: { from: before, to: after } });
    expect(moved.paths).toEqual([after, before].sort());
    // The old address got its 301 (docs/adr/0023).
    expect(list.find((d) => d.event === 'redirects.updated')).toMatchObject({
      paths: [before],
      allPaths: false,
      contentType: null,
    });
  });

  it('announces unpublishing and deleting with the addresses before the change', async () => {
    const id = await publishedPage('legacy');
    const en = (await addresses({ type: 'page', id })).en!;
    await db.delete(schema.webhookDeliveries);
    await changeStatus(db, id, 'en', 'unpublish', admin);
    await deletePage(db, id, admin);
    const list = await deliveries();
    expect(list.map((d) => [d.event, d.locale, d.paths])).toEqual([
      ['content.unpublished', 'en', [en]],
      // Nothing was live any more, but the address it last had answers 410 now.
      ['redirects.updated', null, [en]],
    ]);
  });

  it('includes category, tag and post-list pages for posts, and the posts for terms', async () => {
    const guides = await createTerm(
      db,
      'category',
      { locale: 'en', name: 'Guides', slug: 'guides' },
      admin,
    );
    const tag = await createTerm(db, 'tag', { locale: 'en', name: 'Tips', slug: 'tips' }, admin);
    const listing = await createPage(ctx, { locale: 'en', title: 'Blog', slug: 'news' }, admin);
    await saveTranslation(
      ctx,
      listing,
      'en',
      page({
        title: 'Blog',
        slug: 'news',
        blocks: [{ type: 'latest-posts', data: { limit: 3, categoryId: null } }],
      }),
      admin,
      { offer, status: 'publish' },
    );
    const id = await createPost(ctx, { locale: 'en', title: 'Hello', slug: 'hello-world' }, admin);
    await db.delete(schema.webhookDeliveries);
    await savePost(
      ctx,
      id,
      'en',
      post({
        slug: 'hello-world',
        shared: { cover: null, categoryIds: [guides], tagIds: [tag], authorIds: [] },
      }),
      admin,
      { status: 'publish' },
    );
    const own = (await addresses({ type: 'post', id })).en!;
    const category = (await addresses({ type: 'postCategory', id: guides })).en!;
    const tagPage = (await addresses({ type: 'tag', id: tag })).en!;
    const blog = (await addresses({ type: 'page', id: listing })).en!;
    // The page of all posts shows the post and the names of its tags.
    const all = (await addresses(listRef('postList'))).en!;
    expect(all).toBe('/en/blog');
    const [published] = await deliveries();
    expect(published).toMatchObject({ event: 'content.published', contentType: 'post' });
    expect(published!.paths).toEqual([own, category, tagPage, blog, all].sort());

    // Renaming the tag changes the post's page; deleting it removes it from the post.
    await db.delete(schema.webhookDeliveries);
    await saveTerm(
      ctx,
      'tag',
      tag,
      'en',
      { name: 'Tips & tricks', slug: 'tips-and-tricks', description: '', seo: {} },
      admin,
    );
    const renamed = (await addresses({ type: 'tag', id: tag })).en!;
    const saved = await deliveries();
    expect(saved.map((d) => d.event).sort()).toEqual([
      'content.published',
      'content.slug_changed',
      'redirects.updated',
    ]);
    expect(saved[0]!.paths).toEqual([own, tagPage, renamed, blog, all].sort());
    expect(saved.find((d) => d.event === 'content.slug_changed')!.pathChange).toEqual({
      from: tagPage,
      to: renamed,
    });
    await db.delete(schema.webhookDeliveries);
    await deleteTerm(db, 'tag', tag, admin);
    expect(await deliveries()).toMatchObject([
      {
        event: 'content.deleted',
        contentType: 'tag',
        locale: null,
        paths: [own, renamed, blog, all].sort(),
      },
      // The tag's address, and the redirect to it from its old slug, are gone (410).
      { event: 'redirects.updated', paths: [tagPage, renamed].sort() },
    ]);
  });

  it('switching the home page announces both pages', async () => {
    const first = await publishedPage('start');
    const second = await publishedPage('welcome');
    await setHomePage(db, first, admin);
    await db.delete(schema.webhookDeliveries);
    const before = await addresses({ type: 'page', id: first });
    await setHomePage(db, second, admin);
    const list = await deliveries();
    expect(list.map((d) => [d.event, d.contentId]).sort()).toEqual(
      [
        ['content.published', first],
        ['content.published', second],
      ].sort(),
    );
    expect(list.find((d) => d.contentId === first)!.paths).toContain(before.en);
  });

  it('writes one site.updated per change of what GET /site returns', async () => {
    await saveContact(db, { email: 'hello@example.com', phone: '' }, admin);
    // Settings and publisher data in one transaction: one event.
    await saveGeneral(
      db,
      {
        type: 'blog',
        name: 'Example Notes 2',
        timezone: 'UTC',
        publisher: { type: 'organization', name: 'Example Ltd', sameAs: [] },
        brandTerms: [],
      },
      admin,
      { media: ctx, image: null, authorId: null },
    );
    await createNavItem(
      db,
      'header',
      {
        parentId: null,
        label: { en: 'Docs' },
        url: '/en/docs',
        pageId: null,
        postCategoryId: null,
        postId: null,
        newTab: false,
        sortOrder: 0,
      },
      admin,
    );
    await saveFrontendBaseUrl(db, 'https://www.example.com', admin);
    // Unchanged values write nothing.
    await saveContact(db, { email: 'hello@example.com', phone: '' }, admin);
    const list = await deliveries();
    expect(list.map((d) => d.event)).toEqual(Array(4).fill('site.updated'));
    expect(list[0]).toMatchObject({ allPaths: true, paths: [], contentType: null, locale: null });
  });

  it('adds site.updated when a page a menu links to changes address', async () => {
    const id = await publishedPage('contact');
    await createNavItem(
      db,
      'footer',
      {
        parentId: null,
        label: { en: 'Contact' },
        url: '',
        pageId: id,
        postCategoryId: null,
        postId: null,
        newTab: false,
        sortOrder: 0,
      },
      admin,
    );
    await db.delete(schema.webhookDeliveries);
    await saveTranslation(ctx, id, 'en', page({ slug: 'contact-us' }), admin, { offer });
    await publishPage(db, id, 'en', admin);
    expect((await events()).sort()).toEqual([
      'content.published',
      'content.slug_changed',
      'redirects.updated',
      'site.updated',
    ]);
  });

  it(
    'announces a replaced media file with the pages that use it',
    { timeout: 30_000 },
    async () => {
      const png = (color: number) =>
        sharp({
          create: { width: 32, height: 32, channels: 3, background: { r: color, g: 0, b: 0 } },
        })
          .png()
          .toBuffer();
      const { id: mediaId } = await uploadMedia(
        ctx,
        { name: 'a.png', data: await png(10) },
        null,
        limits,
        admin,
      );
      const id = await createPage(ctx, { locale: 'en', title: 'Gallery', slug: 'gallery' }, admin);
      await saveTranslation(
        ctx,
        id,
        'en',
        page({
          title: 'Gallery',
          slug: 'gallery',
          blocks: [{ type: 'text-media', data: { title: 'Red', image: mediaId } }],
        }),
        admin,
        { offer, status: 'publish' },
      );
      await db.delete(schema.webhookDeliveries);
      await replaceMedia(ctx, mediaId, { name: 'b.png', data: await png(200) }, limits, admin);
      const announced = {
        contentType: 'media',
        contentId: mediaId,
        allPaths: false,
        paths: [(await addresses({ type: 'page', id })).en],
      };
      expect(await deliveries()).toMatchObject([{ event: 'media.replaced', ...announced }]);

      // Once the worker made the new file's variants, the same pages hear of it (docs/adr/0028).
      await db.delete(schema.webhookDeliveries);
      expect(await processMedia(ctx, mediaId, { final: true })).toBe('done');
      expect(await deliveries()).toMatchObject([{ event: 'media.processed', ...announced }]);
      // Nothing new made, nothing sent; an item used nowhere sends nothing either.
      await db.delete(schema.webhookDeliveries);
      await reprocessMedia(db, mediaId, admin);
      expect(await processMedia(ctx, mediaId, { final: true })).toBe('done');
      const { id: unused } = await uploadMedia(
        ctx,
        { name: 'c.png', data: await png(90) },
        null,
        limits,
        admin,
      );
      expect(await processMedia(ctx, unused, { final: true })).toBe('done');
      expect(await deliveries()).toEqual([]);
    },
  );

  it('turns more than 500 paths into allPaths', () => {
    const paths = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `/en/p${i}`);
    const fields = {
      contentType: null,
      contentId: null,
      locale: null,
      allPaths: false,
      pathChange: null,
    };
    expect(webhookPayload('content.deleted', { ...fields, paths })).toMatchObject({
      allPaths: true,
      paths: [],
    });
    expect(
      webhookPayload('content.deleted', { ...fields, paths: paths.slice(0, MAX_PATHS) }).paths,
    ).toHaveLength(MAX_PATHS);
  });

  it('hands each delivery to the queue once, its job ID the delivery ID', async () => {
    await sendTestEvent(db, admin);
    await sendTestEvent(db, admin);
    const sent: { id: string; deliveryId: string }[] = [];
    const queue = {
      send: async (_name: string, data: { deliveryId: string }, options: { id?: string }) => {
        sent.push({ id: options.id!, deliveryId: data.deliveryId });
        return options.id!;
      },
    };
    expect(await relayDeliveries(db, queue as never)).toBe(2);
    expect(await relayDeliveries(db, queue as never)).toBe(0);
    expect(sent).toHaveLength(2);
    for (const job of sent) expect(job.id).toBe(job.deliveryId);
    const rows = await db.select().from(schema.webhookDeliveries);
    expect(rows.every((r) => r.queuedAt !== null)).toBe(true);
  });

  it('delivers a signed request that verifyWebhook accepts, once per delivery ID', async () => {
    const id = await sendTestEvent(db, admin);
    await attempt(id);
    expect(received).toHaveLength(1);
    const request = received[0]!;
    expect(request.headers['user-agent']).toBe('BluePax-CMS-Webhook/test');
    expect(request.headers['x-bluepax-delivery-id']).toBe(id);
    expect(request.headers['x-bluepax-event']).toBe('webhook.test');
    const store = memoryDeliveryStore();
    const headers = request.headers as Record<string, string>;
    const checked = await verifyWebhook({ headers, body: request.body }, { secret, store });
    expect(checked).toMatchObject({ ok: true, duplicate: false, deliveryId: id });
    if (checked.ok && !checked.duplicate) {
      expect(checked.payload).toMatchObject({ event: 'webhook.test', paths: [], allPaths: false });
    }
    // The same delivery again (a retry the CMS thought had failed) is a duplicate.
    expect(await verifyWebhook({ headers, body: request.body }, { secret, store })).toMatchObject({
      ok: true,
      duplicate: true,
    });
    // Another secret does not verify.
    expect(
      await verifyWebhook({ headers, body: request.body }, { secret: 'bpxw_wrong', store }),
    ).toMatchObject({ ok: false, reason: 'invalid_signature', status: 401 });
    const detail = await getDelivery(db, id);
    expect(detail).toMatchObject({ state: 'delivered', attemptCount: 1, responseStatus: 204 });
    expect(detail!.attempts[0]).toMatchObject({ n: 1, status: 204, error: null });
  });

  it('retries failures with the same delivery ID, signed anew, until the last retry fails it', async () => {
    answer = () => ({ status: 500, body: 'x'.repeat(5000) });
    const id = await sendTestEvent(db, admin);
    await expect(attempt(id, 0)).rejects.toThrow(/attempt 1 failed: http_status \(500\)/);
    let detail = await getDelivery(db, id);
    expect(detail).toMatchObject({ state: 'retrying', attemptCount: 1, responseStatus: 500 });
    // Only the start of the body is kept.
    expect(detail!.attempts[0]!.body).toHaveLength(1024);
    await expect(attempt(id, 1)).rejects.toThrow();
    expect(received.map((r) => r.headers['x-bluepax-delivery-id'])).toEqual([id, id]);
    // The receiver is fixed: the next retry delivers.
    answer = () => ({ status: 200, body: 'ok' });
    await attempt(id, 2);
    detail = await getDelivery(db, id);
    expect(detail).toMatchObject({ state: 'delivered', attemptCount: 3, responseStatus: 200 });

    answer = () => ({ status: 503 });
    const failing = await sendTestEvent(db, admin);
    await expect(attempt(failing, WEBHOOK_RETRY_LIMIT - 1)).rejects.toThrow();
    // The last retry records the failure instead of throwing.
    await attempt(failing, WEBHOOK_RETRY_LIMIT);
    expect(await getDelivery(db, failing)).toMatchObject({ state: 'failed', error: 'http_status' });
    expect(await listDeliveries(db, { failedOnly: true })).toHaveLength(1);
  });

  it('fails at once on 410, redirects are not followed, and slow receivers time out', async () => {
    answer = () => ({ status: 410 });
    const gone = await sendTestEvent(db, admin);
    await attempt(gone);
    expect(await getDelivery(db, gone)).toMatchObject({ state: 'failed', error: 'gone' });

    answer = (req) =>
      req.headers['x-bluepax-event']
        ? { status: 302, location: 'http://169.254.169.254/' }
        : { status: 200 };
    const moved = await sendTestEvent(db, admin);
    await expect(attempt(moved)).rejects.toThrow(/redirect/);
    expect(received).toHaveLength(2);

    answer = () => ({ status: 200, delayMs: 1_000 });
    const slow = await sendTestEvent(db, admin);
    await expect(attempt(slow, 0, 200)).rejects.toThrow(/timeout/);
    expect((await getDelivery(db, slow))!.attempts[0]).toMatchObject({
      error: 'timeout',
      status: null,
    });
  });

  it('refuses private addresses unless allowed, and fails when switched off', async () => {
    await saveWebhookSettings(db, { url: receiverUrl, allowPrivate: false }, admin);
    const refused = await sendTestEvent(db, admin);
    await attempt(refused);
    expect(await getDelivery(db, refused)).toMatchObject({
      state: 'failed',
      error: 'address_not_allowed',
    });
    expect(received).toHaveLength(0);
    await saveWebhookSettings(db, { url: receiverUrl, allowPrivate: true }, admin);

    const later = await sendTestEvent(db, admin);
    await saveWebhookSettings(db, { url: '', allowPrivate: true }, admin);
    await attempt(later);
    expect(await getDelivery(db, later)).toMatchObject({
      state: 'failed',
      error: 'not_configured',
    });
    await saveWebhookSettings(db, { url: receiverUrl, allowPrivate: true }, admin);
  });

  it('resends a finished delivery as a new one with the same payload', async () => {
    answer = () => ({ status: 500 });
    const id = await sendTestEvent(db, admin);
    await expect(resendDelivery(db, id, admin)).rejects.toMatchObject({ code: 'in_progress' });
    await attempt(id, WEBHOOK_RETRY_LIMIT);
    const original = (await getDelivery(db, id))!;
    const resent = await resendDelivery(db, id, admin);
    expect(resent).not.toBe(id);
    const copy = (await getDelivery(db, resent))!;
    expect(copy).toMatchObject({ state: 'pending', resendOf: id, createdByName: 'Owner' });
    expect(copy.payload).toEqual(original.payload);
    answer = () => ({ status: 204 });
    await attempt(resent);
    expect(received.at(-1)!.headers['x-bluepax-delivery-id']).toBe(resent);
    expect(await getDelivery(db, resent)).toMatchObject({ state: 'delivered' });
    await expect(
      resendDelivery(db, '00000000-0000-4000-8000-000000000000', admin),
    ).rejects.toMatchObject({ code: 'not_found' });
    const audits = (await listAudit(db, { limit: 20 })).filter(
      (a) => a.action === 'api.webhook_resend',
    );
    expect(audits[0]).toMatchObject({ details: { deliveryId: resent, resendOf: id } });
  });

  it('signs with the current secret after a rotation', async () => {
    const old = secret;
    const id = await sendTestEvent(db, admin);
    secret = await rotateWebhookSecret(db, key, admin);
    await attempt(id);
    const request = received[0]!;
    const headers = request.headers as Record<string, string>;
    const store = memoryDeliveryStore();
    expect(
      await verifyWebhook({ headers, body: request.body }, { secret: old, store }),
    ).toMatchObject({
      ok: false,
    });
    expect(await verifyWebhook({ headers, body: request.body }, { secret, store })).toMatchObject({
      ok: true,
    });
  });

  it('cleans up finished deliveries after 30 days and fails lost ones after a day', async () => {
    const old = await sendTestEvent(db, admin);
    const lost = await sendTestEvent(db, admin);
    const recent = await sendTestEvent(db, admin);
    const d = schema.webhookDeliveries;
    await db
      .update(d)
      .set({ status: 'delivered', createdAt: sql`now() - interval '31 days'` })
      .where(eq(d.id, old));
    await db
      .update(d)
      .set({ queuedAt: sql`now() - interval '25 hours'` })
      .where(eq(d.id, lost));
    await db
      .update(d)
      .set({ queuedAt: sql`now()` })
      .where(eq(d.id, recent));
    expect(await cleanupWebhookDeliveries(db)).toEqual({ deleted: 1, abandoned: 1 });
    expect(await getDelivery(db, old)).toBeNull();
    expect(await getDelivery(db, lost)).toMatchObject({ state: 'failed', error: 'abandoned' });
    expect(await getDelivery(db, recent)).toMatchObject({ state: 'pending' });
  });

  it('locks the rows it cleans up in ID order, like the other writers of the table', async () => {
    const d = schema.webhookDeliveries;
    const ids = [
      await sendTestEvent(db, admin),
      await sendTestEvent(db, admin),
      await sendTestEvent(db, admin),
      await sendTestEvent(db, admin),
    ].sort();
    const [lowest, ...others] = ids as [string, ...string[]];
    const expire = (id: string) =>
      db
        .update(d)
        .set({ status: 'delivered', createdAt: sql`now() - interval '31 days'` })
        .where(eq(d.id, id));
    // The lowest ID is written last, so a scan in storage order meets it after the others.
    for (const id of others) await expire(id);
    await expire(lowest);

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: d.id }).from(d).where(eq(d.id, lowest)).for('update');
      locked();
      await held;
    });
    await holding;
    const cleanup = cleanupWebhookDeliveries(db);
    try {
      // The clean-up now waits for the lowest ID and holds none of the others meanwhile.
      await expect
        .poll(async () => {
          const rows = await db.execute<{ waiting: number }>(
            sql`select count(*)::int as waiting from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`,
          );
          return rows.rows[0]?.waiting;
        })
        .toBe(1);
      await db.transaction(async (tx) => {
        const free = await tx
          .select({ id: d.id })
          .from(d)
          .where(inArray(d.id, others))
          .orderBy(d.id)
          .for('update', { noWait: true });
        expect(free.map((row) => row.id)).toEqual(others);
      });
    } finally {
      release();
      await holder;
    }
    expect(await cleanup).toEqual({ deleted: 4, abandoned: 0 });
  });
});
