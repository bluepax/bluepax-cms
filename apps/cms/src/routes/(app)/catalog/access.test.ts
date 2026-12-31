// Chapters 4 and 28 (docs/adr/0037): catalog items need `catalog.edit`; publishing, taking
// offline and scheduling also `catalog.publish`, deleting `catalog.delete`; categories need
// `catalog.categories`; catalog types and the spec and brand dictionaries need `catalog.manage`,
// which the default editor role does not have. Every load, form action and endpoint is called
// as a user who lacks the permission and must answer 403 before it touches the database; while
// the module is switched off they answer 404 whatever the user may do; without a session they
// redirect to the login page. The item picker is the one endpoint that page and post editors
// may call too: their blocks, cards and related items pick catalog items (docs/adr/0040).
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { registry } from '#lib/server/modules.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { defaultEditor } from '#lib/server/testing.ts';

function user(key: string, permissions: string[]): AuthUser {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    email: `${key}@example.com`,
    displayName: key,
    locale: 'en',
    timeZone: null,
    role: { id: '00000000-0000-4000-8000-000000000002', key, name: key },
    permissions: new Set(permissions),
    totpEnabled: false,
  };
}

const EVERY = [
  'catalog.edit',
  'catalog.publish',
  'catalog.delete',
  'catalog.categories',
  'catalog.manage',
];

/** A custom role without any catalog permission. */
const outsider = user('outsider', ['pages.edit', 'posts.edit', 'media.edit', 'site.manage']);
/** Edits neither the catalog nor pages or posts: the item picker refuses this one too. */
const stranger = user('stranger', ['media.edit', 'site.manage']);
const PICKER = './picker/+server.ts';
/** Writes items but may neither publish nor delete them, nor manage categories. */
const writer = user('writer', ['catalog.edit', 'media.edit']);
/** Manages categories only. */
const categorist = user('categorist', ['catalog.categories']);
/** Holds every catalog permission, on an instance where the module is switched off. */
const switchedOff: AuthUser = { ...user('admin', EVERY), inactiveModules: new Set(['catalog']) };

type Handler = (event: unknown) => unknown;
interface RouteModule {
  load?: Handler;
  actions?: Record<string, Handler>;
  GET?: Handler;
}

const modules = import.meta.glob<RouteModule>(['./**/+page.server.ts', './**/+server.ts'], {
  eager: true,
});

function event(current: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/catalog/00000000-0000-4000-8000-000000000004?locale=en');
  const body = new FormData();
  body.set('locale', 'en');
  body.set('name', 'Name');
  body.set('slug', 'name');
  body.set('description', '{"type":"doc"}');
  return {
    url,
    params: {
      id: '00000000-0000-4000-8000-000000000004',
      revisionId: '00000000-0000-4000-8000-000000000005',
    },
    locals: { user: current, sessionId: null },
    request: new Request(url, method === 'POST' ? { method, body } : { method }),
    getClientAddress: () => '127.0.0.1',
  };
}

async function outcome(run: () => unknown): Promise<unknown> {
  try {
    await run();
    return 'allowed';
  } catch (error) {
    return error;
  }
}

const handlers = Object.entries(modules).flatMap(([file, mod]) => [
  ...(mod.load ? [{ file, name: `${file} load`, method: 'GET', run: mod.load }] : []),
  ...(mod.GET ? [{ file, name: `${file} GET`, method: 'GET', run: mod.GET }] : []),
  ...Object.entries(mod.actions ?? {}).map(([action, run]) => ({
    file,
    name: `${file} ?/${action}`,
    method: 'POST',
    run,
  })),
]);
const area = (file: string) =>
  file.startsWith('./categories/')
    ? 'categories'
    : ['./types/', './specs/', './brands/'].some((prefix) => file.startsWith(prefix))
      ? 'definitions'
      : 'items';
const items = handlers.filter((h) => area(h.file) === 'items');
const categories = handlers.filter((h) => area(h.file) === 'categories');
const definitions = handlers.filter((h) => area(h.file) === 'definitions');
/**
 * Item actions beyond writing: publishing, taking offline, scheduling, confirming the review
 * of AI text (docs/adr/0078), deleting.
 */
