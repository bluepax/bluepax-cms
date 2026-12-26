// How the CMS talks to Google for the dashboards (docs/spec/README.md chapter 14, "看板";
// docs/adr/0064, which replaces the service account of docs/adr/0058). Search Console and GA4
// share one authorization of a Google account (OAuth 2.0): an admin enters the ID and the
// secret of an OAuth client of their own Google Cloud project, signs in to Google and agrees,
// and Google hands back a refresh token. The client secret and the refresh token are stored
// encrypted with ENCRYPTION_KEY and never shown again.
//
// This file is the low level: what is stored, the access token a refresh token buys, and one
// call to a Google API. Setting the client up, the authorization itself and taking it back are
// in google-auth.ts.
//
// There is no Google SDK: every call is a plain HTTPS request to one of Google's fixed hosts.
// These are not addresses an admin entered, so the checks for such addresses
// (security/outbound.ts) do not apply; redirects are refused and every call has a timeout.
import { schema, type Executor } from '@bluepax/db';
import { eq, sql } from 'drizzle-orm';
import { decrypt } from '../../security/crypto.ts';

export const GOOGLE_KEY = 'insights.google';

const TIMEOUT_MS = 30_000;
/** A token is asked for again this long before it runs out. */
const TOKEN_MARGIN_MS = 60_000;

/** The read-only scopes of the two data sources. */
export const GOOGLE_SCOPES = {
  searchConsole: 'https://www.googleapis.com/auth/webmasters.readonly',
  analytics: 'https://www.googleapis.com/auth/analytics.readonly',
} as const;
export type GoogleScope = (typeof GOOGLE_SCOPES)[keyof typeof GOOGLE_SCOPES];

/** Asked for besides: who agreed, to show the address on the settings page. */
export const GOOGLE_IDENTITY_SCOPES = ['openid', 'email'] as const;

export interface GoogleEndpoints {
  /** Where the browser is sent to sign in and agree; the CMS itself never asks it. */
  auth: string;
  token: string;
  revoke: string;
  /** Search Console: sites, sitemaps, search analytics. */
  webmasters: string;
  /** Search Console: URL inspection. */
  searchConsole: string;
  /** The GA4 Data API: reports of a property (docs/adr/0059). */
  analyticsData: string;
}

/**
 * Where Google is asked. `override` (BLUEPAX_GOOGLE_ENDPOINT, development and tests only)
 * puts a stand-in in place of all of them.
 */
export function googleEndpoints(override?: string): GoogleEndpoints {
  if (override) {
    const base = override.replace(/\/+$/, '');
    return {
      auth: `${base}/o/oauth2/v2/auth`,
      token: `${base}/token`,
      revoke: `${base}/revoke`,
      webmasters: `${base}/webmasters/v3`,
      searchConsole: `${base}/v1`,
      analyticsData: `${base}/analyticsdata/v1beta`,
    };
  }
  return {
    auth: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke',
    webmasters: 'https://www.googleapis.com/webmasters/v3',
    searchConsole: 'https://searchconsole.googleapis.com/v1',
    analyticsData: 'https://analyticsdata.googleapis.com/v1beta',
  };
}

/** An authorization that was started and not yet finished: one at a time. */
export interface PendingAuthorization {
  /** SHA-256 of the `state` the browser carries to Google and back. */
  stateHash: string;
  /** AES-256-GCM ciphertext of the PKCE code verifier. */
  verifier: string;
  /** The admin who started it: only they may finish it. */
  userId: string;
  /** The callback address it was started with; the exchange has to name the same. */
  redirectUri: string;
  expiresAt: string;
}

/** What a Google account agreed to. */
export interface StoredGrant {
  /** AES-256-GCM ciphertext of the refresh token. */
  refreshToken: string;
  /** The Google account's address, as Google named it. */
  email: string;
  /** Google's stable ID of that account. */
  subject: string;
  /** The read-only scopes it granted, out of GOOGLE_SCOPES. */
  scopes: GoogleScope[];
  connectedAt: string;
  /** The admin who went through the authorization. */
  connectedBy: string;
  connectedByName: string;
  /** When Google refused the refresh token; nothing is asked with it after that. */
  lostAt: string | null;
}

export interface StoredGoogle {
  clientId: string;
  /** AES-256-GCM ciphertext of the client secret. */
  clientSecret: string;
  /** The last four characters of the client secret. */
  secretTail: string;
  savedAt: string;
  pending: PendingAuthorization | null;
  grant: StoredGrant | null;
}

/**
 * The stored client and grant. A row of another shape — the service account key of the builds
 * before docs/adr/0064, which a migration removes — counts as nothing.
 */
