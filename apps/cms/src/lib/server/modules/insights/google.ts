// The Google service account of the dashboards and how the CMS talks to Google with it
// (docs/spec/README.md chapter 14, "看板"; docs/adr/0058). Search Console and GA4 share one
// service account: an admin pastes its JSON key on the dashboards' settings tab, the key is
// stored encrypted with ENCRYPTION_KEY and never shown again; the page shows the account's
// e-mail address and the last four characters of the key's ID.
//
// There is no Google SDK: an access token comes from a signed JWT (RS256) exchanged at
// Google's token endpoint, and every call is a plain HTTPS request to one of Google's fixed
// hosts. These are not addresses an admin entered, so the checks for such addresses
// (security/outbound.ts) do not apply; redirects are refused and every call has a timeout.
// Nothing a key file says about where to ask (`token_uri`, `auth_uri`) is used.
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { schema, type Executor } from '@bluepax/db';
import { eq } from 'drizzle-orm';
import { decrypt, encrypt } from '../../security/crypto.ts';

export const GOOGLE_KEY = 'insights.google';

/** A key file is a few kilobytes; more than this is not one. */
export const GOOGLE_KEY_MAX_BYTES = 16 * 1024;

const TIMEOUT_MS = 30_000;
/** A token is asked for again this long before it runs out. */
const TOKEN_MARGIN_MS = 60_000;

export const GOOGLE_SCOPES = {
  searchConsole: 'https://www.googleapis.com/auth/webmasters.readonly',
  analytics: 'https://www.googleapis.com/auth/analytics.readonly',
} as const;
export type GoogleScope = (typeof GOOGLE_SCOPES)[keyof typeof GOOGLE_SCOPES];

export interface GoogleEndpoints {
  token: string;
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
      token: `${base}/token`,
      webmasters: `${base}/webmasters/v3`,
      searchConsole: `${base}/v1`,
      analyticsData: `${base}/analyticsdata/v1beta`,
    };
  }
  return {
    token: 'https://oauth2.googleapis.com/token',
    webmasters: 'https://www.googleapis.com/webmasters/v3',
    searchConsole: 'https://searchconsole.googleapis.com/v1',
    analyticsData: 'https://analyticsdata.googleapis.com/v1beta',
  };
}

/** What the CMS keeps of a key file; nothing else of the file is stored. */
export interface ServiceAccountKey {
  clientEmail: string;
  privateKey: string;
  privateKeyId: string;
  projectId: string;
}

export type KeyFileError = 'too_large' | 'not_json' | 'not_service_account' | 'bad_private_key';

/** Reads a pasted key file. Only a service account key with a usable RSA key passes. */
export function parseServiceAccountKey(
  text: string,
): { ok: true; key: ServiceAccountKey } | { ok: false; error: KeyFileError } {
  if (Buffer.byteLength(text, 'utf8') > GOOGLE_KEY_MAX_BYTES) {
    return { ok: false, error: 'too_large' };
  }
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return { ok: false, error: 'not_json' };
  }
  if (typeof file !== 'object' || file === null) return { ok: false, error: 'not_json' };
  const f = file as Record<string, unknown>;
  const text_ = (name: string) => (typeof f[name] === 'string' ? (f[name] as string).trim() : '');
  const clientEmail = text_('client_email');
  const privateKeyId = text_('private_key_id');
  if (
    f.type !== 'service_account' ||
    !/^[^@\s]{1,200}@[^@\s]{1,200}$/.test(clientEmail) ||
    !/^[\w-]{4,200}$/.test(privateKeyId)
  ) {
    return { ok: false, error: 'not_service_account' };
  }
  const privateKey = text_('private_key');
  try {
    if (createPrivateKey(privateKey).asymmetricKeyType !== 'rsa') throw new Error('not rsa');
  } catch {
    return { ok: false, error: 'bad_private_key' };
  }
  return {
    ok: true,
    key: { clientEmail, privateKey, privateKeyId, projectId: text_('project_id').slice(0, 200) },
  };
}

export interface StoredGoogle {
  /** AES-256-GCM ciphertext of the ServiceAccountKey as JSON. */
  secret: string;
  /** Shown: an admin adds this address to the Search Console property and the GA4 property. */
  clientEmail: string;
  /** The last four characters of the key's ID. */
  keyIdTail: string;
  projectId: string;
  savedAt: string;
}

/** What the settings page may show. */
export type GoogleAccount = Omit<StoredGoogle, 'secret'>;

const accountOf = (stored: StoredGoogle): GoogleAccount => ({
  clientEmail: stored.clientEmail,
  keyIdTail: stored.keyIdTail,
  projectId: stored.projectId,
  savedAt: stored.savedAt,
});

export async function storedGoogle(db: Executor): Promise<StoredGoogle | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, GOOGLE_KEY));
  return (row?.value as StoredGoogle | undefined) ?? null;
}

export async function googleAccount(db: Executor): Promise<GoogleAccount | null> {
  const stored = await storedGoogle(db);
  if (!stored) return null;
  return accountOf(stored);
}

