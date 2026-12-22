// Chapter 28: editors cannot reach tracking, in the UI or through the API (the form action is
// the only way to change it; neither the Delivery nor the Management API writes it). The page
// load and the action are called as an editor, as an account without the permission and
// without a session, and — chapter 4, "模块开关" — as an admin while the module is switched off:
// all of them are turned away before anything touches the database.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { MANAGE_OPERATIONS } from '#lib/server/manage/operations.ts';
import { registry } from '#lib/server/modules.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { TRACKING_PERMISSION } from '#lib/server/modules/tracking/settings.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import { actions, load } from './+page.server.ts';

const editor = defaultEditor();
const outsider = testUser('outsider', ['pages.edit', 'site.manage']);
const off = new Set(['tracking']);

type Handler = (event: never) => unknown;

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/tracking');
  const body = new FormData();
  body.set('gtmContainerId', 'GTM-ABC1234');
  body.set('headCode', '<script>alert(1)</script>');
  return {
    url,
    params: {},
    locals: { user, sessionId: null },
    request: new Request(url, method === 'POST' ? { method, body } : { method }),
    getClientAddress: () => '127.0.0.1',
  } as never;
}

async function outcome(run: () => unknown): Promise<unknown> {
  try {
    await run();
    return 'allowed';
  } catch (error) {
    return error;
  }
}

const handlers = [
  { name: 'load', method: 'GET', run: load as Handler },
  ...Object.entries(actions).map(([name, run]) => ({
    name: `?/${name}`,
    method: 'POST',
    run: run as Handler,
  })),
];

describe('tracking access', () => {
  it('covers the page and its only action', () => {
    expect(handlers.map((h) => h.name)).toEqual(['load', '?/save']);
  });

  it('is a settings permission: the default editor role does not hold it', () => {
    expect(TRACKING_PERMISSION).toBe('tracking.manage');
    expect(can(editor, TRACKING_PERMISSION)).toBe(false);
    expect(registry.get('tracking')?.permissions).toEqual([
      { name: 'tracking.manage', kind: 'settings' },
    ]);
    expect(registry.editorPermissions(['tracking'])).toEqual([]);
  });

  it('is not in the editor’s menu, and in nobody’s while the module is off', () => {
    const menu = (user: AuthUser) =>
      registry
        .all()
        .flatMap((m) => m.menu ?? [])
        .filter((item) => can(user, item.permission))
        .map((item) => item.href);
    const admin = testUser('admin', []);
    expect(menu(editor)).not.toContain('/tracking');
    expect(menu(admin)).toContain('/tracking');
    expect(menu({ ...admin, inactiveModules: off })).not.toContain('/tracking');
  });

  it('has no Management API operation', () => {
    expect(MANAGE_OPERATIONS.filter((o) => o.path.includes('tracking'))).toEqual([]);
    expect(MANAGE_OPERATIONS.every((o) => o.method === 'GET' || o.path === '/storage/check')).toBe(
      true,
    );
  });

  it.each(handlers)('refuses editors: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(editor, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(handlers)('refuses accounts without the permission: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(outsider, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(handlers)(
    'sends anonymous requests to the login page: $name',
    async ({ run, method }) => {
      const result = await outcome(() => run(event(null, method)));
      expect(isRedirect(result) && result.location === '/login').toBe(true);
    },
  );

  it.each(handlers)(
    'answers 404 to everyone while the module is off: $name',
    async ({ run, method }) => {
      for (const user of [
        testUser('admin', []),
        editor,
        testUser('analyst', [TRACKING_PERMISSION]),
      ]) {
        const result = await outcome(() => run(event({ ...user, inactiveModules: off }, method)));
        expect(isHttpError(result, 404), user.role.key).toBe(true);
      }
    },
  );
});
