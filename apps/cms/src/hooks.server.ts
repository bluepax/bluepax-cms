import { error, json, redirect } from '@sveltejs/kit';
import { sequence, type Handle, type ServerInit } from '@sveltejs/kit/hooks';
import { m } from '#lib/paraglide/messages.js';
import { getTextDirection } from '#lib/paraglide/runtime.js';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import {
  isCrossSiteWrite,
  isMediaPath,
  isOversizedBody,
  isPublicPath,
  isTokenPath,
  ROBOTS_PATH,
} from '#lib/server/http.ts';
import { inactiveModules } from '#lib/server/module-switches.ts';
import { registry } from '#lib/server/modules.ts';
import { validateSession } from '#lib/server/modules/users/auth.ts';
import { guardBody, nullCharacterStatus } from '#lib/server/null-characters.ts';
import { getDatabase, hasRole, isReady, startup } from '#lib/server/runtime.ts';
import {
  clearSessionCookie,
  SESSION_COOKIE,
  setSessionCookie,
} from '#lib/server/session-cookie.ts';
import { TIME_ZONE_COOKIE, viewerTimeZone } from '#lib/time.ts';

export const init: ServerInit = async () => {
  await startup();
};

/**
 * Security headers on every response (chapter 22); CSP comes from vite.config.ts. A route may
 * set its own `X-Robots-Tag`: media files follow the indexing switch of the site (chapter 10).
 */
const securityHeaders: Handle = async ({ event, resolve }) => {
  let response = await resolve(event);
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  };
  if (!response.headers.has('X-Robots-Tag')) headers['X-Robots-Tag'] = 'noindex, nofollow';
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  } catch {
    // Some responses have immutable headers; copy them into a new response.
    response = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  }
  return response;
};

/** A worker-only process still answers the container healthcheck. */
const webRole: Handle = ({ event, resolve }) => {
  if (!hasRole('web') && event.url.pathname !== '/api/health') {
    return new Response('Not Found', { status: 404 });
  }
  return resolve(event);
};

/** Only the media upload forms take bodies up to BODY_SIZE_LIMIT (docs/adr/0015). */
const bodyLimit: Handle = ({ event, resolve }) => {
  if (isOversizedBody(event.request, event.url)) {
    if (event.url.pathname.startsWith('/api/')) {
      return json(
        { error: { code: 'payload_too_large', message: 'Request body too large' } },
        { status: 413 },
      );
    }
    return new Response('Payload Too Large', { status: 413 });
  }
  return resolve(event);
};

const csrf: Handle = ({ event, resolve }) => {
  if (isCrossSiteWrite(event.request, event.url)) {
    return new Response('Cross-site request blocked', { status: 403 });
  }
  return resolve(event);
};

/**
 * Until the setup wizard is done every request goes to it (chapter 21); afterwards the
 * wizard is closed for good (chapter 3).
 */
const setup: Handle = async ({ event, resolve }) => {
  const { pathname } = event.url;
  if (pathname === '/api/health' || pathname === ROBOTS_PATH) return resolve(event);
  const ready = await isReady();
  if (!ready && pathname !== '/setup') {
    if (pathname.startsWith('/api/')) {
      return json(
        { error: { code: 'not_initialized', message: 'Finish the setup wizard first' } },
        { status: 503 },
      );
    }
    redirect(303, '/setup');
  }
  if (ready && pathname === '/setup') redirect(303, '/');
  return resolve(event);
};

const session: Handle = async ({ event, resolve }) => {
  event.locals.user = null;
  event.locals.sessionId = null;
  event.locals.timeZone = 'UTC';
  // Media responses and robots.txt are public and cached, API requests carry tokens: never
  // look at or refresh the session there, so they never carry a Set-Cookie header.
  const { pathname } = event.url;
  if (isMediaPath(pathname) || isTokenPath(pathname) || pathname === ROBOTS_PATH) {
    return resolve(event);
  }
  const token = event.cookies.get(SESSION_COOKIE);
  if (token) {
    const valid = await validateSession(getDatabase(), token, new Date());
    if (valid) {
      // Permission points of modules that are switched off do not count (docs/adr/0035).
      valid.user.inactiveModules = await inactiveModules(getDatabase(), registry);
      event.locals.user = valid.user;
      event.locals.sessionId = valid.id;
      if (valid.refreshed) setSessionCookie(event.cookies, token, valid.expiresAt);
    } else {
      clearSessionCookie(event.cookies);
    }
  }
  event.locals.timeZone = viewerTimeZone(
    event.locals.user?.timeZone,
    event.cookies.get(TIME_ZONE_COOKIE),
  );
  return resolve(event);
};

const guard: Handle = ({ event, resolve }) => {
  const { pathname, search } = event.url;
  if (!event.locals.user && !isPublicPath(pathname)) {
    if (pathname.startsWith('/api/')) {
      return json({ error: { code: 'unauthorized', message: 'Login required' } }, { status: 401 });
    }
    const next = pathname === '/' ? '' : `?next=${encodeURIComponent(pathname + search)}`;
    redirect(303, `/login${next}`);
  }
  return resolve(event);
};

/**
 * What app.html is filled in with: the admin UI language (zh / en) from the locale cookie, see
 * setLocaleCookie, and whether the page's times follow the browser (docs/adr/0084). The answer to
 * a form is never marked so, because asking for it again would send the form again.
 */
const i18n: Handle = ({ event, resolve }) =>
  paraglideMiddleware(event.request, ({ request, locale }) =>
    resolve(
      { ...event, request },
      {
        transformPageChunk: ({ html }) =>
          html
            .replace('%paraglide.lang%', locale)
            .replace('%paraglide.dir%', getTextDirection(locale))
            .replace(
              '%bluepax.timeZone%',
              request.method === 'GET' && event.locals.user?.timeZone === null ? 'browser' : '',
            )
            .replace('%bluepax.timeZoneCookie%', TIME_ZONE_COOKIE),
      },
    ),
  );

/**
 * Refuses U+0000 in addresses, parameters and form fields, which the database cannot hold
 * (docs/adr/0042). Last, so that it sees the request the routes get and answers in the admin's
 * language; the token APIs and the media source check their own requests.
 */
const nullCharacters: Handle = ({ event, resolve }) => {
  const { pathname } = event.url;
  if (isTokenPath(pathname) || isMediaPath(pathname)) return resolve(event);
  const status = nullCharacterStatus(event.url);
  if (status === 404) error(404, m.error_not_found());
  if (status === 400) error(400, m.error_null_character());
  guardBody(event.request, () => error(400, m.error_null_character()));
  return resolve(event);
};

export const handle: Handle = sequence(
  securityHeaders,
  webRole,
  bodyLimit,
  csrf,
  setup,
  session,
  guard,
  i18n,
  nullCharacters,
);
