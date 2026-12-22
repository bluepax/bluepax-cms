// Cloudflare Turnstile for the inquiry form (docs/spec/README.md chapter 11, "防护"; docs/adr/0044).
// The site key is public and part of the configuration; the secret is encrypted with
// ENCRYPTION_KEY, never shown and never exported. Both have to be there for it to be used.
import { schema, type Executor, type TurnstileState } from '@bluepax/db';
import type { InquiriesConfig } from '@bluepax/presets';
import { eq } from 'drizzle-orm';
import { log } from '../../log.ts';
import { decrypt } from '../../security/crypto.ts';

export const TURNSTILE_KEY = 'inquiries.turnstile';
export const TURNSTILE_ENDPOINT = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5_000;

export interface StoredTurnstile {
  /** AES-256-GCM ciphertext. */
  secret: string;
}

export async function storedTurnstile(db: Executor): Promise<StoredTurnstile | null> {
  const [row] = await db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, TURNSTILE_KEY));
  return (row?.value as StoredTurnstile | undefined) ?? null;
}

/** The site key to give out, or null while Turnstile is not used. */
export async function activeSiteKey(db: Executor, config: InquiriesConfig): Promise<string | null> {
  return config.turnstileSiteKey && (await storedTurnstile(db)) ? config.turnstileSiteKey : null;
}

/** Cloudflare's answers that are about the visitor; any other failure is ours or theirs. */
const VISITOR_FAULTS = new Set([
  'missing-input-response',
  'invalid-input-response',
  'timeout-or-duplicate',
]);

export interface TurnstileOptions {
  key: Buffer;
  /** Tests only: a stand-in for Cloudflare's endpoint. */
  endpoint?: string | undefined;
  fetch?: typeof fetch;
}

/**
 * Asks Cloudflare about a token: `passed`; `failed` when it is sure about the visitor; and
 * `unverified` when it cannot be reached, answers nonsense or does not accept our secret — an
 * inquiry is worth more than the check, so those are taken and marked.
 */
export async function verifyTurnstile(
  db: Executor,
  token: string,
  clientIp: string,
  options: TurnstileOptions,
): Promise<Exclude<TurnstileState, 'off'> | 'failed'> {
  const unverified = (reason: string) => {
    log('warn', 'turnstile could not verify an inquiry', { reason });
    return 'unverified' as const;
  };
  const stored = await storedTurnstile(db);
  if (!stored) return unverified('no secret');
  let secret: string;
  try {
    secret = decrypt(stored.secret, options.key);
  } catch {
    return unverified('the secret cannot be decrypted');
  }
  let body: { success?: unknown; 'error-codes'?: unknown };
  try {
    const response = await (options.fetch ?? fetch)(options.endpoint ?? TURNSTILE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: clientIp }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = (await response.json()) as typeof body;
  } catch (error) {
    return unverified(error instanceof Error ? error.name : 'network');
  }
  if (body?.success === true) return 'passed';
  const codes = Array.isArray(body?.['error-codes']) ? body['error-codes'].map(String) : [];
  if (body?.success === false && codes.length > 0 && codes.every((c) => VISITOR_FAULTS.has(c))) {
    return 'failed';
  }
  return unverified(codes.slice(0, 5).join(', ').slice(0, 200) || 'no verdict');
}
