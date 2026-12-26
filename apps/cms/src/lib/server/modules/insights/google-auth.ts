// The authorization of a Google account for the dashboards (docs/spec/README.md chapter 14,
// "看板"; docs/adr/0064): the OAuth client an admin enters, the trip to Google and back, and
// taking the authorization back. google.ts holds what is stored and how Google is called.
//
// The flow is Google's "web server" one with offline access. Starting it stores a pending
// authorization — the hash of a random `state`, a PKCE verifier, who started it, ten minutes —
// and sends the browser to Google. The callback finishes it only for the same admin with the
// same `state`, exchanges the code, and stores the refresh token encrypted. Nothing of it
// reaches a page, an export, a log or the audit trail.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Database, Executor } from '@bluepax/db';
import type { Jobs } from '@bluepax/jobs';
import { audit } from '../../audit.ts';
import { log } from '../../log.ts';
import { decrypt, encrypt, randomToken, sha256Hex } from '../../security/crypto.ts';
import type { Actor } from '../site/settings.ts';
import { forgetGa4Test, ga4Property, sendGa4Sync, storedGa4, testGa4 } from './ga4.ts';
import {
  deleteStoredGoogle,
  forgetGoogleTokens,
  GOOGLE_IDENTITY_SCOPES,
  GOOGLE_KEY,
  GOOGLE_SCOPES,
  postForm,
  readJson,
  storedGoogle,
  tokenError,
  writeStoredGoogle,
  type GoogleEndpoints,
  type GoogleError,
  type GoogleScope,
  type StoredGoogle,
  type StoredGrant,
} from './google.ts';
import { forgetGscTest, gscProperty, holdGoogleSettings, sendGscSync, testGsc } from './gsc.ts';

/** Where Google sends the browser back to, under the address of the CMS itself. */
export const GOOGLE_CALLBACK_PATH = '/insights/settings/google/callback';
/** How long a started authorization may take. */
export const GOOGLE_PENDING_MS = 10 * 60_000;
/**
 * An authorization Google takes back about a week after it was given points at an OAuth app
 * left in "testing": Google ends those after seven days.
 */
const TESTING_DAYS = { from: 6.5, to: 8 } as const;

const GOOGLE_TARGET = GOOGLE_KEY;

export const googleCallback = (origin: string) =>
  `${origin.replace(/\/+$/, '')}${GOOGLE_CALLBACK_PATH}`;

/**
 * Whether Google can register this callback address: HTTPS, or plain HTTP on localhost only,
 * and no bare IP address other than localhost's.
 */
export function callbackUsable(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (local) return true;
  if (url.protocol !== 'https:') return false;
  return !/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && !host.includes(':');
}

export type GoogleAuthProblem =
  'invalid_client_id' | 'invalid_client_secret' | 'no_client' | 'credentials_unreadable';

/** A request the settings page turns into a message. */
export class GoogleAuthError extends Error {
  override name = 'GoogleAuthError';
  readonly code: GoogleAuthProblem;
  constructor(code: GoogleAuthProblem) {
    super(code);
    this.code = code;
  }
}

export interface GoogleAuthServices {
  encryptionKey: Buffer;
  endpoints: GoogleEndpoints;
  fetch?: typeof fetch;
  now?: Date;
}

/** What the settings page may show of the client and the authorization: no secret in it. */
export interface GoogleAuthSettings {
  client: { clientId: string; secretTail: string; savedAt: string } | null;
  grant: {
    email: string;
    connectedAt: string;
    connectedByName: string;
    searchConsole: boolean;
    analytics: boolean;
    lostAt: string | null;
    /** Lost about a week after it was given: the OAuth app is probably still in testing. */
    likelyTesting: boolean;
  } | null;
  callback: string;
  callbackUsable: boolean;
}

