// Chapter 14, "翻译"; chapter 28, "AI" (docs/adr/0078, review of 1.3): a translation record
// belongs to a post, a page or a catalog item, and whoever cancels, repeats or removes it must
// be allowed to edit that kind of content — on the list of all records as on the editor of
// the content, where a record of another content item is not found. The neighbouring
// access.test.ts turns accounts away before the database is read, with ids that do not exist;
// here the records are real. Needs a PostgreSQL server (TEST_DATABASE_URL).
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
  type AiTranslationType,
  type Database,
} from '@bluepax/db';
import { freshTestDatabase } from '@bluepax/db/testing';
import { configFromPreset } from '@bluepax/presets';
import { createLocalDriver } from '@bluepax/storage';
import { isActionFailure, isHttpError } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiContentActions } from '#lib/server/ai-content-actions.ts';
import { initializeInstance } from '#lib/server/instance.ts';
import { migrationSetNames, registry } from '#lib/server/modules.ts';
import { AI_USE } from '#lib/server/modules/ai/settings.ts';
import { cancelTranslation, requestTranslations } from '#lib/server/modules/ai/translation.ts';
import { createCategory } from '#lib/server/modules/catalog/categories.ts';
import { createItem } from '#lib/server/modules/catalog/items.ts';
import { CATALOG_EDIT } from '#lib/server/modules/catalog/manifest.ts';
import type { MediaContext } from '#lib/server/modules/media/library.ts';
import { PAGES_EDIT } from '#lib/server/modules/pages/manifest.ts';
import { createPage } from '#lib/server/modules/pages/pages.ts';
import { POSTS_EDIT } from '#lib/server/modules/posts/manifest.ts';
import { createPost } from '#lib/server/modules/posts/posts.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { testUser } from '#lib/server/testing.ts';
import { actions } from './+page.server.ts';

const baseUrl = process.env.TEST_DATABASE_URL;
const migrations = fileURLToPath(
  new URL('../../../../../../../packages/db/migrations', import.meta.url),
);

// The pages read the database and the job queue from the runtime; the test hands in its own.
const runtime = vi.hoisted(() => ({
  db: null as unknown,
  sent: [] as { translationId: string; jobId: string }[],
}));
vi.mock('#lib/server/runtime.ts', () => ({
  getDatabase: () => runtime.db,
  getJobs: () => ({
    async send(_name: string, data: { translationId: string; jobId: string }) {
      runtime.sent.push(data);
      return 'job';
    },
  }),
}));

type Action = (event: never) => unknown;
const TYPES = ['post', 'page', 'catalog_item'] as const;
const EDIT: Record<AiTranslationType, string> = {
  post: POSTS_EDIT,
  page: PAGES_EDIT,
  catalog_item: CATALOG_EDIT,
};
const EDITORS = {
  post: aiContentActions('post'),
  page: aiContentActions('page'),
  catalog_item: aiContentActions('catalog_item'),
};

/** A form sent to an action; `contentId` is the content the editor page's address names. */
function event(user: AuthUser, fields: Record<string, string>, contentId = '') {
  const url = new URL('http://cms.test/ai/translations');
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return {
    url,
    params: { id: contentId },
    locals: { user, sessionId: null },
    request: new Request(url, { method: 'POST', body }),
    getClientAddress: () => '127.0.0.1',
    depends: () => {},
  } as never;
}

/** What an action answered: what it returned, or what it threw. */
async function outcome(run: Action, input: never): Promise<unknown> {
  try {
    return await run(input);
  } catch (error) {
    return error;
  }
}

