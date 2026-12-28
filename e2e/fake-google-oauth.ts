// Stands in for Google's OAuth 2.0 endpoints (docs/adr/0064): the page an account agrees on,
// the token endpoint and the revocation endpoint, as the "web server" flow documents them
// (developers.google.com/identity/protocols/oauth2/web-server, read 2026-12-26). Shared by the
// end-to-end stand-in (e2e/fake-google.ts) and the unit tests, which hand it their requests.
// It refuses what Google refuses: an unknown client, a callback address that is not
// registered, a code used twice or exchanged with another callback address or the wrong PKCE
// verifier, a refresh token that was revoked.
import { createHash, randomBytes } from 'node:crypto';

export const FAKE_OAUTH_SCOPES = {
  searchConsole: 'https://www.googleapis.com/auth/webmasters.readonly',
  analytics: 'https://www.googleapis.com/auth/analytics.readonly',
} as const;

export interface FakeOAuthClient {
  id: string;
  secret: string;
  /** The "authorized redirect URIs" of the client: matched exactly. */
  redirectUris: string[];
}

export const FAKE_OAUTH_CLIENT = {
  id: '123456789012-e2e0fake0client0id.apps.googleusercontent.com',
  secret: 'GOCSPX-e2e-fake-client-secret-9z8y',
};

/** What the account does on Google's page. */
export interface FakeConsent {
  /** The Google account that signs in. */
  email: string;
  /** The read-only permissions it ticks, out of those asked for; all of them by default. */
  scopes: string[] | null;
  /** It presses "Cancel". */
  deny: boolean;
}

interface Code {
  clientId: string;
  redirectUri: string;
  challenge: string | null;
  scopes: string[];
  email: string;
  offline: boolean;
  expiresAt: number;
}

interface Grant {
  clientId: string;
  scopes: string[];
  email: string;
}

const token = (prefix: string) => `${prefix}${randomBytes(18).toString('base64url')}`;
const json = (status: number, body: unknown) => Response.json(body as object, { status });

export class FakeOAuth {
  readonly client: FakeOAuthClient;
  consent: FakeConsent = { email: 'owner@example.com', scopes: null, deny: false };
  /** Refresh tokens that are good, and what each is good for. */
  readonly grants = new Map<string, Grant>();
  /** Access tokens that are good, with the scopes they carry. */
  readonly access = new Map<string, string[]>();
  /** How often each endpoint was asked. */
  readonly requests = { authorize: 0, code: 0, refresh: 0, revoke: 0 };
  /** Tokens handed out at the token endpoint. */
  issued = 0;
  private readonly codes = new Map<string, Code>();

  constructor(client: Partial<FakeOAuthClient> = {}) {
    this.client = { ...FAKE_OAUTH_CLIENT, redirectUris: [], ...client };
  }

  /**
   * The authorization endpoint: where the browser arrives, and where Google sends it next.
   * A request Google would not show a consent page for gives an error page instead (`null`
   * location): Google never redirects to an address it does not trust.
   */
  authorize(address: string): { location: string | null; problem: string | null } {
    this.requests.authorize += 1;
    const query = new URL(address, 'http://google.test').searchParams;
    const redirectUri = query.get('redirect_uri') ?? '';
    if (query.get('client_id') !== this.client.id)
      return { location: null, problem: 'invalid_client' };
    if (!this.client.redirectUris.includes(redirectUri)) {
      return { location: null, problem: 'redirect_uri_mismatch' };
    }
    const back = new URL(redirectUri);
    const state = query.get('state');
    if (state !== null) back.searchParams.set('state', state);
    const asked = (query.get('scope') ?? '').split(/\s+/).filter(Boolean);
    const known = new Set<string>(['openid', 'email', ...Object.values(FAKE_OAUTH_SCOPES)]);
    const method = query.get('code_challenge_method');
    if (
      query.get('response_type') !== 'code' ||
      asked.length === 0 ||
      asked.some((scope) => !known.has(scope)) ||
      (query.get('code_challenge') !== null && method !== 'S256' && method !== 'plain') ||
      !['online', 'offline', null].includes(query.get('access_type'))
    ) {
      return { location: null, problem: 'invalid_request' };
    }
    if (this.consent.deny) {
      back.searchParams.set('error', 'access_denied');
      return { location: back.toString(), problem: null };
    }
    // The identity scopes are not for the account to untick; the others are.
    const ticked = this.consent.scopes;
    const scopes = asked.filter(
      (scope) =>
        scope === 'openid' || scope === 'email' || ticked === null || ticked.includes(scope),
    );
    const code = token('4/0A');
    this.codes.set(code, {
      clientId: this.client.id,
      redirectUri,
      challenge: method === 'S256' ? query.get('code_challenge') : null,
      scopes,
      email: this.consent.email,
      offline: query.get('access_type') === 'offline',
      expiresAt: Date.now() + 10 * 60_000,
    });
    back.searchParams.set('code', code);
    back.searchParams.set('scope', this.spoken(scopes).join(' '));
    return { location: back.toString(), problem: null };
  }

