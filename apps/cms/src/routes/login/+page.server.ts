import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { audit } from '#lib/server/audit.ts';
import { field, safeNext, secretField } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  checkCredentials,
  checkTotpLogin,
  type LoginResult,
} from '#lib/server/modules/users/auth.ts';
import { loginLimiter } from '#lib/server/modules/users/limits.ts';
import { getDatabase, encryptionKey, resetByMail, signingKey } from '#lib/server/runtime.ts';
import { sign, verifySigned } from '#lib/server/security/crypto.ts';
import { TOTP_CHALLENGE_COOKIE } from '#lib/server/session-cookie.ts';
import { signIn } from '#lib/server/sign-in.ts';
import type { Actions, PageServerLoad } from './$types';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

interface Challenge {
  userId: string;
  exp: number;
  /** When the password was checked. */
  checkedAt: number;
}

function readChallenge(event: RequestEvent): Challenge | null {
  const token = event.cookies.get(TOTP_CHALLENGE_COOKIE);
  const challenge = token ? verifySigned<Challenge>(token, signingKey('totp-challenge')) : null;
  // `checkedAt` is missing in a challenge from before an upgrade: log in once more.
  return challenge && challenge.exp > Date.now() && challenge.checkedAt ? challenge : null;
}

const minutesUntil = (date: Date) => Math.max(1, Math.ceil((date.getTime() - Date.now()) / 60000));

function rateLimited(event: RequestEvent) {
  const limit = loginLimiter.hit(clientIp(event) ?? 'unknown');
  return limit.allowed
    ? null
    : fail(429, { error: 'rate_limited', minutes: Math.ceil(limit.retryAfterMs / 60000) });
}

// The page the visitor wanted before the login. The form carries it in a hidden field: the
// actions are posted to `?/password` and `?/totp`, which have no `next` in the address.
async function finishLogin(event: RequestEvent, userId: string, form: FormData): Promise<never> {
  event.cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/login' });
  if (!(await signIn(event, userId))) redirect(303, '/login');
  redirect(303, safeNext(field(form, 'next') || event.url.searchParams.get('next')));
}

async function failed(event: RequestEvent, result: LoginResult, email: string) {
  const ip = clientIp(event);
  if (result.kind === 'locked') {
    return fail(423, { error: 'locked', minutes: minutesUntil(result.until), email });
  }
  await audit(getDatabase(), { action: 'auth.login_failed', details: { email }, ip });
  return fail(400, { error: 'invalid', email });
}

export const load: PageServerLoad = async (event) => {
  if (event.locals.user) redirect(303, '/');
  return {
    totp: readChallenge(event) !== null,
    next: safeNext(event.url.searchParams.get('next')),
    canReset: await resetByMail(),
    resetDone: event.url.searchParams.get('reset') === 'done',
  };
};

export const actions: Actions = {
  password: async (event) => {
    const limited = rateLimited(event);
    if (limited) return limited;
    const form = await event.request.formData();
    const email = field(form, 'email');
    const now = new Date();
    const result = await checkCredentials(getDatabase(), email, secretField(form, 'password'), now);
    if (result.kind === 'ok') return finishLogin(event, result.userId, form);
    if (result.kind === 'totp') {
      const challenge: Challenge = {
        userId: result.userId,
        exp: Date.now() + CHALLENGE_TTL_MS,
        checkedAt: now.getTime(),
      };
      event.cookies.set(TOTP_CHALLENGE_COOKIE, sign(challenge, signingKey('totp-challenge')), {
        path: '/login',
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        maxAge: CHALLENGE_TTL_MS / 1000,
      });
      return { totp: true };
    }
    return failed(event, result, email);
  },

  totp: async (event) => {
    const limited = rateLimited(event);
    if (limited) return limited;
    const challenge = readChallenge(event);
    if (!challenge) return fail(400, { error: 'totp_expired' });
    const form = await event.request.formData();
    const result = await checkTotpLogin(
      getDatabase(),
      challenge.userId,
      field(form, 'code'),
      new Date(),
      encryptionKey(),
      // Taken just before the password was checked, so a change in between ends the challenge.
      new Date(challenge.checkedAt),
    );
    if (result.kind === 'ok') return finishLogin(event, result.userId, form);
    if (result.kind === 'expired') {
      event.cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/login' });
      return fail(400, { error: 'totp_expired' });
    }
    if (result.kind === 'locked') {
      event.cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/login' });
      return fail(423, { error: 'locked', minutes: minutesUntil(result.until) });
    }
    await audit(getDatabase(), {
      action: 'auth.totp_failed',
      targetType: 'user',
      targetId: challenge.userId,
      ip: clientIp(event),
    });
    return fail(400, { error: 'totp_invalid', totp: true });
  },
};