export async function googleAuthSettings(
  db: Executor,
  origin: string,
): Promise<GoogleAuthSettings> {
  const stored = await storedGoogle(db);
  const grant = stored?.grant ?? null;
  const days =
    grant?.lostAt != null
      ? (Date.parse(grant.lostAt) - Date.parse(grant.connectedAt)) / 86_400_000
      : null;
  return {
    client: stored
      ? { clientId: stored.clientId, secretTail: stored.secretTail, savedAt: stored.savedAt }
      : null,
    grant: grant
      ? {
          email: grant.email,
          connectedAt: grant.connectedAt,
          connectedByName: grant.connectedByName,
          searchConsole: grant.scopes.includes(GOOGLE_SCOPES.searchConsole),
          analytics: grant.scopes.includes(GOOGLE_SCOPES.analytics),
          lostAt: grant.lostAt,
          likelyTesting: days !== null && days >= TESTING_DAYS.from && days <= TESTING_DAYS.to,
        }
      : null,
    callback: googleCallback(origin),
    callbackUsable: callbackUsable(origin),
  };
}

const shortScopes = (scopes: readonly GoogleScope[]) =>
  scopes.map((scope) => scope.slice(scope.lastIndexOf('/') + 1));

/** Tells Google the authorization is over. Best effort: whether Google took it. */
async function revokeGrant(
  stored: StoredGoogle,
  services: Pick<GoogleAuthServices, 'encryptionKey' | 'endpoints' | 'fetch'>,
): Promise<boolean> {
  if (!stored.grant) return false;
  let token: string;
  try {
    token = decrypt(stored.grant.refreshToken, services.encryptionKey);
  } catch {
    return false;
  }
  const response = await postForm(services.endpoints.revoke, { token }, services.fetch);
  return response?.ok === true;
}

/** After the authorization went: nothing is synced, and the sources leave the system status. */
async function dropGrant(tx: Executor): Promise<void> {
  await forgetGscTest(tx, true);
  await forgetGa4Test(tx, true);
}

/**
 * Saves the OAuth client. Another client than before ends the authorization given to the old
 * one — a refresh token belongs to the client it was issued to — and it is revoked at Google.
 */
export async function saveGoogleClient(
  db: Database,
  input: { clientId: string; clientSecret: string },
  actor: Actor,
  services: Pick<GoogleAuthServices, 'encryptionKey' | 'endpoints' | 'fetch'>,
): Promise<void> {
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  // What Google hands out: `<digits>-<letters and digits>.apps.googleusercontent.com`.
  if (!/^[\w-]{1,150}\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new GoogleAuthError('invalid_client_id');
  }
  if (!/^[\x21-\x7e]{8,200}$/.test(clientSecret))
    throw new GoogleAuthError('invalid_client_secret');
  const before = await storedGoogle(db);
  const revoked = before?.grant ? await revokeGrant(before, services) : false;
  await db.transaction(async (tx) => {
    await holdGoogleSettings(tx);
    const now = new Date();
    await writeStoredGoogle(tx, {
      clientId,
      clientSecret: encrypt(clientSecret, services.encryptionKey),
      secretTail: clientSecret.slice(-4),
      savedAt: now.toISOString(),
      pending: null,
      grant: null,
    });
    await dropGrant(tx);
    await audit(tx, {
      action: 'insights.google_client_save',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GOOGLE_TARGET,
      details: {
        clientId,
        secret: `…${clientSecret.slice(-4)}`,
        ...(before?.grant && { disconnected: before.grant.email, revoked }),
      },
      ip: actor.ip,
    });
  });
  forgetGoogleTokens();
}

/** Removes the client and with it the authorization. What was brought back stays. */
export async function removeGoogleClient(
  db: Database,
  actor: Actor,
  services: Pick<GoogleAuthServices, 'encryptionKey' | 'endpoints' | 'fetch'>,
): Promise<void> {
  const before = await storedGoogle(db);
  if (!before) return;
  const revoked = before.grant ? await revokeGrant(before, services) : false;
  await db.transaction(async (tx) => {
    await holdGoogleSettings(tx);
    await deleteStoredGoogle(tx);
    await dropGrant(tx);
    await audit(tx, {
      action: 'insights.google_client_remove',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GOOGLE_TARGET,
      details: {
        clientId: before.clientId,
        ...(before.grant && { disconnected: before.grant.email, revoked }),
      },
      ip: actor.ip,
    });
  });
  forgetGoogleTokens();
}

/**
 * "Disconnect": revokes the authorization at Google and deletes the refresh token. Nothing is
 * synced any more; what was brought back stays, and so does the client.
 */
