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
import { actions as factActions, load as factsLoad } from './facts/+page.server.ts';
import { actions as promptActions, load as promptsLoad } from './prompts/+page.server.ts';
import {
  actions as translationActions,
  load as translationsLoad,
} from './translations/+page.server.ts';
import { actions as usageActions, load as usageLoad } from './usage/+page.server.ts';
import { actions as writingActions, load as writingLoad } from './writing/+page.server.ts';
import { actions as briefActions, load as briefLoad } from './writing/[id]/+page.server.ts';

const admin = testUser('admin', []);
const editor = defaultEditor();
const outsider = testUser('outsider', ['posts.edit', 'site.manage', 'insights.manage']);
const off = new Set(['ai']);

type Handler = (event: never) => unknown;

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/ai');
  const body = new FormData();
  body.set('id', '00000000-0000-4000-8000-00000000abcd');
  // The prompts page answers 404 for a template that does not exist: name one that does.
  body.set('key', 'outline');
  return {
    url,
    params: { id: '00000000-0000-4000-8000-00000000abcd' },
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

const actionsOf = (page: string, actions: Record<string, unknown>) =>
  Object.entries(actions).map(([name, run]) => ({
    name: `${page} ?/${name}`,
    method: 'POST',
    run: run as Handler,
  }));

// For admins only (`ai.manage`): the providers, the usage and the prompt templates.
const managed = [
  { name: 'providers', method: 'GET', run: providersLoad as Handler },
  ...actionsOf('providers', providerActions),
  { name: 'usage', method: 'GET', run: usageLoad as Handler },
  ...actionsOf('usage', usageActions),
  { name: 'prompts', method: 'GET', run: promptsLoad as Handler },
  ...actionsOf('prompts', promptActions),
];
// For whoever may use AI (`ai.use`): writing (docs/adr/0076), the translation records
// (docs/adr/0078) and the brand fact library (docs/adr/0075).
const used = [
  { name: 'writing', method: 'GET', run: writingLoad as Handler },
  ...actionsOf('writing', writingActions),
  { name: 'brief', method: 'GET', run: briefLoad as Handler },
  ...actionsOf('brief', briefActions),
  { name: 'facts', method: 'GET', run: factsLoad as Handler },
  ...actionsOf('facts', factActions),
  { name: 'translations', method: 'GET', run: translationsLoad as Handler },
  ...actionsOf('translations', translationActions),
];
/** Asking for a draft makes a post: it also takes the permission to edit posts. */
const drafting = used.filter((h) => h.name === 'brief ?/generate');
const layout = { name: 'layout', method: 'GET', run: layoutLoad as Handler };
const all = [layout, ...managed, ...used];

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
      'prompts',
      'prompts ?/options',
      'prompts ?/save',
      'prompts ?/reset',
      'prompts ?/preview',
      'writing',
      'writing ?/create',
      'writing ?/remove',
      'brief',
      'brief ?/save',
      'brief ?/outline',
      'brief ?/generate',
      'brief ?/cancel',
      'brief ?/copy',
      'brief ?/remove',
      'facts',
      'facts ?/save',
      'facts ?/remove',
      'facts ?/move',
      'facts ?/sources',
      'facts ?/terms',
      'translations',
      'translations ?/cancel',
      'translations ?/retry',
      'translations ?/remove',
    ]);
  });

  it('gives the editor role the use of AI and not its settings', () => {
    expect(can(editor, AI_USE)).toBe(true);
    expect(can(editor, AI_MANAGE)).toBe(false);
    expect(can(admin, AI_MANAGE)).toBe(true);
  });

  it('puts one entry in the menu, after the dashboards: writing for who uses AI, the providers for who only manages it', () => {
    const hrefs = (user: AuthUser) => adminMenu(user, registry.all()).map((item) => item.href);
    expect(hrefs(admin).indexOf('/ai/writing')).toBe(hrefs(admin).indexOf('/insights') + 1);
    expect(hrefs(admin)).not.toContain('/ai');
    expect(hrefs(testUser('keeper', [AI_MANAGE]))).toEqual(['/ai']);
    expect(hrefs(testUser('both', [AI_MANAGE, AI_USE]))).toEqual(['/ai/writing']);
    // Who may use AI lands on writing, the first tab (docs/adr/0076).
    expect(hrefs(editor)).toContain('/ai/writing');
    expect(hrefs(editor)).not.toContain('/ai');
    expect(hrefs(testUser('writer', [AI_USE]))).toEqual(['/ai/writing']);
    expect(hrefs(outsider)).not.toContain('/ai');
    expect(hrefs(outsider)).not.toContain('/ai/writing');
    expect(hrefs({ ...admin, inactiveModules: off })).not.toContain('/ai/writing');
    expect(hrefs({ ...editor, inactiveModules: off })).not.toContain('/ai/writing');
  });

  it('tells the tabs what the account may open', async () => {
    expect(await layoutLoad(event(admin))).toEqual({ aiTabs: { manage: true, use: true } });
    expect(await layoutLoad(event(editor))).toEqual({ aiTabs: { manage: false, use: true } });
    expect(await layoutLoad(event(testUser('keeper', [AI_MANAGE])))).toEqual({
      aiTabs: { manage: true, use: false },
    });
  });

  it('lets the admin past every permission check', async () => {
    for (const { run, method } of [...managed, ...used]) {
      // Let in, they read the database, which is not there in this test: any error but a
      // refusal.
      const result = await outcome(() => run(event(admin, method)));
      expect(result).toBeInstanceOf(Error);
      expect(isHttpError(result)).toBe(false);
      expect(isRedirect(result)).toBe(false);
    }
  });

  it.each(drafting)(
    'refuses a draft to who may use AI but not edit posts: $name',
    async ({ run, method }) => {
      expect(drafting).toHaveLength(1);
      const result = await outcome(() => run(event(testUser('reader', [AI_USE]), method)));
      expect(isHttpError(result, 403)).toBe(true);
    },
  );

  it.each(used)(
    'lets editors, who may use AI, write and maintain the facts: $name',
    async ({ run, method }) => {
      const result = await outcome(() => run(event(editor, method)));
      expect(result).toBeInstanceOf(Error);
      expect(isHttpError(result)).toBe(false);
      expect(isRedirect(result)).toBe(false);
    },
  );

  it.each(managed)('refuses editors, who may only use AI: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(editor, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  // Review D3 (docs/adr/0081): the engines' keys belong to the dashboards' settings, so
  // bringing one over takes the permission to manage those as well.
  it.each(managed.filter((h) => /\?\/(re)?import$/.test(h.name)))(
    'refuses the import to who manages AI but not the dashboards: $name',
    async ({ run, method }) => {
      const result = await outcome(() => run(event(testUser('keeper', [AI_MANAGE]), method)));
      expect(isHttpError(result, 403)).toBe(true);
      const both = testUser('both', [AI_MANAGE, 'insights.manage']);
      const allowed = await outcome(() => run(event(both, method)));
      expect(isHttpError(allowed)).toBe(false);
    },
  );

  it.each(used)('refuses who may manage AI but not use it: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(testUser('keeper', [AI_MANAGE]), method)));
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
      for (const user of [
        admin,
        editor,
        outsider,
        testUser('keeper', [AI_USE, AI_MANAGE]),
        testUser('writer', [AI_USE]),
      ]) {
        const result = await outcome(() => run(event({ ...user, inactiveModules: off }, method)));
        expect(isHttpError(result, 404), `${user.role.key}`).toBe(true);
      }
    },
  );
});