const privileged = items.filter((h) =>
  [
    'publish',
    'unpublish',
    'schedule',
    'unschedule',
    'review',
    'deleteTranslation',
    'deleteItem',
  ].some((a) => h.name.endsWith(`?/${a}`)),
);

describe('catalog access', () => {
  it('covers every catalog route, action and endpoint', () => {
    expect(Object.keys(modules).sort()).toEqual([
      './+page.server.ts',
      './[id]/+page.server.ts',
      './[id]/revisions/[revisionId]/+page.server.ts',
      './brands/+page.server.ts',
      './brands/[id]/+page.server.ts',
      './brands/new/+page.server.ts',
      './categories/+page.server.ts',
      './categories/[id]/+page.server.ts',
      './new/+page.server.ts',
      './picker/+server.ts',
      './specs/+page.server.ts',
      './specs/[id]/+page.server.ts',
      './specs/new/+page.server.ts',
      './types/+page.server.ts',
      './types/[id]/+page.server.ts',
      './types/new/+page.server.ts',
    ]);
    expect(items.filter((h) => h.method === 'POST').map((h) => h.name)).toEqual([
      './[id]/+page.server.ts ?/translate',
      './[id]/+page.server.ts ?/retryTranslation',
      './[id]/+page.server.ts ?/cancelTranslation',
      './[id]/+page.server.ts ?/keepTranslation',
      './[id]/+page.server.ts ?/adoptAlt',
      './[id]/+page.server.ts ?/review',
      './[id]/+page.server.ts ?/verify',
      './[id]/+page.server.ts ?/save',
      './[id]/+page.server.ts ?/submit',
      './[id]/+page.server.ts ?/withdraw',
      './[id]/+page.server.ts ?/publish',
      './[id]/+page.server.ts ?/unpublish',
      './[id]/+page.server.ts ?/schedule',
      './[id]/+page.server.ts ?/unschedule',
      './[id]/+page.server.ts ?/discard',
      './[id]/+page.server.ts ?/rollback',
      './[id]/+page.server.ts ?/addTranslation',
      './[id]/+page.server.ts ?/copy',
      './[id]/+page.server.ts ?/deleteTranslation',
      './[id]/+page.server.ts ?/deleteItem',
      './new/+page.server.ts ?/create',
    ]);
    expect(privileged).toHaveLength(7);
    expect(categories.filter((h) => h.method === 'POST').length).toBeGreaterThanOrEqual(4);
    expect(definitions.filter((h) => h.method === 'POST').length).toBeGreaterThanOrEqual(9);
  });

  it('gives the default editor role the content permissions, not the definitions', () => {
    const all = registry.order().map((m) => m.id);
    const granted = registry.editorPermissions(all).filter((p) => p.startsWith('catalog.'));
    expect(granted).toEqual([
      'catalog.categories',
      'catalog.delete',
      'catalog.edit',
      'catalog.publish',
    ]);
  });

  it.each(handlers)('refuses users without a catalog permission: $name', async (h) => {
    const result = await outcome(() =>
      h.run(event(h.file === PICKER ? stranger : outsider, h.method)),
    );
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each([['pages.edit'], ['posts.edit'], ['catalog.edit']])(
    'lets the item picker through for %s alone, and nothing else of the catalog',
    async (permission) => {
      const picker = handlers.find((h) => h.file === PICKER)!;
      // Past the permission check it reaches for the database, which this test has none of.
      const result = await outcome(() => picker.run(event(user('picker', [permission]))));
      expect(isHttpError(result)).toBe(false);
      expect(isRedirect(result)).toBe(false);
      if (permission !== 'catalog.edit') {
        for (const h of items.filter((handler) => handler.file !== PICKER)) {
          const other = await outcome(() => h.run(event(user('picker', [permission]), h.method)));
          expect(isHttpError(other, 403), h.name).toBe(true);
        }
      }
    },
  );

  it.each([...privileged, ...categories, ...definitions])(
    'refuses writers to publish, delete or manage categories and definitions: $name',
    async (h) => {
      const result = await outcome(() => h.run(event(writer, h.method)));
      expect(isHttpError(result, 403)).toBe(true);
    },
  );

  it.each([...items, ...definitions])(
    'refuses category managers items and definitions: $name',
    async (h) => {
      const result = await outcome(() => h.run(event(categorist, h.method)));
      expect(isHttpError(result, 403)).toBe(true);
    },
  );

  it.each(definitions)('refuses the default editor role the definitions: $name', async (h) => {
    const result = await outcome(() => h.run(event(defaultEditor(), h.method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(handlers)('answers 404 while the module is switched off: $name', async (h) => {
    const result = await outcome(() => h.run(event(switchedOff, h.method)));
    expect(isHttpError(result, 404)).toBe(true);
  });

  // AI translation on the editor (docs/adr/0078): asking for one, repeating and cancelling it
  // take the use of AI besides the permission to edit; a suggested image description goes
  // into the media library, so it takes that permission too.
  describe('ai text', () => {
    const named = (action: string) => items.find((h) => h.name.endsWith(`?/${action}`))!;
    const translator = user('translator', ['catalog.edit', 'ai.use', 'media.edit']);
    const aiOff = (current: AuthUser) => ({ ...current, inactiveModules: new Set(['ai']) });
    /** Past every check they reach for the database, which this test has none of. */
    const passes = (result: unknown) =>
      result instanceof Error && !isHttpError(result) && !isRedirect(result);

    it.each(['translate', 'retryTranslation', 'cancelTranslation'])(
      'takes the use of AI, while the module is on: ?/%s',
      async (action) => {
        const { run } = named(action);
        expect(isHttpError(await outcome(() => run(event(writer, 'POST'))), 403)).toBe(true);
        expect(
          isHttpError(await outcome(() => run(event(user('ai', ['ai.use']), 'POST'))), 403),
        ).toBe(true);
        expect(isHttpError(await outcome(() => run(event(aiOff(translator), 'POST'))), 404)).toBe(
          true,
        );
        expect(passes(await outcome(() => run(event(translator, 'POST'))))).toBe(true);
      },
    );

    it('takes the media permission to adopt an image description, while the module is on', async () => {
      const { run } = named('adoptAlt');
      const noMedia = user('no-media', ['catalog.edit', 'ai.use']);
      expect(isHttpError(await outcome(() => run(event(noMedia, 'POST'))), 403)).toBe(true);
      expect(isHttpError(await outcome(() => run(event(aiOff(writer), 'POST'))), 404)).toBe(true);
      expect(passes(await outcome(() => run(event(writer, 'POST'))))).toBe(true);
    });

    it('clears the mark of an outdated translation for who may edit, also with the module off', async () => {
      const { run } = named('keepTranslation');
      expect(passes(await outcome(() => run(event(writer, 'POST'))))).toBe(true);
      expect(passes(await outcome(() => run(event(aiOff(writer), 'POST'))))).toBe(true);
    });

    it('takes the permission to publish to confirm a review, also with the module off', async () => {
      const { run } = named('review');
      const publisher = user('publisher', ['catalog.edit', 'catalog.publish']);
      expect(isHttpError(await outcome(() => run(event(writer, 'POST'))), 403)).toBe(true);
      expect(passes(await outcome(() => run(event(publisher, 'POST'))))).toBe(true);
      expect(passes(await outcome(() => run(event(aiOff(publisher), 'POST'))))).toBe(true);
    });

    it('takes no verification of AI text while the ai module is off', async () => {
      const { run } = named('verify');
      expect(isHttpError(await outcome(() => run(event(aiOff(writer), 'POST'))), 404)).toBe(true);
      expect(passes(await outcome(() => run(event(writer, 'POST'))))).toBe(true);
    });
  });

  it.each(handlers)('sends anonymous requests to the login page: $name', async (h) => {
    const result = await outcome(() => h.run(event(null, h.method)));
    expect(isRedirect(result) && result.location === '/login').toBe(true);
  });
});