export async function disconnectGoogle(
  db: Database,
  actor: Actor,
  services: Pick<GoogleAuthServices, 'encryptionKey' | 'endpoints' | 'fetch'>,
): Promise<void> {
  const before = await storedGoogle(db);
  if (!before?.grant) return;
  const revoked = await revokeGrant(before, services);
  await db.transaction(async (tx) => {
    await holdGoogleSettings(tx);
    const stored = await storedGoogle(tx);
    if (!stored?.grant) return;
    await writeStoredGoogle(tx, { ...stored, grant: null, pending: null });
    await dropGrant(tx);
    await audit(tx, {
      action: 'insights.google_disconnect',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GOOGLE_TARGET,
      details: { email: stored.grant.email, revoked },
      ip: actor.ip,
    });
  });
  forgetGoogleTokens();
}

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

/**
 * Starts an authorization for this admin and returns the address at Google to send the browser
 * to. A started one that was not finished is replaced: only the latest can be completed.
 */
export async function beginGoogleAuthorization(
  db: Database,
  user: { id: string },
  origin: string,
  services: Pick<GoogleAuthServices, 'encryptionKey' | 'endpoints' | 'now'>,
): Promise<string> {
  const state = randomToken(32);
  const verifier = randomToken(48);
  const redirectUri = googleCallback(origin);
  const now = services.now ?? new Date();
  const clientId = await db.transaction(async (tx) => {
    await holdGoogleSettings(tx);
    const stored = await storedGoogle(tx);
    if (!stored) throw new GoogleAuthError('no_client');
    await writeStoredGoogle(tx, {
      ...stored,
      pending: {
        stateHash: sha256Hex(state),
        verifier: encrypt(verifier, services.encryptionKey),
        userId: user.id,
        redirectUri,
        expiresAt: new Date(now.getTime() + GOOGLE_PENDING_MS).toISOString(),
      },
    });
    return stored.clientId;
  });
  const url = new URL(services.endpoints.auth);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: [...GOOGLE_IDENTITY_SCOPES, ...Object.values(GOOGLE_SCOPES)].join(' '),
    // Offline access with a fresh consent: the only way Google is sure to hand out a refresh
    // token again, and the account can be chosen anew when another admin takes over.
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
    code_challenge: challengeOf(verifier),
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

/**
 * How an authorization ended. `connected`; or `denied` (the account said no at Google),
 * `state_mismatch` (not the authorization this admin started, or too late), `no_refresh_token`,
 * `no_scopes` (neither read-only permission was ticked), or what Google's token endpoint
 * refused the exchange with.
 */
export type GoogleAuthorizationResult =
  'connected' | 'denied' | 'state_mismatch' | 'no_refresh_token' | 'no_scopes' | GoogleError;

const sameHash = (a: string, b: string) => {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
};

/** The claims of an ID token that came straight from Google's token endpoint over TLS. */
function identityOf(idToken: unknown): { email: string; subject: string } {
  try {
    const claims = JSON.parse(
      Buffer.from(String(idToken).split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { email?: unknown; sub?: unknown };
    return {
      email: typeof claims.email === 'string' ? claims.email.slice(0, 320) : '',
      subject: typeof claims.sub === 'string' ? claims.sub.slice(0, 255) : '',
    };
  } catch {
    return { email: '', subject: '' };
  }
}

/**
 * Finishes the authorization the callback brought back. The pending authorization is used up
 * by the first callback that names its `state`, whatever comes of it.
 */
export async function completeGoogleAuthorization(
  db: Database,
  input: { state: string | null; code: string | null; error: string | null },
  user: { id: string; displayName: string },
  actor: Actor,
  services: GoogleAuthServices,
): Promise<GoogleAuthorizationResult> {
  const now = services.now ?? new Date();
  const claimed = await db.transaction(async (tx) => {
    await holdGoogleSettings(tx);
    const stored = await storedGoogle(tx);
    const pending = stored?.pending;
    if (
      !stored ||
      !pending ||
      !input.state ||
      !sameHash(sha256Hex(input.state), pending.stateHash) ||
      pending.userId !== user.id
    ) {
      return null;
    }
    await writeStoredGoogle(tx, { ...stored, pending: null });
    if (Date.parse(pending.expiresAt) <= now.getTime()) return null;
    return { stored, pending };
  });
  if (!claimed) return 'state_mismatch';
  if (input.error || !input.code) return 'denied';
  const { stored, pending } = claimed;
  let clientSecret: string;
  let verifier: string;
  try {
    clientSecret = decrypt(stored.clientSecret, services.encryptionKey);
    verifier = decrypt(pending.verifier, services.encryptionKey);
  } catch {
    return 'client_rejected';
  }
  const response = await postForm(
    services.endpoints.token,
    {
      grant_type: 'authorization_code',
      code: input.code,
      client_id: stored.clientId,
      client_secret: clientSecret,
      redirect_uri: pending.redirectUri,
      code_verifier: verifier,
    },
    services.fetch,
  );
  if (!response) return 'google_unavailable';
  const body = await readJson(response);
  if (!response.ok) {
    const error = tokenError(response.status, body);
    log('warn', 'google authorization: the code was not exchanged', { error });
    return error;
  }
  const answer = body as {
    refresh_token?: unknown;
    scope?: unknown;
    id_token?: unknown;
  } | null;
  if (typeof answer?.refresh_token !== 'string' || answer.refresh_token === '') {
    return 'no_refresh_token';
  }
  // The account may leave a permission unticked: what counts is what Google says it granted.
  const granted = new Set(String(answer.scope ?? '').split(/\s+/));
  const scopes = Object.values(GOOGLE_SCOPES).filter((scope) => granted.has(scope));
  if (scopes.length === 0) {
    // Nothing to read with it: do not leave an authorization behind at Google.
    await postForm(services.endpoints.revoke, { token: answer.refresh_token }, services.fetch);
    return 'no_scopes';
  }
  const identity = identityOf(answer.id_token);
  const grant: StoredGrant = {
    refreshToken: encrypt(answer.refresh_token, services.encryptionKey),
    email: identity.email,
    subject: identity.subject,
    scopes,
    connectedAt: now.toISOString(),
    connectedBy: user.id,
    connectedByName: user.displayName,
    lostAt: null,
  };
  const stale = await db.transaction(async (tx) => {
    await holdGoogleSettings(tx);
    const current = await storedGoogle(tx);
    // The client was replaced or removed while the browser was at Google.
    if (!current || current.clientId !== stored.clientId || current.savedAt !== stored.savedAt) {
      return true;
    }
    await writeStoredGoogle(tx, { ...current, pending: null, grant });
    // Another account may read other properties: both sources pass their test again first.
    await forgetGscTest(tx, false);
    await forgetGa4Test(tx, false);
    await audit(tx, {
      action: 'insights.google_connect',
      actorId: actor.id,
      targetType: 'settings',
      targetId: GOOGLE_TARGET,
      details: {
        email: grant.email,
        scopes: shortScopes(scopes),
        ...(current.grant && { before: current.grant.email }),
      },
      ip: actor.ip,
    });
    return false;
  });
  if (stale) return 'state_mismatch';
  forgetGoogleTokens();
  return 'connected';
}

/**
 * Right after an authorization: tests both sources once with it and, where the chosen property
 * can still be read, picks the sync up where it stopped (chapter 14). Never throws: what fails
 * here shows on the settings page as a failed test.
 */
export async function resumeGoogleSources(
  db: Database,
  jobs: Pick<Jobs, 'send'>,
  services: GoogleAuthServices,
): Promise<void> {
  try {
    const stored = await storedGoogle(db);
    if (!stored?.grant) return;
    if (stored.grant.scopes.includes(GOOGLE_SCOPES.searchConsole)) {
      const test = await testGsc(db, services);
      if (test.ok && (await gscProperty(db))) await sendGscSync(db, jobs);
    }
    if (
      stored.grant.scopes.includes(GOOGLE_SCOPES.analytics) &&
      (await storedGa4(db)).propertyId !== null
    ) {
      const test = await testGa4(db, services);
      if (test.ok && (await ga4Property(db))) await sendGa4Sync(db, jobs);
    }
  } catch (error) {
    log('warn', 'google authorization: the sources were not tested', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