export async function storedGoogle(db: Executor): Promise<StoredGoogle | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, GOOGLE_KEY));
  const value = row?.value as Partial<StoredGoogle> | undefined;
  if (!value || typeof value.clientId !== 'string' || typeof value.clientSecret !== 'string') {
    return null;
  }
  return { ...(value as StoredGoogle), pending: value.pending ?? null, grant: value.grant ?? null };
}

export async function writeStoredGoogle(db: Executor, value: StoredGoogle): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: GOOGLE_KEY, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

export async function deleteStoredGoogle(db: Executor): Promise<void> {
  await db.delete(schema.settings).where(eq(schema.settings.key, GOOGLE_KEY));
}

/** Whether a Google account is connected, whatever became of its authorization since. */
export async function googleConnected(db: Executor): Promise<boolean> {
  return (await storedGoogle(db))?.grant != null;
}

/** What a call to Google is made with; never leaves the server. */
export interface GoogleCredential {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  scopes: readonly GoogleScope[];
  /** Tells one authorization from the next: the time it was given. */
  connectedAt: string;
}

/**
 * Why a call to Google did not give a result. `grant_revoked`: Google no longer takes the
 * refresh token (revoked by the account, expired after seven days of an app still in testing,
 * unused for six months…) — only a new authorization helps. `client_rejected`: Google does not
 * know the OAuth client or its secret. `scope_missing`: the account did not grant this
 * read-only permission when it agreed. `auth_failed`: an API refused the access token.
 * `permission_denied`: the account may not read this (no access to the property, the API is
 * not enabled in the project). `not_found`: no such property or address. `quota_exceeded`: too
 * many calls. `google_unavailable`: no answer, a timeout or a 5xx. `invalid_response`: an
 * answer that is not what the API documents.
 */
export type GoogleError =
  | 'grant_revoked'
  | 'client_rejected'
  | 'scope_missing'
  | 'auth_failed'
  | 'permission_denied'
  | 'not_found'
  | 'quota_exceeded'
  | 'google_unavailable'
  | 'invalid_response';

/** Errors no later attempt gets past: an admin has to do something first. */
export const GOOGLE_FINAL_ERRORS: ReadonlySet<string> = new Set<GoogleError>([
  'grant_revoked',
  'client_rejected',
  'scope_missing',
  'auth_failed',
  'permission_denied',
  'not_found',
]);

export type GoogleResult<T> = { ok: true; data: T } | { ok: false; error: GoogleError };

export type CredentialProblem = 'not_connected' | 'credentials_unreadable' | 'grant_revoked';

/**
 * The stored credential in the clear. `grant_revoked` once Google refused the refresh token:
 * it is not offered again (chapter 14), a new authorization replaces it.
 */
export async function googleCredential(
  db: Executor,
  encryptionKey: Buffer,
): Promise<{ ok: true; credential: GoogleCredential } | { ok: false; error: CredentialProblem }> {
  const stored = await storedGoogle(db);
  if (!stored?.grant) return { ok: false, error: 'not_connected' };
  if (stored.grant.lostAt !== null) return { ok: false, error: 'grant_revoked' };
  try {
    return {
      ok: true,
      credential: {
        clientId: stored.clientId,
        clientSecret: decrypt(stored.clientSecret, encryptionKey),
        refreshToken: decrypt(stored.grant.refreshToken, encryptionKey),
        scopes: stored.grant.scopes,
        connectedAt: stored.grant.connectedAt,
      },
    };
  } catch {
    return { ok: false, error: 'credentials_unreadable' };
  }
}

/**
 * Notes that Google refused the refresh token of this authorization. Later syncs and tests
 * answer `grant_revoked` without asking Google, until an admin authorizes again.
 */
export async function markGrantLost(
  db: Executor,
  connectedAt: string,
  now = new Date(),
): Promise<void> {
  const lostAt = JSON.stringify(now.toISOString());
  await db.execute(sql`
    update ${schema.settings}
    set value = jsonb_set(value, '{grant,lostAt}', ${lostAt}::jsonb), updated_at = now()
    where key = ${GOOGLE_KEY}
      and value #>> '{grant,connectedAt}' = ${connectedAt}
      and value #>> '{grant,lostAt}' is null
  `);
}

export interface GoogleContext {
  credential: GoogleCredential;
  endpoints: GoogleEndpoints;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Called once Google refused the refresh token, so that it is not offered again. */
  lost?: () => Promise<void>;
}

/** The context of the stored authorization, which also notes when Google takes it back. */
export function googleContext(
  db: Executor,
  credential: GoogleCredential,
  services: { endpoints: GoogleEndpoints; fetch?: typeof fetch },
): GoogleContext {
  return {
    credential,
    endpoints: services.endpoints,
    fetch: services.fetch,
    lost: () => markGrantLost(db, credential.connectedAt),
  };
}

interface CachedToken {
  token: string;
  expiresAt: number;
}
/**
 * Per process: one access token per authorization, good for every scope it was granted. A
 * worker and a web process each keep theirs.
 */
