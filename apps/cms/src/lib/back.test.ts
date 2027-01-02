import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { afterNavigate } from '$app/navigation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Arrival = Parameters<Parameters<typeof afterNavigate>[0]>[0];
const router = vi.hoisted(() => ({
  arrive: (() => {}) as (arrival: { type: string }) => void,
  leave: () => {},
  goto: vi.fn(),
  page: { error: null as object | null, route: { id: null as string | null } },
  locale: 'en',
}));
vi.mock('$app/navigation', () => ({
  afterNavigate: (callback: (arrival: Arrival) => void) =>
    (router.arrive = callback as typeof router.arrive),
  beforeNavigate: (callback: () => void) => (router.leave = callback),
  goto: router.goto,
}));
vi.mock('$app/state', () => ({ page: router.page }));
vi.mock('#lib/paraglide/runtime.js', () => ({ getLocale: () => router.locale }));
vi.mock('#lib/paraglide/messages.js', () => ({
  m: { app_name: () => 'BluePax CMS', back_previous: () => 'Previous page' },
}));

const { backName, backTarget, findBack, goBack, pageName, trackVisits } = await import('./back.ts');

/** A tab that showed these pages, all of them known, and is on the last one. */
function found(...paths: string[]): string | null {
  const entries = paths.map((path, i) => ({ key: `k${i}`, url: `https://cms.test${path}` }));
  const visits = Object.fromEntries(
    entries.map(({ key }, i) => [key, { name: paths[i]!, locale: 'en' }]),
  );
  return findBack(entries, entries.length - 1, visits)?.href ?? null;
}

describe('findBack', () => {
  it('is the page before, with its filters', () => {
    expect(found('/insights/geo?days=28#panel-x', '/posts/1?locale=en')).toBe(
      '/insights/geo?days=28#panel-x',
    );
    expect(found('/', '/posts?status=draft&page=3', '/posts/1')).toBe('/posts?status=draft&page=3');
  });

  it('is nothing when the page is the first of the tab', () => {
    expect(found('/posts/1')).toBeNull();
    expect(findBack([], -1, {})).toBeNull();
  });

  it('skips the page itself: saved, or in another language', () => {
    expect(found('/posts', '/posts/1', '/posts/1?locale=de', '/posts/1?locale=de&rolledBack')).toBe(
      '/posts',
    );
    expect(found('/posts/1', '/posts/1?locale=de')).toBeNull();
  });

  it('skips the versions of the page, whose own way back is the page', () => {
    expect(found('/posts', '/posts/1', '/posts/1/revisions/7')).toBe('/posts/1');
    expect(found('/posts', '/posts/1', '/posts/1/revisions/7', '/posts/1')).toBe('/posts');
    // Only what is below the page, not what begins alike.
    expect(found('/posts/12', '/posts/1')).toBe('/posts/12');
  });

  it('skips forms for something new', () => {
    expect(found('/posts?q=a', '/posts/new?locale=en', '/posts/1')).toBe('/posts?q=a');
    expect(found('/posts/new', '/posts/1')).toBeNull();
    expect(found('/posts', '/posts/new')).toBe('/posts');
  });

  it('goes back through pages that lead to each other', () => {
    expect(found('/posts', '/posts/1', '/posts/authors/2', '/posts/1')).toBe('/posts/authors/2');
    expect(found('/posts', '/posts/1', '/posts/authors/2')).toBe('/posts/1');
  });

  it('skips errors, and stops at a page it knows nothing about', () => {
    const entries = ['/', '/media', '/posts/1'].map((path, i) => ({
      key: `k${i}`,
      url: `https://cms.test${path}`,
    }));
    const home = { name: 'Home', locale: 'en' };
    expect(findBack(entries, 2, { k0: home, k1: null })?.href).toBe('/');
    expect(findBack(entries, 2, { k0: home })).toBeNull();
    expect(findBack([{ key: 'k0', url: null }, entries[2]!], 1, { k0: home })).toBeNull();
  });
});

describe('names', () => {
  it('leaves the name of the product out', () => {
    expect(pageName('GEO · Insights · BluePax CMS', 'BluePax CMS')).toBe('GEO · Insights');
    expect(pageName('BluePax CMS', 'BluePax CMS')).toBe('');
    expect(pageName(' · BluePax CMS', 'BluePax CMS')).toBe('');
  });

  it('does not show a name of another admin language, nor an empty one', () => {
    const target = (name: string, locale: string) => ({
      key: 'k',
      href: '/',
      visit: { name, locale },
    });
    expect(backName(target('Home', 'en'))).toBe('Home');
    expect(backName(target('首页', 'zh'))).toBe('Previous page');
    expect(backName(target('', 'en'))).toBe('Previous page');
  });
});

