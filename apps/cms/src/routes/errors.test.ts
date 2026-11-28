import { isHttpError } from '@sveltejs/kit';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';

// The error pages read the status, the error and the layout data from `page`.
const page = vi.hoisted(() => ({
  status: 200,
  error: null as { message: string } | null,
  data: {} as Record<string, unknown>,
}));
vi.mock('$app/state', () => ({ page }));

const { default: RootError } = await import('./+error.svelte');
const { default: AdminError } = await import('./(app)/+error.svelte');
const catchAll = await import('./(app)/[...rest]/+page.server.ts');

function show(status: number, message: string, data: Record<string, unknown> = {}): void {
  page.status = status;
  page.error = { message };
  page.data = data;
}

describe('admin error pages', () => {
  beforeEach(() => show(200, ''));

  it('answers an unknown admin address with a 404 inside the admin shell', () => {
    let thrown: unknown;
    try {
      (catchAll.load as () => never)();
    } catch (error) {
      thrown = error;
    }
    expect(isHttpError(thrown, 404)).toBe(true);
  });

  it('says why a page is refused, with a way back home', () => {
    show(403, m.forbidden());
    const { body, head } = render(AdminError);
    expect(body).toContain(m.error_page_forbidden_title());
    expect(body).toContain(m.error_page_forbidden_text());
    expect(body).toContain(m.error_page_status({ status: 403 }));
    expect(body).toContain('href="/"');
    expect(head).toContain(`<title>${m.error_page_forbidden_title()} · ${m.app_name()}</title>`);
  });

  it('keeps the details of a server error to the server log', () => {
    show(500, 'connect ECONNREFUSED 10.0.0.5:5432');
    const { body } = render(AdminError);
    expect(body).toContain(m.error_page_server_title());
    expect(body).not.toContain('ECONNREFUSED');
  });

  it('offers the login page when nobody is logged in, the home page otherwise', () => {
    show(500, 'Internal Error', { signedIn: false });
    const anonymous = render(RootError).body;
    expect(anonymous).toContain('href="/login"');
    expect(anonymous).toContain(m.error_page_login());
    expect(anonymous).not.toContain('Internal Error');

    show(404, 'Not Found', { signedIn: true });
    const signedIn = render(RootError).body;
    expect(signedIn).toContain(m.error_page_not_found_title());
    expect(signedIn).toContain('href="/"');
    expect(signedIn).not.toContain('href="/login"');
  });
});