export async function writeGoogle(
  db: Executor,
  key: ServiceAccountKey,
  encryptionKey: Buffer,
  now = new Date(),
): Promise<GoogleAccount> {
  const value: StoredGoogle = {
    secret: encrypt(JSON.stringify(key), encryptionKey),
    clientEmail: key.clientEmail,
    keyIdTail: key.privateKeyId.slice(-4),
    projectId: key.projectId,
    savedAt: now.toISOString(),
  };
  await db
    .insert(schema.settings)
    .values({ key: GOOGLE_KEY, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: now } });
  return accountOf(value);
}

export async function deleteGoogle(db: Executor): Promise<boolean> {
  const removed = await db
    .delete(schema.settings)
    .where(eq(schema.settings.key, GOOGLE_KEY))
    .returning({ key: schema.settings.key });
  return removed.length > 0;
}

/** The stored key in the clear, or null when there is none or it cannot be decrypted. */
export async function serviceAccountKey(
  db: Executor,
  encryptionKey: Buffer,
): Promise<ServiceAccountKey | null> {
  const stored = await storedGoogle(db);
  if (!stored) return null;
  try {
    return JSON.parse(decrypt(stored.secret, encryptionKey)) as ServiceAccountKey;
  } catch {
    return null;
  }
}

/**
 * Why a call to Google did not give a result. `auth_failed`: Google does not accept the key
 * (deleted, disabled, wrong project). `permission_denied`: the account may not read this
 * (not added to the property, the API is not enabled in the project). `not_found`: no such
 * property or address. `quota_exceeded`: too many calls. `google_unavailable`: no answer, a
 * timeout or a 5xx. `invalid_response`: an answer that is not what the API documents.
 */
export type GoogleError =
  | 'auth_failed'
  | 'permission_denied'
  | 'not_found'
  | 'quota_exceeded'
  | 'google_unavailable'
  | 'invalid_response';

export type GoogleResult<T> = { ok: true; data: T } | { ok: false; error: GoogleError };

export interface GoogleContext {
  key: ServiceAccountKey;
  endpoints: GoogleEndpoints;
  fetch?: typeof fetch;
  now?: () => Date;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** The JWT Google's token endpoint takes for a service account (RS256, one hour at most). */
export function signedAssertion(
  key: ServiceAccountKey,
  scope: string,
  audience: string,
  now: Date,
  privateKey: KeyObject = createPrivateKey(key.privateKey),
): string {
  const iat = Math.floor(now.getTime() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.privateKeyId }));
  const claims = base64url(
    JSON.stringify({ iss: key.clientEmail, scope, aud: audience, iat, exp: iat + 3600 }),
  );
  const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(privateKey);
  return `${header}.${claims}.${base64url(signature)}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}
/** Per process: tokens by account, key and scope. A worker and a web process each keep theirs. */
const tokens = new Map<string, CachedToken>();
const cacheKey = (key: ServiceAccountKey, scope: string, endpoints: GoogleEndpoints) =>
  `${endpoints.token}\n${key.clientEmail}\n${key.privateKeyId}\n${scope}`;

/** Forgets every token: after the key changed, and between tests. */
export function forgetGoogleTokens(): void {
  tokens.clear();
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

async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

/** An access token for one scope, from the cache while it lasts. */
export async function googleAccessToken(
  ctx: GoogleContext,
  scope: GoogleScope,
): Promise<GoogleResult<string>> {
  const now = ctx.now?.() ?? new Date();
  const id = cacheKey(ctx.key, scope, ctx.endpoints);
  const cached = tokens.get(id);
  if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now.getTime()) {
    return { ok: true, data: cached.token };
  }
  let assertion: string;
  try {
    // The audience is Google's token endpoint whatever stands in for it.
    assertion = signedAssertion(ctx.key, scope, googleEndpoints().token, now);
  } catch {
    return { ok: false, error: 'auth_failed' };
  }
  let response: Response;
  try {
    response = await (ctx.fetch ?? fetch)(ctx.endpoints.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: 'google_unavailable' };
  }
  const body = await readJson(response);
  if (!response.ok) {
    // `invalid_grant` and the like: the key is not accepted. Anything else is Google's trouble.
    if (response.status >= 500) return { ok: false, error: 'google_unavailable' };
    return { ok: false, error: response.status === 429 ? 'quota_exceeded' : 'auth_failed' };
  }
  const answer = body as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof answer?.access_token !== 'string' || answer.access_token === '') {
    return { ok: false, error: 'invalid_response' };
  }
  const seconds = typeof answer.expires_in === 'number' ? answer.expires_in : 3600;
  tokens.set(id, { token: answer.access_token, expiresAt: now.getTime() + seconds * 1000 });
  return { ok: true, data: answer.access_token };
}

export interface GoogleCall {
  scope: GoogleScope;
  method: 'GET' | 'POST';
  url: string;
  body?: unknown;
}

/** One call to a Google API with the service account; never throws. */
export async function googleCall(
  ctx: GoogleContext,
  call: GoogleCall,
): Promise<GoogleResult<unknown>> {
  const token = await googleAccessToken(ctx, call.scope);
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
    // A token Google no longer takes is not offered again.
    if (error === 'auth_failed') tokens.delete(cacheKey(ctx.key, call.scope, ctx.endpoints));
    return { ok: false, error };
  }
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'invalid_response' };
  return { ok: true, data: body };
}
