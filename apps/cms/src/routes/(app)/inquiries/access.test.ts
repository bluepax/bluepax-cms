// Chapter 28 and chapter 11, "处理与通知" (docs/adr/0044): editors handle inquiries — see, change,
// note, export, delete — but cannot reach the form's definition, the limit, Turnstile or the push
// addresses (docs/adr/0048). Every
// page load, action and the export is called as an editor, as an account without the
// permissions, without a session, and as an admin while the module is switched off.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { MANAGE_OPERATIONS } from '#lib/server/manage/operations.ts';
import { adminMenu } from '#lib/server/menu.ts';
import { registry } from '#lib/server/modules.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import * as layout from './+layout.server.ts';
import * as list from './+page.server.ts';
import * as detail from './[id]/+page.server.ts';
import * as businessTypes from './business-types/+page.server.ts';
import * as exporting from './export/+server.ts';
import * as fields from './fields/+page.server.ts';
import * as editField from './fields/[key]/+page.server.ts';
import * as newField from './fields/new/+page.server.ts';
import * as routing from './routing/+page.server.ts';
import * as editRule from './routing/[id]/+page.server.ts';
import * as newRule from './routing/new/+page.server.ts';
import * as settings from './settings/+page.server.ts';
import * as stats from './stats/+page.server.ts';
import * as webhooks from './webhooks/+page.server.ts';
import * as editWebhook from './webhooks/[id]/+page.server.ts';
import * as newWebhook from './webhooks/new/+page.server.ts';

const editor = defaultEditor();
const outsider = testUser('outsider', ['pages.edit', 'site.manage', 'tracking.manage']);
const off = new Set(['inquiries']);

type Handler = (event: never) => unknown;
type Route = { load?: unknown; actions?: Record<string, unknown> };

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/inquiries');
  return {
    url,
    params: { id: 'x', key: 'x' },
    locals: { user, sessionId: null },
    request: new Request(url, method === 'POST' ? { method, body: new FormData() } : { method }),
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
const status = (result: unknown) =>
  isHttpError(result) ? result.status : isRedirect(result) ? result.location : 'reached';

const collect = (routes: [string, Route][]) =>
  routes.flatMap(([path, route]) => [
    ...(route.load ? [{ name: `${path} load`, method: 'GET', run: route.load as Handler }] : []),
    ...Object.entries(route.actions ?? {}).map(([name, run]) => ({
      name: `${path} ?/${name}`,
      method: 'POST',
      run: run as Handler,
    })),
  ]);
const open = [
  ...collect([
    ['/inquiries', list],
    ['/inquiries/[id]', detail],
    ['/inquiries/stats', stats],
  ]),
  { name: '/inquiries/export GET', method: 'GET', run: exporting.GET as Handler },
];
const closed = collect([
  ['/inquiries/business-types', businessTypes],
  ['/inquiries/fields', fields],
  ['/inquiries/fields/new', newField],
  ['/inquiries/fields/[key]', editField],
  ['/inquiries/routing', routing],
  ['/inquiries/routing/new', newRule],
  ['/inquiries/routing/[id]', editRule],
  ['/inquiries/settings', settings],
  ['/inquiries/webhooks', webhooks],
  ['/inquiries/webhooks/new', newWebhook],
  ['/inquiries/webhooks/[id]', editWebhook],
]);

describe('inquiries access', () => {
  it('covers every page and action', () => {
    expect(open.map((h) => h.name)).toEqual([
      '/inquiries load',
      '/inquiries/[id] load',
      '/inquiries/[id] ?/update',
      '/inquiries/[id] ?/note',
      '/inquiries/[id] ?/delete',
      '/inquiries/stats load',
      '/inquiries/export GET',
    ]);
    expect(closed.map((h) => h.name)).toEqual([
      '/inquiries/business-types load',
      '/inquiries/business-types ?/default',
      '/inquiries/fields load',
      '/inquiries/fields ?/move',
      '/inquiries/fields/new load',
      '/inquiries/fields/new ?/default',
      '/inquiries/fields/[key] load',
      '/inquiries/fields/[key] ?/update',
      '/inquiries/fields/[key] ?/delete',
      '/inquiries/routing load',
      '/inquiries/routing ?/default_rule',
      '/inquiries/routing ?/move',
      '/inquiries/routing/new load',
      '/inquiries/routing/new ?/default',
      '/inquiries/routing/[id] load',
      '/inquiries/routing/[id] ?/rule',
      '/inquiries/routing/[id] ?/delete',
      '/inquiries/settings load',
      '/inquiries/settings ?/form',
      '/inquiries/settings ?/turnstile',
      '/inquiries/webhooks load',
      '/inquiries/webhooks ?/resend',
      '/inquiries/webhooks ?/resendAll',
      '/inquiries/webhooks/new load',
      '/inquiries/webhooks/new ?/create',
      '/inquiries/webhooks/[id] load',
      '/inquiries/webhooks/[id] ?/save',
      '/inquiries/webhooks/[id] ?/delete',
      '/inquiries/webhooks/[id] ?/secret',
      '/inquiries/webhooks/[id] ?/test',
    ]);
  });

  it('gives editors the inquiries but not the form', () => {
    expect(registry.editorPermissions(['inquiries'])).toEqual([
      'inquiries.delete',
      'inquiries.edit',
      'inquiries.export',
      'inquiries.view',
    ]);
    expect(can(editor, 'inquiries.manage')).toBe(false);
    const entry = (user: AuthUser) =>
      adminMenu(user, registry.all()).find((item) => item.label === 'nav_inquiries')?.href;
    expect(entry(editor)).toBe('/inquiries');
    // A role that only looks after the form still gets to it.
    expect(entry(testUser('form', ['inquiries.manage']))).toBe('/inquiries/fields');
    expect(entry({ ...testUser('admin', []), inactiveModules: off })).toBeUndefined();
  });

  it('is read only in the Management API, and only while the module is on', () => {
    // docs/adr/0049: a list and one inquiry, nothing that changes or deletes one.
    const operations = MANAGE_OPERATIONS.filter((o) => o.path.includes('inquir'));
    expect(operations.map((o) => `${o.method} ${o.path}`)).toEqual([
      'GET /inquiries',
      'GET /inquiries/{id}',
    ]);
    for (const operation of operations) {
      expect(operation.scope).toBe('content:read');
      expect(operation.module).toBe('inquiries');
    }
    // Push addresses, deliveries, routing rules and legal entities stay in the admin.
    expect(
      MANAGE_OPERATIONS.filter((o) => /webhook|deliver|routing|entit|push/i.test(o.path)),
    ).toEqual([]);
  });

  it.each(open)('lets an editor reach $name', async ({ run, method }) => {
    // What follows needs a database; getting that far is the point.
    expect(status(await outcome(() => run(event(editor, method))))).toBe('reached');
  });

  it.each(closed)('refuses an editor $name', async ({ run, method }) => {
    expect(status(await outcome(() => run(event(editor, method))))).toBe(403);
  });

  it.each([...open, ...closed])('refuses others $name', async ({ run, method }) => {
    expect(status(await outcome(() => run(event(outsider, method))))).toBe(403);
    expect(status(await outcome(() => run(event(null, method))))).toBe('/login');
    const admin = { ...testUser('admin', []), inactiveModules: off };
    expect(status(await outcome(() => run(event(admin, method))))).toBe(404);
  });

  it('needs a session for the layout', async () => {
    const load = layout.load as Handler;
    expect(status(await outcome(() => load(event(null))))).toBe('/login');
  });
});
