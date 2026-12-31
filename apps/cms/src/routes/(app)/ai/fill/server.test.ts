// "Translate with AI" of names (chapter 14, "名称的翻译"; chapter 28, "AI"; docs/adr/0080):
// the endpoint behind the button turns everyone away who may not use AI or may not save that
// kind of form, and anything that is not JSON from the admin's own pages — before it looks at
// the database or calls a model.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { AI_FILL_KINDS } from '#lib/ai-fill.ts';
import { fillPermission } from '#lib/server/modules/ai/fill.ts';
import { AI_USE } from '#lib/server/modules/ai/settings.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { testUser } from '#lib/server/testing.ts';
import { POST } from './+server.ts';

const admin = testUser('admin', []);
const good = { kind: 'regions', from: 'en', to: 'de', fields: [{ text: 'North', max: 100 }] };

function event(
  user: AuthUser | null,
  body: unknown = good,
  headers: Record<string, string> = { 'content-type': 'application/json' },
) {
  const url = new URL('http://cms.test/ai/fill');
  return {
    url,
    locals: { user, sessionId: null },
    request: new Request(url, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  } as never;
}

async function status(run: () => unknown): Promise<unknown> {
  try {
    await run();
    return 'allowed';
  } catch (error) {
    if (isRedirect(error)) return `redirect ${error.location}`;
    if (isHttpError(error)) return error.status;
    // Let in, it reads the database, which is not there in this test.
    return 'allowed';
  }
}

describe('POST /ai/fill', () => {
  it('sends who is not signed in to the login page', async () => {
    expect(await status(() => POST(event(null)))).toBe('redirect /login');
  });

  it('is not there while the module is off', async () => {
    const off = { ...admin, inactiveModules: new Set(['ai']) };
    expect(await status(() => POST(event(off)))).toBe(404);
  });

  it('refuses who may not use AI, whatever else they may do', async () => {
    const keeper = testUser('keeper', ['regions.manage', 'site.manage', 'ai.manage']);
    expect(await status(() => POST(event(keeper)))).toBe(403);
  });

  it.each(AI_FILL_KINDS)(
    'takes the permission that saves the form next to ai.use: %s',
    async (kind) => {
      const body = { ...good, kind };
      const without = testUser('writer', [AI_USE]);
      const withIt = testUser('writer', [AI_USE, fillPermission(kind)]);
      expect(await status(() => POST(event(without, body)))).toBe(403);
      expect(await status(() => POST(event(withIt, body)))).toBe('allowed');
    },
  );

  it('counts a permission of a module that is off as missing', async () => {
    const user = {
      ...testUser('writer', [AI_USE, 'regions.manage']),
      inactiveModules: new Set(['regions']),
    };
    expect(await status(() => POST(event(user)))).toBe(403);
  });

  it('accepts only JSON', async () => {
    expect(await status(() => POST(event(admin, good, { 'content-type': 'text/plain' })))).toBe(
      403,
    );
    expect(await status(() => POST(event(admin, good, {})))).toBe(403);
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    expect(await status(() => POST(event(admin, 'kind=regions', form)))).toBe(403);
  });

  it('accepts no request from another site', async () => {
    const headers = (origin: string) => ({ 'content-type': 'application/json', origin });
    expect(await status(() => POST(event(admin, good, headers('https://elsewhere.example'))))).toBe(
      403,
    );
    expect(await status(() => POST(event(admin, good, headers('http://cms.test'))))).toBe(
      'allowed',
    );
  });

  it.each([
    ['no JSON', '{'],
    ['an unknown kind of form', { ...good, kind: 'post' }],
    ['no fields', { ...good, fields: [] }],
    ['an empty text', { ...good, fields: [{ text: ' ' }] }],
  ])('answers 400 to %s', async (_name, body) => {
    expect(await status(() => POST(event(admin, body)))).toBe(400);
  });
});
