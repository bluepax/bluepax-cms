// Chapter 28: editors cannot reach robots, the list of crawlers and the site verification tags, in the UI or through
// the API (docs/adr/0023). Every load and form action of the SEO area is called as an editor,
// as an account without the module and without a session: the admin-only pages answer 403 to
// editors, everything answers 403 without `seo.edit` and sends anonymous requests to the login
// page, all before touching the database.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { SEO_EDIT, SEO_MANAGE } from '#lib/server/seo-actions.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import { load as layoutLoad } from './+layout.server.ts';
import { load as overviewLoad } from './+page.server.ts';
import { load as crawlersLoad, actions as crawlersActions } from './crawlers/+page.server.ts';
import {
  load as crawlerEditLoad,
  actions as crawlerEditActions,
} from './crawlers/[id]/+page.server.ts';
import {
  load as crawlerNewLoad,
  actions as crawlerNewActions,
} from './crawlers/new/+page.server.ts';
import { load as defaultsLoad, actions as defaultsActions } from './defaults/+page.server.ts';
import { load as filesLoad } from './llms/+page.server.ts';
import { load as notFoundLoad } from './not-found/+page.server.ts';
import { load as redirectsLoad, actions as redirectsActions } from './redirects/+page.server.ts';
import { load as editLoad, actions as editActions } from './redirects/[id]/+page.server.ts';
import { GET as exportCsv } from './redirects/export/+server.ts';
import { load as newLoad, actions as newActions } from './redirects/new/+page.server.ts';
import { load as robotsLoad, actions as robotsActions } from './robots/+page.server.ts';
import {
  load as verificationLoad,
  actions as verificationActions,
} from './verification/+page.server.ts';

const editor = defaultEditor();
const outsider = testUser('outsider', ['pages.edit']);

type Handler = (event: never) => unknown;

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/seo/redirects?status=301');
  const body = new FormData();
  body.set('id', '00000000-0000-4000-8000-000000000003');
  return {
    url,
    params: { id: '00000000-0000-4000-8000-000000000004' },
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

const posts = (prefix: string, actions: Record<string, unknown>) =>
  Object.entries(actions).map(([name, run]) => ({
    name: `${prefix} ?/${name}`,
    method: 'POST',
    run: run as Handler,
  }));

/** Admin only: robots, the list of crawlers and the verification tags. */
const adminOnly = [
  { name: 'robots load', method: 'GET', run: robotsLoad as Handler },
  ...posts('robots', robotsActions),
  { name: 'crawlers load', method: 'GET', run: crawlersLoad as Handler },
  ...posts('crawlers', crawlersActions),
  { name: 'crawlers/new load', method: 'GET', run: crawlerNewLoad as Handler },
  ...posts('crawlers/new', crawlerNewActions),
  { name: 'crawlers/[id] load', method: 'GET', run: crawlerEditLoad as Handler },
  ...posts('crawlers/[id]', crawlerEditActions),
  { name: 'verification load', method: 'GET', run: verificationLoad as Handler },
  ...posts('verification', verificationActions),
];

/** Editors' work: everything else. */
const editorWork = [
  { name: 'layout load', method: 'GET', run: layoutLoad as Handler },
  { name: 'overview load', method: 'GET', run: overviewLoad as Handler },
  { name: 'redirects load', method: 'GET', run: redirectsLoad as Handler },
  ...posts('redirects', redirectsActions),
  { name: 'redirects/new load', method: 'GET', run: newLoad as Handler },
  ...posts('redirects/new', newActions),
  { name: 'redirects/[id] load', method: 'GET', run: editLoad as Handler },
  ...posts('redirects/[id]', editActions),
  { name: 'redirects/export GET', method: 'GET', run: exportCsv as Handler },
  { name: 'not-found load', method: 'GET', run: notFoundLoad as Handler },
  { name: 'defaults load', method: 'GET', run: defaultsLoad as Handler },
  ...posts('defaults', defaultsActions),
  { name: 'llms load', method: 'GET', run: filesLoad as Handler },
];

describe('seo area access', () => {
  it('covers every page, form and download', () => {
    expect(adminOnly.map((h) => h.name)).toEqual([
      'robots load',
      'robots ?/robots',
      'crawlers load',
      'crawlers ?/save',
      'crawlers ?/refresh',
      'crawlers/new load',
      'crawlers/new ?/save',
      'crawlers/[id] load',
      'crawlers/[id] ?/save',
      'crawlers/[id] ?/delete',
      'verification load',
      'verification ?/verification',
    ]);
    expect(editorWork.map((h) => h.name)).toEqual([
      'layout load',
      'overview load',
      'redirects load',
      'redirects ?/import',
      'redirects ?/delete',
      'redirects/new load',
      'redirects/new ?/save',
      'redirects/[id] load',
      'redirects/[id] ?/save',
      'redirects/[id] ?/delete',
      'redirects/export GET',
      'not-found load',
      'defaults load',
      'defaults ?/defaults',
      'defaults ?/lists',
      'llms load',
    ]);
  });

  it('gives the default editor role seo.edit but not seo.manage', () => {
    expect(can(editor, SEO_EDIT)).toBe(true);
    expect(can(editor, SEO_MANAGE)).toBe(false);
  });

  it('hides the admin-only tabs from editors', async () => {
    expect(await layoutLoad(event(editor) as never)).toEqual({ canManage: false });
    const admin = testUser('admin', [SEO_EDIT, SEO_MANAGE]);
    expect(await layoutLoad(event(admin) as never)).toEqual({ canManage: true });
  });

  it.each(adminOnly)('refuses editors: $name', async ({ run, method }) => {
    const result = await outcome(() => run(event(editor, method)));
    expect(isHttpError(result, 403)).toBe(true);
  });

  it.each([...adminOnly, ...editorWork])(
    'refuses accounts without the module: $name',
    async ({ run, method }) => {
      const result = await outcome(() => run(event(outsider, method)));
      expect(isHttpError(result, 403)).toBe(true);
    },
  );

  it.each([...adminOnly, ...editorWork])(
    'sends anonymous requests to the login page: $name',
    async ({ run, method }) => {
      const result = await outcome(() => run(event(null, method)));
      expect(isRedirect(result) && result.location === '/login').toBe(true);
    },
  );
});
