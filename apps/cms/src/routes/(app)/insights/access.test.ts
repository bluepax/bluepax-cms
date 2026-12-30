// Chapter 28, "看板": whoever may view the dashboards sees every panel, the settings are for
// admins, and — chapter 4, "模块开关" — nothing answers while the module is off. Every load and
// action of the module's pages is called as each kind of account; all are turned away before
// anything touches the database (docs/adr/0055).
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { adminMenu } from '#lib/server/menu.ts';
import { registry } from '#lib/server/modules.ts';
import { INSIGHTS_MANAGE, INSIGHTS_VIEW } from '#lib/server/modules/insights/settings.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import { load as layoutLoad } from './+layout.server.ts';
import { actions as seoActions, load as seoLoad } from './+page.server.ts';
import { actions as geoActions, load as geoLoad } from './geo/+page.server.ts';
import { actions as promptActions, load as promptLoad } from './geo/prompts/[id]/+page.server.ts';
import { actions as promptsActions, load as promptsLoad } from './geo/prompts/+page.server.ts';
import { load as visitsLoad } from './geo/visits/+page.server.ts';
import { GET as scanState } from './scan-state/+server.ts';
import { actions as settingsActions, load as settingsLoad } from './settings/+page.server.ts';
import { GET as googleCallback } from './settings/google/callback/+server.ts';

const admin = testUser('admin', []);
const editor = defaultEditor();
const outsider = testUser('outsider', ['pages.edit', 'seo.edit', 'site.manage']);
const off = new Set(['insights']);

type Handler = (event: never) => unknown;

function event(user: AuthUser | null, method = 'GET') {
  const url = new URL('http://cms.test/insights?days=7');
  const body = new FormData();
  body.set('defaultCountry', 'DE');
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

const viewing = [
  { name: 'layout', method: 'GET', run: layoutLoad as Handler },
  { name: 'SEO tab', method: 'GET', run: seoLoad as Handler },
  { name: 'GEO tab', method: 'GET', run: geoLoad as Handler },
  // "Scan again" of the content panels (docs/adr/0056): for whoever may view.
  { name: 'SEO ?/scan', method: 'POST', run: seoActions.scan as Handler },
  { name: 'GEO ?/scan', method: 'POST', run: geoActions.scan as Handler },
  // What a content panel asks while a scan runs (docs/adr/0062).
  { name: 'scan state', method: 'GET', run: scanState as Handler },
  // The question library of citation monitoring (docs/adr/0060): kept by whoever may view.
  { name: 'GEO prompts', method: 'GET', run: promptsLoad as Handler },
  { name: 'GEO prompt', method: 'GET', run: promptLoad as Handler },
  ...Object.entries({ ...promptsActions, ...promptActions }).map(([name, run]) => ({
    name: `GEO prompts ?/${name}`,
    method: 'POST',
    run: run as Handler,
  })),
];
const managing = [
  { name: 'settings tab', method: 'GET', run: settingsLoad as Handler },
  // The crawler visits one by one carry addresses (docs/adr/0057): for admins.
  { name: 'GEO visits', method: 'GET', run: visitsLoad as Handler },
  ...Object.entries(settingsActions).map(([name, run]) => ({
    name: `settings ?/${name}`,
    method: 'POST',
    run: run as Handler,
  })),
  { name: 'Google callback', method: 'GET', run: googleCallback as Handler },
];
const all = [...viewing, ...managing];

describe('insights access', () => {
  it('covers every page and every action', () => {
    expect(all.map((h) => h.name)).toEqual([
      'layout',
      'SEO tab',
      'GEO tab',
      'SEO ?/scan',
      'GEO ?/scan',
      'scan state',
      'GEO prompts',
      'GEO prompt',
      'GEO prompts ?/add',
      'GEO prompts ?/edit',
      'GEO prompts ?/toggle',
      'GEO prompts ?/remove',
      'settings tab',
      'GEO visits',
      // The Google authorization (docs/adr/0064) and Search Console (docs/adr/0058).
      'settings ?/googleClientSave',
      'settings ?/googleClientRemove',
      'settings ?/googleConnect',
      'settings ?/googleDisconnect',
      'settings ?/gscTest',
      'settings ?/gscProperty',
      'settings ?/gscSync',
      'settings ?/gscBackfill',
      // GA4 and the added AI referral sources (docs/adr/0059).
      'settings ?/ga4Property',
      'settings ?/ga4Test',
      'settings ?/ga4Sync',
      'settings ?/ga4Backfill',
      'settings ?/ga4Remove',
      'settings ?/aiSources',
      // The monitoring engines, the frequency, the limit and "monitor now" (docs/adr/0060).
      'settings ?/geoEngineSave',
      'settings ?/geoEngineTest',
      'settings ?/geoEngineRemove',
      'settings ?/geoMonitoring',
      'settings ?/geoCompetitors',
      'settings ?/geoRun',
      'settings ?/save',
      // Where Google sends the browser back to: the same permission as the settings.
      'Google callback',
    ]);
  });

  it('gives the editor role the dashboards and not their settings', () => {
    expect(can(editor, INSIGHTS_VIEW)).toBe(true);
    expect(can(editor, INSIGHTS_MANAGE)).toBe(false);
    expect(can(admin, INSIGHTS_MANAGE)).toBe(true);
  });

  it('puts one entry in the menu, after SEO, for those who may view', () => {
    const hrefs = (user: AuthUser) => adminMenu(user, registry.all()).map((item) => item.href);
    expect(hrefs(editor).slice(-3)).toEqual(['/seo', '/insights', '/ai/writing']);
    expect(hrefs(admin).indexOf('/insights')).toBe(hrefs(admin).indexOf('/seo') + 1);
    expect(hrefs(testUser('viewer', [INSIGHTS_VIEW]))).toEqual(['/insights']);
    // The settings permission alone opens nothing: the settings are a tab of the dashboards.
    expect(hrefs(testUser('odd', [INSIGHTS_MANAGE]))).toEqual([]);
    expect(hrefs(outsider)).not.toContain('/insights');
    expect(hrefs({ ...admin, inactiveModules: off })).not.toContain('/insights');
    expect(hrefs({ ...editor, inactiveModules: off })).not.toContain('/insights');
  });

  it('tells the layout whether to show the settings tab, and which range was asked for', async () => {
    expect(await layoutLoad(event(editor))).toEqual({
      canManage: false,
      days: 7,
      ranges: [7, 28, 90],
      defaultRange: 28,
    });
    expect(await layoutLoad(event(admin))).toMatchObject({ canManage: true });
  });

  it.each(viewing.slice(1))(
    'lets the editor past the permission check: $name',
    async ({ run, method }) => {
      // Let in, they read the database, which is not there in this test: any error but a
      // refusal.
      const result = await outcome(() => run(event(editor, method)));
      expect(result).toBeInstanceOf(Error);
      expect(isHttpError(result)).toBe(false);
      expect(isRedirect(result)).toBe(false);
    },
  );

  it.each(managing)('refuses editors: $name', async ({ run, method }) => {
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
      for (const user of [admin, editor, testUser('analyst', [INSIGHTS_VIEW, INSIGHTS_MANAGE])]) {
        const result = await outcome(() => run(event({ ...user, inactiveModules: off }, method)));
        expect(isHttpError(result, 404), user.role.key).toBe(true);
      }
    },
  );
});
