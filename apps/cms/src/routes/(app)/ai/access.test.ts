// Chapter 28, "AI": the providers, their keys, the limit and the call records are for admins,
// and — chapter 4, "模块开关" — nothing answers while the module is off. Every load and action
// of the module's pages is called as each kind of account; all are turned away before
// anything touches the database (docs/adr/0074).
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { adminMenu } from '#lib/server/menu.ts';
import { registry } from '#lib/server/modules.ts';
import { AI_MANAGE, AI_USE } from '#lib/server/modules/ai/settings.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import { load as layoutLoad } from './+layout.server.ts';
import { actions as providerActions, load as providersLoad } from './+page.server.ts';
import { actions as usageActions, load as usageLoad } from './usage/+page.server.ts';

const admin = testUser('admin', []);
const editor = defaultEditor();
const outsider = testUser('outsider', ['posts.edit', 'site.manage', 'insights.manage']);
const off = new Set(['ai']);

type Handler = (event: never) => unknown;

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/ai');
  const body = new FormData();
  body.set('id', '00000000-0000-4000-8000-00000000abcd');
  return {
    url,
    params: {},
    locals: { user, sessionId: null },
    request: new Request(url, method === 'POST' ? { method, body } : { method }),
    getClientAddress: () => '127.0.0.1',
    depends: () => {},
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

const all = [
  { name: 'layout', method: 'GET', run: layoutLoad as Handler },
  { name: 'providers', method: 'GET', run: providersLoad as Handler },
  ...Object.entries(providerActions).map(([name, run]) => ({
    name: `providers ?/${name}`,
    method: 'POST',
    run: run as Handler,
  })),
  { name: 'usage', method: 'GET', run: usageLoad as Handler },
  ...Object.entries(usageActions).map(([name, run]) => ({
    name: `usage ?/${name}`,
    method: 'POST',
    run: run as Handler,
  })),
];

describe('ai access', () => {
  it('covers every page and every action', () => {
    expect(all.map((h) => h.name)).toEqual([
      'layout',
      'providers',
      'providers ?/save',
      'providers ?/remove',
      'providers ?/test',
      'providers ?/defaults',
      // "从引用监测带入" and "重新带入".
      'providers ?/import',
      'providers ?/reimport',
      'usage',
      'usage ?/limit',
    ]);
  });

  it('gives the editor role the use of AI and not its settings', () => {
    expect(can(editor, AI_USE)).toBe(true);
    expect(can(editor, AI_MANAGE)).toBe(false);
    expect(can(admin, AI_MANAGE)).toBe(true);
  });

  it('puts one entry in the menu, after the dashboards, for admins only', () => {
    const hrefs = (user: AuthUser) => adminMenu(user, registry.all()).map((item) => item.href);
    expect(hrefs(admin).indexOf('/ai')).toBe(hrefs(admin).indexOf('/insights') + 1);
    expect(hrefs(testUser('keeper', [AI_MANAGE]))).toEqual(['/ai']);
    // Using AI opens no page of its own: it shows where content is edited.
    expect(hrefs(editor)).not.toContain('/ai');
    expect(hrefs(testUser('writer', [AI_USE]))).toEqual([]);
    expect(hrefs(outsider)).not.toContain('/ai');
    expect(hrefs({ ...admin, inactiveModules: off })).not.toContain('/ai');
  });

  it('lets the admin past the permission check', async () => {
    expect(await layoutLoad(event(admin))).toEqual({});
    for (const { run, method } of all.slice(1)) {
      // Let in, they read the database, which is not there in this test: any error but a
      // refusal.
      const result = await outcome(() => run(event(admin, method)));
      expect(result).toBeInstanceOf(Error);
      expect(isHttpError(result)).toBe(false);
      expect(isRedirect(result)).toBe(false);
    }
  });

  it.each(all)('refuses editors, who may only use AI: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(editor, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(all)('refuses accounts without the permission: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(outsider, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each(all)('sends anonymous requests to the login page: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(null, method)));
    expect(isRedirect(result) && result.location === '/login').toBe(true);
  });

  it.each(all)(
    'answers 404 to everyone while the module is off: $name',
    async ({ run, method }) => {
      for (const user of [admin, editor, testUser('keeper', [AI_USE, AI_MANAGE])]) {
        const result = await outcome(() => run(event({ ...user, inactiveModules: off }, method)));
        expect(isHttpError(result, 404), user.role.key).toBe(true);
      }
    },
  );
});
