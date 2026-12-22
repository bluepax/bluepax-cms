// Password reset by mail (docs/spec/README.md chapter 12, "账号", and chapter 25; docs/adr/0043).
// Asking for a link looks the same whether or not the address has an account. The link carries a
// token of which the database keeps only the hash; the token is derived from the row's ID with a
// key from APP_SECRET, so the worker can write the link when it sends the mail and nobody has to
// store it. Opening a link changes nothing (mail scanners open links); only the form uses it up.
import { createHmac, randomUUID } from 'node:crypto';
import { schema, type Database, type Executor } from '@bluepax/db';
import { and, count, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { audit } from '../../audit.ts';
import { queueMail } from '../../mail/outbox.ts';
import { sha256Hex } from '../../security/crypto.ts';
import { checkPassword, hashPassword } from '../../security/password.ts';
import { AccountError, applyPassword, invalidateResets, passwordError } from './accounts.ts';

/** How long a link works (chapter 25). */
export const RESET_TTL_MS = 30 * 60 * 1000;
/** Links per account and hour; further requests send nothing. */
export const RESET_LIMIT = 3;
const RESET_WINDOW_MS = 60 * 60 * 1000;
/** Rows are only needed while they count towards the limit; a day leaves room to look into things. */
const RESET_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * A request always takes this long, with or without an account: writing the link and the mail
 * takes a few milliseconds that must not show.
 */
export const RESET_REQUEST_MS = 500;

/** Purpose of the key for `signingKey` (runtime.ts). */
export const RESET_KEY_PURPOSE = 'password-reset';

export const resetToken = (resetId: string, key: Buffer): string =>
  createHmac('sha256', key).update(resetId).digest('base64url');

export const resetLink = (origin: string, token: string): string => {
  const url = new URL('/reset-password', origin);
  url.searchParams.set('token', token);
  return url.href;
};

/** Columns and conditions of a link that still works, for an account that may use it. */
export const usable = (now: Date) =>
  and(
    isNull(schema.passwordResets.usedAt),
    isNull(schema.passwordResets.invalidatedAt),
    gt(schema.passwordResets.expiresAt, now),
    isNull(schema.users.disabledAt),
  );

/** The account a link belongs to while it works, by the row's ID (mails) or its token (pages). */
export async function usableReset(
  db: Executor,
  by: { id: string } | { token: string },
  now: Date,
): Promise<{ id: string; userId: string; email: string } | null> {
  const r = schema.passwordResets;
  const [row] = await db
    .select({ id: r.id, userId: r.userId, email: schema.users.email })
    .from(r)
    .innerJoin(schema.users, eq(schema.users.id, r.userId))
    .where(and('id' in by ? eq(r.id, by.id) : eq(r.tokenHash, sha256Hex(by.token)), usable(now)));
  return row ?? null;
}

export interface ResetRequest {
  email: string;
  ip: string | null;
  /** `signingKey(RESET_KEY_PURPOSE)`. */
  key: Buffer;
  now?: Date;
  /** Tests shorten it. */
  minimumMs?: number;
}

/** Writes the link and its mail when the address has an active account below its limit. */
async function writeReset(db: Database, request: ResetRequest, now: Date): Promise<void> {
  const r = schema.passwordResets;
  await db.transaction(async (tx) => {
    // Locked, so requests at the same moment count each other.
    const [user] = await tx
      .select({
        id: schema.users.id,
        email: schema.users.email,
        locale: schema.users.locale,
        disabledAt: schema.users.disabledAt,
      })
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${request.email.trim()})`)
      .for('update');
    if (!user || user.disabledAt) return;
    const [recent] = await tx
      .select({ n: count() })
      .from(r)
      .where(
        and(eq(r.userId, user.id), gt(r.createdAt, new Date(now.getTime() - RESET_WINDOW_MS))),
      );
    if ((recent?.n ?? 0) >= RESET_LIMIT) return;
    const id = randomUUID();
    const mailId = await queueMail(tx, {
      kind: 'password_reset',
      to: user.email,
      locale: user.locale === 'zh' ? 'zh' : 'en',
      params: { resetId: id },
    });
    // SMTP was removed meanwhile: the links sent before stay as they are.
    if (!mailId) return;
    // Only the newest link works.
    await invalidateResets(tx, user.id, now);
    await tx.insert(r).values({
      id,
      userId: user.id,
      tokenHash: sha256Hex(resetToken(id, request.key)),
      expiresAt: new Date(now.getTime() + RESET_TTL_MS),
      createdAt: now,
    });
    await audit(tx, {
      action: 'auth.password_reset_request',
      targetType: 'user',
      targetId: user.id,
      ip: request.ip,
    });
  });
}

/**
 * Asks for a link. Says nothing about the address: the caller answers the same in every case, and
 * the answer takes the same time.
 */
export async function requestPasswordReset(db: Database, request: ResetRequest): Promise<void> {
  const minimum = new Promise<void>((resolve) => {
    setTimeout(resolve, request.minimumMs ?? RESET_REQUEST_MS);
  });
  try {
    await writeReset(db, request, request.now ?? new Date());
  } finally {
    await minimum;
  }
}

/**
 * Sets a new password with a link, uses the link up and ends every session of the account. Two-step
 * verification stays on, and the sign-in that follows asks for its code. Returns false when the
 * link does not work (any more); a password outside the rules leaves the link usable.
 */
export async function resetPassword(
  db: Database,
  input: { token: string; password: string; ip: string | null; now?: Date },
): Promise<boolean> {
  const problem = checkPassword(input.password);
  if (problem) throw passwordError(problem);
  const now = input.now ?? new Date();
  const reset = await usableReset(db, { token: input.token }, now);
  // Before hashing, which is slow on purpose: guessing tokens costs the CMS next to nothing.
  if (!reset) return false;
  const passwordHash = await hashPassword(input.password);
  return db.transaction(async (tx) => {
    const r = schema.passwordResets;
    // The account first, like every other change of it; then the link, checked once more.
    await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, reset.userId))
      .for('update');
    if (!(await usableReset(tx, { id: reset.id }, now))) return false;
    await tx.update(r).set({ usedAt: now }).where(eq(r.id, reset.id));
    if (!(await applyPassword(tx, reset.userId, passwordHash, { by: 'reset' }))) {
      throw new AccountError('not_found');
    }
    await audit(tx, {
      action: 'auth.password_reset',
      actorId: reset.userId,
      targetType: 'user',
      targetId: reset.userId,
      ip: input.ip,
    });
    return true;
  });
}

/** The daily clean-up of links; returns how many rows it deleted. */
export async function cleanupResets(db: Executor, now = new Date()): Promise<number> {
  const r = schema.passwordResets;
  const deleted = await db
    .delete(r)
    .where(lt(r.createdAt, new Date(now.getTime() - RESET_RETENTION_MS)))
    .returning({ id: r.id });
  return deleted.length;
}
