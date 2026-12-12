// Chapter 3 and 12: editors use the media library but not the storage settings, in the UI and
// through the API. Every media page load, form action and endpoint is called as a user who
// lacks the permission and must answer 403 before it touches the database; without a session
// they redirect to the login page.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';

/** The default editor role: content actions of the media module, no storage settings. */
const editor = defaultEditor();
/** A custom role without any permission that edits records with media. */
const writer = testUser('writer', ['posts.publish']);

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
  const url = new URL('http://cms.test/media');
  const body = new FormData();
  body.set('id', '00000000-0000-4000-8000-000000000003');
  body.set('file', new File([new Uint8Array([1, 2, 3])], 'a.png'));
  return {
    url,
    params: { id: '00000000-0000-4000-8000-000000000004' },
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
const storage = handlers.filter((h) => h.file.startsWith('./storage/'));

describe('media access', () => {
  it('covers every media page, action and endpoint', () => {
    expect(Object.keys(modules).sort()).toEqual([
      './+page.server.ts',
      './[id]/+page.server.ts',
      './picker/+server.ts',
      './processing/+server.ts',
      './storage/+page.server.ts',
      './storage/checks/[id]/+page.server.ts',
    ]);
    expect(handlers.filter((h) => h.method === 'POST').length).toBe(19);
    expect(storage.map((h) => h.name)).toEqual([
      './storage/+page.server.ts load',
      './storage/+page.server.ts ?/save',
      './storage/+page.server.ts ?/r2Save',
      './storage/+page.server.ts ?/r2Test',
      './storage/+page.server.ts ?/r2Remove',
      './storage/+page.server.ts ?/mirrorEnable',
      './storage/+page.server.ts ?/mirrorDisable',
      './storage/+page.server.ts ?/originR2',
      './storage/+page.server.ts ?/originLocal',
      './storage/+page.server.ts ?/verifyStart',
      './storage/+page.server.ts ?/checkStart',
      './storage/+page.server.ts ?/mirrorRetry',
      './storage/checks/[id]/+page.server.ts load',
    ]);
  });

  it.each(handlers)('refuses users without a media permission: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(writer, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(storage)('refuses editors the storage settings: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(editor, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(handlers)(
    'sends anonymous requests to the login page: $name',
    async ({ run, method }) => {
      const result = await outcome(() => run(event(null, method)));
      expect(isRedirect(result) && result.location === '/login').toBe(true);
    },
  );
});