describe.skipIf(!baseUrl)('ai translations: whose record it is', { timeout: 120_000 }, () => {
  let pool: ReturnType<typeof createPool>;
  let db: Database;
  let root: string;
  let media: MediaContext;
  let admin: { id: string; ip: string };
  let categoryId: string;
  let n = 0;

  /** An account with these permissions; what it does is written down under the admin's id. */
  const account = (key: string, permissions: string[], off: string[] = []): AuthUser => ({
    ...testUser(key, permissions),
    id: admin.id,
    ...(off.length > 0 && { inactiveModules: new Set(off) }),
  });
  const everything = () => [AI_USE, POSTS_EDIT, PAGES_EDIT, CATALOG_EDIT];

  /** A post, a page or a catalog item with an English version. */
  async function content(type: AiTranslationType): Promise<string> {
    n += 1;
    if (type === 'post') {
      return createPost(media, { locale: 'en', title: `Post ${n}`, slug: `post-${n}` }, admin);
    }
    if (type === 'page') {
      return createPage(media, { locale: 'en', title: `Page ${n}`, slug: `page-${n}` }, admin);
    }
    return createItem(
      media,
      { locale: 'en', name: `Item ${n}`, slug: `item-${n}`, categoryId },
      admin,
    );
  }
  /** A translation into German that waits for its job; `failed` when it was cancelled since. */
  async function record(type: AiTranslationType, entityId: string, failed = false) {
    const jobs = { send: async () => 'job' } as unknown as Parameters<
      typeof requestTranslations
    >[1];
    await requestTranslations(
      db,
      jobs,
      { type, entityId, from: 'en', to: ['de'], overwrite: false },
      admin,
    );
    const [row] = await db
      .select({ id: schema.aiTranslations.id })
      .from(schema.aiTranslations)
      .where(eq(schema.aiTranslations.entityId, entityId));
    if (failed) await cancelTranslation(db, row!.id, admin);
    return row!.id;
  }
  const stored = async (id: string) => {
    const [row] = await db
      .select({ status: schema.aiTranslations.status, error: schema.aiTranslations.error })
      .from(schema.aiTranslations)
      .where(eq(schema.aiTranslations.id, id));
    return row ?? null;
  };
  const QUEUED = { status: 'queued', error: null };
  const CANCELLED = { status: 'failed', error: 'cancelled' };

  beforeAll(async () => {
    pool = createPool(await freshTestDatabase(baseUrl!, 'aitransaccess'), 4);
    await runMigrations(pool, migrationSets(migrations, migrationSetNames()));
    db = createDatabase(pool);
    runtime.db = db;
    const { adminId } = await initializeInstance(
      db,
      configFromPreset({
        type: 'corporate',
        name: 'Example Pumps',
        contentLanguages: ['en', 'de'],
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
    root = await mkdtemp(join(tmpdir(), 'bluepax-aitransaccess-'));
    media = { db, storage: createLocalDriver({ root, publicBaseUrl: '/uploads' }) };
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
    await pool?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    runtime.sent.length = 0;
  });

  describe('the list of all records (/ai/translations)', () => {
    it('has the three actions these tests go through', () => {
      expect(Object.keys(actions).sort()).toEqual(['cancel', 'remove', 'retry']);
    });

    describe.each(TYPES)('a record of a %s', (type) => {
      /** May use AI and edit every kind of content but this one. */
      const others = () =>
        account(
          'others',
          everything().filter((permission) => permission !== EDIT[type]),
        );

      it('refuses to cancel it without the permission to edit that content (403)', async () => {
        const id = await record(type, await content(type));
        const result = await outcome(actions.cancel as Action, event(others(), { id }));
        expect(isHttpError(result, 403)).toBe(true);
        expect(await stored(id)).toEqual(QUEUED);
      });

      it('refuses to ask again without the permission to edit that content (403)', async () => {
        // A cancelled one, which may be asked for again; and one on its way.
        const failed = await record(type, await content(type), true);
        const waiting = await record(type, await content(type));
        for (const id of [failed, waiting]) {
          for (const overwrite of ['', '1']) {
            const result = await outcome(
              actions.retry as Action,
              event(others(), { id, overwrite }),
            );
            expect(isHttpError(result, 403)).toBe(true);
          }
        }
        expect(await stored(failed)).toEqual(CANCELLED);
        expect(await stored(waiting)).toEqual(QUEUED);
        expect(runtime.sent).toEqual([]);
      });

      it('refuses to remove it without the permission to edit that content (403)', async () => {
        // A cancelled one, which may be removed; and one on its way.
        const failed = await record(type, await content(type), true);
        const waiting = await record(type, await content(type));
        for (const id of [failed, waiting]) {
          const result = await outcome(actions.remove as Action, event(others(), { id }));
          expect(isHttpError(result, 403)).toBe(true);
        }
        expect(await stored(failed)).toEqual(CANCELLED);
        expect(await stored(waiting)).toEqual(QUEUED);
      });

      it('refuses who may edit that content and not use AI (403)', async () => {
        const id = await record(type, await content(type));
        const editor = account('no-ai', [POSTS_EDIT, PAGES_EDIT, CATALOG_EDIT]);
        for (const name of ['cancel', 'retry', 'remove'] as const) {
          const result = await outcome(actions[name] as Action, event(editor, { id }));
          expect(isHttpError(result, 403), name).toBe(true);
        }
        expect(await stored(id)).toEqual(QUEUED);
      });

      it('lets who may use AI and edit that content cancel, ask again and remove', async () => {
        const id = await record(type, await content(type));
        const editor = account('editor', [AI_USE, EDIT[type]]);
        expect(await outcome(actions.cancel as Action, event(editor, { id }))).toEqual({
          ai: 'translate-cancelled',
        });
        expect(await stored(id)).toEqual(CANCELLED);
        expect(await outcome(actions.retry as Action, event(editor, { id }))).toEqual({
          ai: 'translate-queued',
        });
        // Asking again takes the failed record's place: one job, for a record of its own.
        expect(runtime.sent).toHaveLength(1);
        const again = runtime.sent[0]!.translationId;
        expect(await stored(again)).toEqual(QUEUED);
        expect(await outcome(actions.cancel as Action, event(editor, { id: again }))).toEqual({
          ai: 'translate-cancelled',
        });
        expect(await outcome(actions.remove as Action, event(editor, { id: again }))).toEqual({
          ai: 'translation-removed',
        });
        expect(await stored(again)).toBeNull();
      });
    });

    describe('while the catalog module is switched off', () => {
      /** Every permission there is; the catalog is off for everyone. */
      const user = () => account('editor', everything(), ['catalog']);

      it.each(['cancel', 'retry', 'remove'] as const)(
        'answers 404 for a record of a catalog item: ?/%s',
        async (name) => {
          const waiting = await record('catalog_item', await content('catalog_item'));
          const failed = await record('catalog_item', await content('catalog_item'), true);
          for (const id of [waiting, failed]) {
            const result = await outcome(actions[name] as Action, event(user(), { id }));
            expect(isHttpError(result, 404)).toBe(true);
          }
          expect(await stored(waiting)).toEqual(QUEUED);
          expect(await stored(failed)).toEqual(CANCELLED);
          expect(runtime.sent).toEqual([]);
        },
      );

      it('still serves the records of posts and pages', async () => {
        for (const type of ['post', 'page'] as const) {
          const id = await record(type, await content(type));
          expect(await outcome(actions.cancel as Action, event(user(), { id }))).toEqual({
            ai: 'translate-cancelled',
          });
          expect(await stored(id)).toEqual(CANCELLED);
        }
      });
    });
  });

  // The editors of posts, pages and catalog items share their actions (`aiContentActions`):
  // the address names the content, the form names the record, and a record that is not of
  // that content is not found — whatever the account may do elsewhere.
  describe('the editor of one content item', () => {
    const user = () => account('editor', everything());
    const notFound = (result: unknown) => {
      expect(isActionFailure(result)).toBe(true);
      expect(result).toMatchObject({ status: 404, data: { aiError: 'not_found' } });
    };

    describe.each(TYPES)('of a %s', (type) => {
      it('does not find the record of another one to cancel it (404)', async () => {
        const mine = await content(type);
        const theirs = await record(type, await content(type));
        notFound(
          await outcome(
            EDITORS[type].cancelTranslation as Action,
            event(user(), { id: theirs }, mine),
          ),
        );
        expect(await stored(theirs)).toEqual(QUEUED);
      });

      it('does not find the record of another one to ask again (404)', async () => {
        const mine = await content(type);
        const failed = await record(type, await content(type), true);
        const waiting = await record(type, await content(type));
        for (const id of [failed, waiting]) {
          for (const overwrite of ['', '1']) {
            notFound(
              await outcome(
                EDITORS[type].retryTranslation as Action,
                event(user(), { id, overwrite }, mine),
              ),
            );
          }
        }
        expect(await stored(failed)).toEqual(CANCELLED);
        expect(await stored(waiting)).toEqual(QUEUED);
        expect(runtime.sent).toEqual([]);
      });

      it('does not find a record of another kind of content (404)', async () => {
        // The record of a post, a page or an item, named on the editor of another kind, with
        // the id of its own content in the address.
        for (const other of TYPES.filter((t) => t !== type)) {
          const theirContent = await content(other);
          const theirs = await record(other, theirContent);
          for (const name of ['cancelTranslation', 'retryTranslation'] as const) {
            notFound(
              await outcome(
                EDITORS[type][name] as Action,
                event(user(), { id: theirs }, theirContent),
              ),
            );
          }
          expect(await stored(theirs)).toEqual(QUEUED);
        }
        expect(runtime.sent).toEqual([]);
      });

      it('cancels and asks again for a record of its own', async () => {
        const mine = await content(type);
        const id = await record(type, mine);
        expect(
          await outcome(EDITORS[type].cancelTranslation as Action, event(user(), { id }, mine)),
        ).toEqual({ ai: 'translate-cancelled' });
        expect(await stored(id)).toEqual(CANCELLED);
        expect(
          await outcome(EDITORS[type].retryTranslation as Action, event(user(), { id }, mine)),
        ).toEqual({ ai: 'translate-queued', count: 1 });
        expect(runtime.sent).toHaveLength(1);
      });
    });
  });
});