  /** Scopes as Google names them in an answer: `email` comes back by its long name. */
  private spoken(scopes: string[]): string[] {
    return scopes.map((scope) =>
      scope === 'email' ? 'https://www.googleapis.com/auth/userinfo.email' : scope,
    );
  }

  private issue(grant: Grant): Record<string, unknown> {
    const accessToken = token('ya29.');
    this.access.set(accessToken, grant.scopes);
    this.issued += 1;
    return {
      access_token: accessToken,
      expires_in: 3599,
      scope: this.spoken(grant.scopes).join(' '),
      token_type: 'Bearer',
    };
  }

  /** The token endpoint: an authorization code or a refresh token against an access token. */
  token(raw: string): Response {
    const form = new URLSearchParams(raw);
    if (
      form.get('client_id') !== this.client.id ||
      form.get('client_secret') !== this.client.secret
    ) {
      return json(401, { error: 'invalid_client', error_description: 'Unauthorized' });
    }
    const type = form.get('grant_type');
    if (type === 'authorization_code') {
      this.requests.code += 1;
      const value = form.get('code') ?? '';
      const code = this.codes.get(value);
      // A code is good once.
      this.codes.delete(value);
      const verifier = form.get('code_verifier') ?? '';
      const challenged =
        code?.challenge == null ||
        createHash('sha256').update(verifier).digest('base64url') === code.challenge;
      if (
        !code ||
        code.expiresAt < Date.now() ||
        code.redirectUri !== form.get('redirect_uri') ||
        !challenged
      ) {
        return json(400, { error: 'invalid_grant', error_description: 'Bad Request' });
      }
      const grant = { clientId: code.clientId, scopes: code.scopes, email: code.email };
      const answer = this.issue(grant);
      if (code.offline) {
        const refresh = token('1//0e');
        this.grants.set(refresh, grant);
        answer.refresh_token = refresh;
      }
      if (code.scopes.includes('openid')) {
        const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        answer.id_token = [
          part({ alg: 'RS256', typ: 'JWT' }),
          part({
            iss: 'https://accounts.google.com',
            aud: this.client.id,
            sub: createHash('sha256').update(code.email).digest('hex').slice(0, 21),
            ...(code.scopes.includes('email') && { email: code.email, email_verified: true }),
          }),
          'signature',
        ].join('.');
      }
      return json(200, answer);
    }
    if (type === 'refresh_token') {
      this.requests.refresh += 1;
      const grant = this.grants.get(form.get('refresh_token') ?? '');
      if (!grant) {
        return json(400, {
          error: 'invalid_grant',
          error_description: 'Token has been expired or revoked.',
        });
      }
      return json(200, this.issue(grant));
    }
    return json(400, { error: 'unsupported_grant_type' });
  }

  /** The revocation endpoint: a refresh token, or an access token, ends the whole grant. */
  revoke(raw: string): Response {
    this.requests.revoke += 1;
    const value = new URLSearchParams(raw).get('token') ?? '';
    if (this.grants.delete(value)) {
      this.access.clear();
      return json(200, {});
    }
    if (this.access.delete(value)) return json(200, {});
    return json(400, { error: 'invalid_token' });
  }

  /**
   * What the account does in its Google settings, or what Google does after seven days to an
   * app left in testing: every authorization ends, and with it every access token.
   */
  revokeAll(): void {
    this.grants.clear();
    this.access.clear();
  }

  /**
   * The scopes of the access token a request carries: `null` for none or one that is not
   * (or no longer) good, which an API answers with 401.
   */
  scopesOf(authorization: string | null | undefined): string[] | null {
    const match = /^Bearer (.+)$/.exec(authorization ?? '');
    return (match && this.access.get(match[1]!)) ?? null;
  }
}