describe('in a browser', () => {
  let entries: { key: string; url: string; index: number }[];
  let at: number;
  const traverseTo = vi.fn<(key: string) => object>(() => ({
    committed: Promise.reject(new Error('aborted')),
  }));
  const stored = new Map<string, string>();

  /** Follows a link to a page. */
  function open(path: string, title: string, options: { error?: boolean; route?: string } = {}) {
    if (entries.length > 0) router.leave();
    entries = entries.slice(0, at + 1);
    at = entries.length;
    entries.push({ key: `k${at}`, url: `https://cms.test${path}`, index: at });
    show(title, 'link', options);
  }
  function show(title: string, type: string, options: { error?: boolean; route?: string } = {}) {
    document.title = `${title} · BluePax CMS`;
    router.page.error = options.error ? {} : null;
    router.page.route.id = options.route ?? '/(app)/somewhere';
    router.arrive({ type });
  }
  const click = (init: Partial<MouseEvent> = {}) => {
    const preventDefault = vi.fn();
    const event = { defaultPrevented: false, button: 0, ...init, preventDefault };
    goBack(event as unknown as MouseEvent, '/posts');
    return preventDefault.mock.calls.length > 0;
  };

  beforeEach(() => {
    entries = [];
    at = -1;
    stored.clear();
    traverseTo.mockClear();
    router.goto.mockClear();
    router.locale = 'en';
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
    vi.stubGlobal('window', {
      navigation: {
        entries: () => entries,
        get currentEntry() {
          return entries[at] ?? null;
        },
        traverseTo,
      },
    });
    trackVisits();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('goes to the history entry and takes its name', () => {
    open('/insights/geo', 'GEO · Insights');
    open('/posts/1', 'Post');
    expect(backTarget()).toMatchObject({ key: 'k0', visit: { name: 'GEO · Insights' } });
    expect(click()).toBe(true);
    expect(traverseTo).toHaveBeenCalledWith('k0');
  });

  it('notes the title a page had when it was left', () => {
    open('/posts/1', 'Old title');
    document.title = 'Saved title · BluePax CMS';
    open('/posts/authors/2', 'Author');
    expect(backTarget()?.visit.name).toBe('Saved title');
  });

  it('leaves the click to the browser for a new tab, and without a page to go back to', () => {
    open('/posts/1', 'Post');
    expect(click()).toBe(false);
    open('/posts/2', 'Other');
    for (const key of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
      expect(click({ [key]: true })).toBe(false);
    }
    expect(click({ button: 1 })).toBe(false);
    expect(traverseTo).not.toHaveBeenCalled();
  });

  it('ignores a second click while the browser is on its way', () => {
    open('/', 'Home');
    open('/posts', 'Posts');
    open('/posts/1', 'Post');
    at = 1;
    expect(click()).toBe(true);
    expect(traverseTo).not.toHaveBeenCalled();
  });

  it('goes to the list instead when the page cannot be shown any more', () => {
    open('/catalog', 'Catalog');
    open('/posts/1', 'Post');
    click();
    at = 0;
    show('Error', 'popstate', { error: true });
    expect(router.goto).toHaveBeenCalledWith('/posts', { replaceState: true });
    // The browser's own Back button shows the error, as everywhere.
    router.goto.mockClear();
    show('Error', 'popstate', { error: true });
    expect(router.goto).not.toHaveBeenCalled();
  });

  it('forgets the pages once the login page shows', () => {
    open('/inquiries/1', 'Ada');
    open('/login', 'Log in', { route: '/login' });
    expect(stored.size).toBe(0);
    open('/posts/1', 'Post');
    expect(backTarget()).toBeNull();
  });

  it('opens the address anew when going back shows the login page under it', () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { pathname: '/media', reload });
    show('Log in', 'popstate', { route: '/login' });
    expect(reload).toHaveBeenCalledOnce();
    // Not when the login page is what one went back to, nor after a link that led to it.
    vi.stubGlobal('location', { pathname: '/login', reload });
    show('Log in', 'popstate', { route: '/login' });
    vi.stubGlobal('location', { pathname: '/media', reload });
    show('Log in', 'link', { route: '/login' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('keeps to the fixed link where the browser tells nothing or stores nothing', () => {
    open('/posts', 'Posts');
    open('/posts/1', 'Post');
    stored.set('bluepax-visits', 'not json');
    expect(backTarget()).toBeNull();
    vi.stubGlobal('window', {});
    expect(backTarget()).toBeNull();
    expect(click()).toBe(false);
    expect(() => router.arrive({ type: 'link' })).not.toThrow();
  });

  it('keeps the names of the latest pages only', () => {
    for (let i = 0; i < 130; i++) open(`/posts/${i}`, `Post ${i}`);
    const visits = JSON.parse(stored.get('bluepax-visits')!) as object;
    expect(Object.keys(visits)).toHaveLength(100);
    expect(backTarget()?.visit.name).toBe('Post 128');
  });
});

it('every page uses the one link', () => {
  const routes = fileURLToPath(new URL('../routes', import.meta.url));
  const own = readdirSync(routes, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.svelte'))
    .filter((file) => /←|ArrowLeftIcon/.test(readFileSync(join(routes, file), 'utf8')));
  expect(own).toEqual([]);
});
