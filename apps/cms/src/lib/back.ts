// The "← name" link of the admin (chapter 5, "返回链接"; docs/adr/0087): where it leads, and what
// that page is called. The browser's Navigation API says which pages of this tab came before;
// what it does not know, their names, is noted here per history entry while they are shown.
// A browser without that API, or a tab without such a page, gets the fixed link instead.
import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
import { page } from '$app/state';
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';

/** What a page was called, and in which admin language. */
export interface Visit {
  name: string;
  locale: string;
}

/** By the key of the history entry. Null: an admin page that could not be shown. */
export type Visits = Record<string, Visit | null>;

export interface Entry {
  key: string;
  url: string | null;
}

export interface BackTarget {
  key: string;
  /** Within the admin: path, query and hash. */
  href: string;
  visit: Visit;
}

const STORE = 'bluepax-visits';
/** More than the entries browsers keep for a tab. */
const LIMIT = 100;

/**
 * The page before the one at `index` that one can go back to: not the page itself (saved, or
 * shown in another language), nothing below it (its versions), no form for something new, which
 * is used up or was left, and no error. A page nothing is known about ends the search.
 */
export function findBack(
  entries: readonly Entry[],
  index: number,
  visits: Visits,
): BackTarget | null {
  const current = entries[index]?.url;
  if (!current) return null;
  const here = new URL(current).pathname;
  for (const { key, url } of entries.slice(0, index).reverse()) {
    const visit = visits[key];
    if (!url || visit === undefined) return null;
    const { pathname, search, hash } = new URL(url);
    const passed = pathname === here || pathname.startsWith(`${here}/`);
    if (visit === null || passed || pathname.endsWith('/new')) continue;
    return { key, href: pathname + search + hash, visit };
  }
  return null;
}

/** The title of a page without the name of the product, which every title ends with. */
export function pageName(title: string, product: string): string {
  const end = ` · ${product}`;
  if (title.endsWith(end)) return title.slice(0, -end.length).trim();
  return title === product ? '' : title.trim();
}

/** What the link says: a name noted in another admin language would not fit the page. */
export const backName = ({ visit }: BackTarget): string =>
  visit.name && visit.locale === getLocale() ? visit.name : m.back_previous();

const api = () => ('navigation' in window ? window.navigation : null);

// Read anew each time: pages of the same tab that were loaded separately share it.
function readVisits(): Visits {
  try {
    return (JSON.parse(sessionStorage.getItem(STORE) ?? '{}') ?? {}) as Visits;
  } catch {
    return {};
  }
}

function note(key: string, visit: Visit | null): void {
  const visits = readVisits();
  delete visits[key];
  const kept = Object.entries(visits).slice(1 - LIMIT);
  try {
    sessionStorage.setItem(STORE, JSON.stringify(Object.fromEntries([...kept, [key, visit]])));
  } catch {
    // Storage is off or full: the fixed links remain.
  }
}

function forget(): void {
  try {
    sessionStorage.removeItem(STORE);
  } catch {
    // Storage is off: nothing was noted.
  }
}

/** The history entry of the page on the screen. While going back the browser is ahead of it. */
let shown: string | null = null;
/** Where to go instead, should the page one goes back to turn out to be an error. */
let parent: string | null = null;

const visitNow = (): Visit => ({
  name: pageName(document.title, m.app_name()),
  locale: getLocale(),
});

/** Notes the pages that are shown. Called once, in the root layout: the login page counts too. */
export function trackVisits(): void {
  beforeNavigate(() => {
    // The title may have changed since: it is the one that was last saved.
    if (shown !== null) note(shown, visitNow());
  });
  afterNavigate(({ type }) => {
    const instead = parent;
    parent = null;
    shown = null;
    if (!page.error && !page.route.id?.startsWith('/(app)')) {
      // Logged out: the names are none of the next person's business.
      forget();
      // Going back shows the login page under the address of the page one went back to, where its
      // form leads nowhere. Opened anew, the server leads to the login page, and from there back.
      if (type === 'popstate' && page.route.id === '/login' && location.pathname !== '/login') {
        location.reload();
      }
      return;
    }
    const key = api()?.currentEntry?.key;
    if (key === undefined) return;
    if (!page.error) {
      note(key, visitNow());
      shown = key;
      return;
    }
    note(key, null);
    if (instead !== null && type === 'popstate') {
      // Plain paths, as in every component (eslint.config.ts).
      // eslint-disable-next-line svelte/no-navigation-without-resolve
      void goto(instead, { replaceState: true });
    }
  });
}

/** Where the page on the screen was opened from, if that is known. */
export function backTarget(): BackTarget | null {
  const history = api();
  const index = history?.currentEntry?.index ?? -1;
  return history && index > 0 ? findBack(history.entries(), index, readVisits()) : null;
}

/**
 * For the link's `onclick`: goes back in the history instead of following the link. `fallback` is
 * the fixed address. Opening in a new tab stays the browser's business.
 */
export function goBack(event: MouseEvent, fallback: string): void {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const history = api();
  // Already on the way: a second click must not count from the page that is not shown yet.
  if (history && shown !== null && history.currentEntry?.key !== shown) {
    event.preventDefault();
    return;
  }
  const target = backTarget();
  if (!history || !target) return;
  event.preventDefault();
  parent = fallback;
  const { committed, finished } = history.traverseTo(target.key);
  // Both fail when something else comes first, e.g. the question about unsaved changes.
  committed?.catch(() => undefined);
  finished?.catch(() => undefined);
}
