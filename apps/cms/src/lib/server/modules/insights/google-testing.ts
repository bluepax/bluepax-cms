// For tests only: gives the dashboards a Google authorization the way an admin does — the
// client saved, the trip to Google's consent page and back — against the stand-in for
// Google's OAuth endpoints (e2e/fake-google-oauth.ts). Nothing is written around the flow.
import type { Database } from '@bluepax/db';
import { FAKE_OAUTH_CLIENT, FakeOAuth } from '../../../../../../../e2e/fake-google-oauth.ts';
import type { Actor } from '../site/settings.ts';
import {
  beginGoogleAuthorization,
  completeGoogleAuthorization,
  googleCallback,
  saveGoogleClient,
  type GoogleAuthorizationResult,
  type GoogleAuthServices,
} from './google-auth.ts';
import { GOOGLE_SCOPES, storedGoogle, type GoogleCredential } from './google.ts';

export { FAKE_OAUTH_CLIENT, FakeOAuth };

/** The address of the CMS in tests, and the callback registered with the stand-in client. */
export const TEST_ORIGIN = 'https://cms.example.com';
export const TEST_CALLBACK = googleCallback(TEST_ORIGIN);

export const testOAuth = () => new FakeOAuth({ redirectUris: [TEST_CALLBACK] });

/**
 * Answers the OAuth endpoints out of the stand-in, or `null` for any other address. `base` is
 * what `BLUEPAX_GOOGLE_ENDPOINT` would be.
 */
export function oauthAnswer(
  oauth: FakeOAuth,
  base: string,
  url: URL,
  body: unknown,
): Response | null {
  const raw = typeof body === 'string' ? body : '';
  if (url.href === `${base}/token`) return oauth.token(raw);
  if (url.href === `${base}/revoke`) return oauth.revoke(raw);
  return null;
}

/** What the callback would be called with after the browser went to this address at Google. */
export function consentAt(oauth: FakeOAuth, address: string) {
  const { location } = oauth.authorize(address);
  if (location === null) throw new Error('Google would show an error page');
  const back = new URL(location).searchParams;
  return { state: back.get('state'), code: back.get('code'), error: back.get('error') };
}

/** The whole authorization, as `user`: saves the stand-in's client first when there is none. */
export async function authorizeGoogle(
  db: Database,
  oauth: FakeOAuth,
  user: { id: string; displayName: string },
  actor: Actor,
  services: GoogleAuthServices,
): Promise<GoogleAuthorizationResult> {
  if (!(await storedGoogle(db))) {
    await saveGoogleClient(
      db,
      { clientId: oauth.client.id, clientSecret: oauth.client.secret },
      actor,
      services,
    );
  }
  const address = await beginGoogleAuthorization(db, user, TEST_ORIGIN, services);
  return completeGoogleAuthorization(db, consentAt(oauth, address), user, actor, services);
}

/**
 * A credential the stand-in takes, without a database: what the account granted when it agreed
 * (see `oauth.consent`). For tests of the calls themselves.
 */
export async function grantedCredential(oauth: FakeOAuth): Promise<GoogleCredential> {
  const address = new URL('http://google.test/o/oauth2/v2/auth');
  address.search = new URLSearchParams({
    client_id: oauth.client.id,
    redirect_uri: TEST_CALLBACK,
    response_type: 'code',
    scope: ['openid', 'email', ...Object.values(GOOGLE_SCOPES)].join(' '),
    access_type: 'offline',
  }).toString();
  const { code } = consentAt(oauth, address.href);
  const answer = (await oauth
    .token(
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        client_id: oauth.client.id,
        client_secret: oauth.client.secret,
        redirect_uri: TEST_CALLBACK,
      }).toString(),
    )
    .json()) as { refresh_token: string; scope: string };
  const granted = answer.scope.split(' ');
  return {
    clientId: oauth.client.id,
    clientSecret: oauth.client.secret,
    refreshToken: answer.refresh_token,
    scopes: Object.values(GOOGLE_SCOPES).filter((scope) => granted.includes(scope)),
    connectedAt: new Date().toISOString(),
  };
}
