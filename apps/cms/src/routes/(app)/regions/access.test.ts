// Chapter 12: editors cannot reach regions and offices, in the UI or through the API (the form
// actions are the only way to change them; the Delivery API only reads, the Management API has
// nothing about them). Every page load and action is called as an editor, as an account
// without the permission and without a session, and — chapter 3, "模块开关" — as an admin while
// the module is switched off: all are turned away before anything touches the database.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { OPERATIONS } from '#lib/server/delivery/operations.ts';
import { MANAGE_OPERATIONS } from '#lib/server/manage/operations.ts';
import { PICKER_PERMISSIONS } from '#lib/server/media-actions.ts';
import { registry } from '#lib/server/modules.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import * as layout from './+layout.server.ts';
import * as list from './+page.server.ts';
import * as region from './[id]/+page.server.ts';
import * as newRegion from './new/+page.server.ts';
import * as office from './offices/[id]/+page.server.ts';
import * as newOffice from './offices/new/+page.server.ts';
import * as relationTypes from './relation-types/+page.server.ts';

const editor = defaultEditor();
const outsider = testUser('outsider', ['pages.edit', 'site.manage', 'tracking.manage']);
const off = new Set(['regions']);
const ID = '0b0e7a3e-6f0c-4f0e-9a43-2f6f2f1f6a01';

type Handler = (event: never) => unknown;
type Route = { load?: unknown; actions?: Record<string, unknown> };

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/regions');
  const body = new FormData();
  body.set('name.en', 'Europe');
  body.set('regionId', ID);
  return {
    url,
    params: { id: ID },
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

const routes: [string, Route][] = [
  ['layout', layout],
  ['/regions', list],
  ['/regions/new', newRegion],
  ['/regions/[id]', region],
  ['/regions/offices/new', newOffice],
  ['/regions/offices/[id]', office],
  ['/regions/relation-types', relationTypes],
];
const handlers = routes.flatMap(([path, route]) => [
  ...(route.load ? [{ name: `${path} load`, method: 'GET', run: route.load as Handler }] : []),
  ...Object.entries(route.actions ?? {}).map(([name, run]) => ({
    name: `${path} ?/${name}`,
    method: 'POST',
    run: run as Handler,
  })),
]);

describe('regions access', () => {
  it('covers every page and action', () => {
    expect(handlers.map((h) => h.name)).toEqual([
      'layout load',
      '/regions load',
      '/regions/new load',
      '/regions/new ?/default',
      '/regions/[id] load',
      '/regions/[id] ?/update',
      '/regions/[id] ?/delete',
      '/regions/offices/new load',
      '/regions/offices/new ?/default',
      '/regions/offices/[id] load',
      '/regions/offices/[id] ?/update',
      '/regions/offices/[id] ?/delete',
      '/regions/relation-types load',
      '/regions/relation-types ?/default',
    ]);
  });

  it('is a settings permission: the default editor role does not hold it', () => {
    expect(REGIONS_PERMISSION).toBe('regions.manage');
    expect(can(editor, REGIONS_PERMISSION)).toBe(false);
    expect(registry.get('regions')?.permissions).toEqual([
      { name: 'regions.manage', kind: 'settings' },
    ]);
    expect(registry.editorPermissions(['regions'])).toEqual([]);
    // Choosing an office's logo uses the media picker.
    expect(PICKER_PERMISSIONS).toContain(REGIONS_PERMISSION);
  });

  it('is not in the editor’s menu, and in nobody’s while the module is off', () => {
    const menu = (user: AuthUser) =>
      registry
        .all()
        .flatMap((m) => m.menu ?? [])
        .filter((item) => can(user, item.permission))
        .map((item) => item.href);
    const admin = testUser('admin', []);
    expect(menu(editor)).not.toContain('/regions');
    expect(menu(admin)).toContain('/regions');
    expect(menu({ ...admin, inactiveModules: off })).not.toContain('/regions');
  });

  it('is read-only in the Delivery API and absent from the Management API', () => {
    expect(
      OPERATIONS.filter((o) => o.module === 'regions').map((o) => `${o.method} ${o.path}`),
    ).toEqual(['GET /regions']);
    expect(MANAGE_OPERATIONS.filter((o) => o.path.includes('region'))).toEqual([]);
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
        testUser('manager', [REGIONS_PERMISSION]),
      ]) {
        const result = await outcome(() => run(event({ ...user, inactiveModules: off }, method)));
        expect(isHttpError(result, 404), user.role.key).toBe(true);
      }
    },
  );
});
