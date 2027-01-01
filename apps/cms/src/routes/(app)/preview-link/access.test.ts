// Chapters 6 and 15 (docs/adr/0012, 0039): whoever may edit a kind of content may ask for its
// preview link, and nobody else. The endpoint is called as a user who lacks the permission of
// the type asked for and must answer 403 before it touches the database.
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { PREVIEW_TYPES } from '#lib/server/modules/api/preview.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { POST } from './+server.ts';

function user(permissions: string[]): AuthUser {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'someone@example.com',
    displayName: 'Someone',
    locale: 'en',
    timeZone: null,
    role: { id: '00000000-0000-4000-8000-000000000002', key: 'custom', name: 'Custom' },
    permissions: new Set(permissions),
    totpEnabled: false,
  };
}

const NEEDS = { page: 'pages.edit', post: 'posts.edit', catalogItem: 'catalog.edit' } as const;

async function outcome(current: AuthUser | null, type: unknown): Promise<unknown> {
  const url = new URL('http://cms.test/preview-link');
  const event = {
    url,
    locals: { user: current, sessionId: null },
    request: new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type, id: '00000000-0000-4000-8000-000000000004', locale: 'en' }),
    }),
  };
  try {
    await POST(event as unknown as Parameters<typeof POST>[0]);
    return 'allowed';
  } catch (error) {
    return error;
  }
}

describe('preview link access', () => {
  it('names a permission for every type the CMS signs', () => {
    expect(Object.keys(NEEDS).sort()).toEqual([...PREVIEW_TYPES].sort());
  });

  it.each(PREVIEW_TYPES)('refuses %s to users who may only edit the other kinds', async (type) => {
    const others = Object.values(NEEDS).filter((permission) => permission !== NEEDS[type]);
    expect(isHttpError(await outcome(user(others), type), 403)).toBe(true);
  });

  it.each(PREVIEW_TYPES)('sends anonymous requests for %s to the login page', async (type) => {
    const result = await outcome(null, type);
    expect(isRedirect(result) && result.location === '/login').toBe(true);
  });

  it('answers 400 for a type it does not know', async () => {
    const all = user(Object.values(NEEDS));
    expect(isHttpError(await outcome(all, 'category'), 400)).toBe(true);
    expect(isHttpError(await outcome(all, undefined), 400)).toBe(true);
  });
});