const tokens = new Map<string, CachedToken>();
const cacheKey = (credential: GoogleCredential, endpoints: GoogleEndpoints) =>
  `${endpoints.token}\n${credential.clientId}\n${credential.connectedAt}`;

/** Forgets every token: after the client or the authorization changed, and between tests. */
export function forgetGoogleTokens(): void {
  tokens.clear();
}

export async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * What Google's token endpoint means by a refusal (its `error` field). `invalid_grant`: the
 * refresh token or the code is dead. `invalid_client`, `unauthorized_client`,
 * `deleted_client`: the client or its secret.
 */
export function tokenError(status: number, body: unknown): GoogleError {
  if (status >= 500) return 'google_unavailable';
  if (status === 429) return 'quota_exceeded';
  const code = String((body as { error?: unknown } | null)?.error ?? '');
  if (code === 'invalid_grant') return 'grant_revoked';
  if (code === 'invalid_client' || code === 'unauthorized_client' || code === 'deleted_client') {
    return 'client_rejected';
  }
  return 'auth_failed';
}

/** A form-encoded POST to one of Google's OAuth endpoints; null when there was no answer. */
export async function postForm(
  url: string,
  form: Record<string, string>,
  fetcher: typeof fetch = fetch,
): Promise<Response | null> {
  try {
    return await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

/** An access token of the authorization, from the cache while it lasts. */
export async function googleAccessToken(ctx: GoogleContext): Promise<GoogleResult<string>> {
  const now = ctx.now?.() ?? new Date();
  const id = cacheKey(ctx.credential, ctx.endpoints);
  const cached = tokens.get(id);
  if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now.getTime()) {
    return { ok: true, data: cached.token };
  }
  const response = await postForm(
    ctx.endpoints.token,
    {
      grant_type: 'refresh_token',
      client_id: ctx.credential.clientId,
      client_secret: ctx.credential.clientSecret,
      refresh_token: ctx.credential.refreshToken,
    },
    ctx.fetch,
  );
  if (!response) return { ok: false, error: 'google_unavailable' };
  const body = await readJson(response);
  if (!response.ok) {
    const error = tokenError(response.status, body);
    if (error === 'grant_revoked') await ctx.lost?.();
    return { ok: false, error };
  }
  const answer = body as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof answer?.access_token !== 'string' || answer.access_token === '') {
    return { ok: false, error: 'invalid_response' };
  }
  const seconds = typeof answer.expires_in === 'number' ? answer.expires_in : 3600;
  tokens.set(id, { token: answer.access_token, expiresAt: now.getTime() + seconds * 1000 });
  return { ok: true, data: answer.access_token };
}

function errorOfStatus(status: number, body: unknown): GoogleError {
  const error = (body as { error?: { status?: unknown; errors?: unknown } } | null)?.error;
  const reasons = Array.isArray(error?.errors)
    ? error.errors.map((e) => String((e as { reason?: unknown })?.reason ?? ''))
    : [];
  const limited =
    error?.status === 'RESOURCE_EXHAUSTED' ||
    reasons.some((reason) => /quota|ratelimit/i.test(reason));
  if (status === 429 || (status === 403 && limited)) return 'quota_exceeded';
  if (status === 401) return 'auth_failed';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'google_unavailable';
  return 'invalid_response';
}

export interface GoogleCall {
  scope: GoogleScope;
  method: 'GET' | 'POST';
  url: string;
  body?: unknown;
}

/** One call to a Google API with the stored authorization; never throws. */
export async function googleCall(
  ctx: GoogleContext,
  call: GoogleCall,
): Promise<GoogleResult<unknown>> {
  // The account left this permission unticked when it agreed: Google would answer 403.
  if (!ctx.credential.scopes.includes(call.scope)) return { ok: false, error: 'scope_missing' };
  // An access token Google no longer takes (401) is dropped and one more is asked for: that
  // tells an authorization that was taken back (`grant_revoked`) from a token that ran out early.
  for (let attempt = 0; ; attempt += 1) {
    const token = await googleAccessToken(ctx);
    if (!token.ok) return token;
    let response: Response;
    try {
      response = await (ctx.fetch ?? fetch)(call.url, {
        method: call.method,
        headers: {
          Authorization: `Bearer ${token.data}`,
          Accept: 'application/json',
          ...(call.body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(call.body !== undefined && { body: JSON.stringify(call.body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: 'google_unavailable' };
    }
    const body = await readJson(response);
    if (!response.ok) {
      const error = errorOfStatus(response.status, body);
      if (error === 'auth_failed') {
        tokens.delete(cacheKey(ctx.credential, ctx.endpoints));
        if (attempt === 0) continue;
      }
      return { ok: false, error };
    }
    if (typeof body !== 'object' || body === null) return { ok: false, error: 'invalid_response' };
    return { ok: true, data: body };
  }
}
