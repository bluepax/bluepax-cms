// Account and role management (chapter 4 and 12): accounts are created by admins only, a role is a
// set of permission points, and the instance always keeps at least one active admin.
import { schema, type Database, type Executor } from '@bluepax/db';
import { and, asc, count, eq, isNull } from 'drizzle-orm';
import { queueMail, type PasswordChangedBy } from '../../mail/outbox.ts';
import { decrypt, encrypt } from '../../security/crypto.ts';
import {
  checkPassword,
  hashPassword,
  verifyPassword,
  type PasswordProblem,
} from '../../security/password.ts';
import { generateTotpSecret, verifyTotp } from '../../security/totp.ts';
import { ADMIN_ROLE, EDITOR_ROLE, revokeUserSessions, type AdminLocale } from './auth.ts';

export type AccountErrorCode =
  | 'email_taken'
  | 'invalid_email'
  | 'password_too_short'
  | 'password_too_long'
  | 'last_admin'
  | 'self'
  | 'not_found'
  | 'role_key_taken'
  | 'invalid_role_key'
  | 'role_in_use'
  | 'system_role'
  | 'totp_invalid';

export class AccountError extends Error {
  override name = 'AccountError';
  readonly code: AccountErrorCode;

  constructor(code: AccountErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Longest e-mail address SMTP allows (RFC 5321). */
const EMAIL_MAX_LENGTH = 254;

/**
 * Whether a string looks like an e-mail address: no whitespace, one `@` with text before it, and
 * a dot inside the domain with text on both sides. Same rule as `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`,
 * checked without that pattern because it backtracks quadratically on long inputs.
 */
export function isEmailAddress(value: string): boolean {
  if (value.length > EMAIL_MAX_LENGTH || /\s/.test(value)) return false;
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return false;
  const domain = value.slice(at + 1);
  const dot = domain.indexOf('.', 1);
  return dot !== -1 && dot < domain.length - 1;
}
const ROLE_KEY = /^[a-z][a-z0-9_-]{1,31}$/;

export function passwordError(problem: PasswordProblem): AccountError {
  return new AccountError(problem === 'too_short' ? 'password_too_short' : 'password_too_long');
}

function isUniqueViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } }).cause ?? error;
  return (cause as { code?: string }).code === '23505';
}

// ---------------------------------------------------------------- roles

/** Creates the default roles if they are missing; the editor gets `editorPermissions`. */
export async function seedDefaultRoles(db: Executor, editorPermissions: string[]): Promise<void> {
  await db
    .insert(schema.roles)
    .values([
      { key: ADMIN_ROLE, name: 'Administrator', system: true },
      { key: EDITOR_ROLE, name: 'Editor', system: true },
    ])
    .onConflictDoNothing({ target: schema.roles.key });
  const [editor] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(eq(schema.roles.key, EDITOR_ROLE));
  if (editor && editorPermissions.length > 0) {
    await db
      .insert(schema.rolePermissions)
      .values(editorPermissions.map((permission) => ({ roleId: editor.id, permission })))
      .onConflictDoNothing();
  }
}

export async function listRoles(db: Database) {
  const roles = await db
    .select({
      id: schema.roles.id,
      key: schema.roles.key,
      name: schema.roles.name,
      system: schema.roles.system,
      users: count(schema.users.id),
    })
    .from(schema.roles)
    .leftJoin(schema.users, eq(schema.users.roleId, schema.roles.id))
    .groupBy(schema.roles.id)
    .orderBy(asc(schema.roles.createdAt), asc(schema.roles.key));
  const permissions = await db.select().from(schema.rolePermissions);
  return roles.map((r) => ({
    ...r,
    permissions: permissions
      .filter((p) => p.roleId === r.id)
      .map((p) => p.permission)
      .sort(),
  }));
}

async function setRolePermissions(db: Database, roleId: string, permissions: string[]) {
  await db.transaction(async (tx) => {
    await tx.delete(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, roleId));
    if (permissions.length > 0) {
      await tx
        .insert(schema.rolePermissions)
        .values([...new Set(permissions)].map((permission) => ({ roleId, permission })));
    }
  });
}

export async function createRole(
  db: Database,
  input: { key: string; name: string; permissions: string[] },
): Promise<string> {
  if (!ROLE_KEY.test(input.key)) throw new AccountError('invalid_role_key');
  try {
    const [role] = await db
      .insert(schema.roles)
      .values({ key: input.key, name: input.name.trim() || input.key })
      .returning({ id: schema.roles.id });
    await setRolePermissions(db, role!.id, input.permissions);
    return role!.id;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AccountError('role_key_taken');
    throw error;
  }
}

export async function updateRole(
  db: Database,
  id: string,
  input: { name: string; permissions: string[] },
): Promise<void> {
  const [role] = await db.select().from(schema.roles).where(eq(schema.roles.id, id));
  if (!role) throw new AccountError('not_found');
  await db
    .update(schema.roles)
    .set({ name: input.name.trim() || role.name, updatedAt: new Date() })
    .where(eq(schema.roles.id, id));
  // The admin role always holds every permission; its list is not stored.
  if (role.key !== ADMIN_ROLE) await setRolePermissions(db, id, input.permissions);
}

export async function deleteRole(db: Database, id: string): Promise<void> {
  const [role] = await db.select().from(schema.roles).where(eq(schema.roles.id, id));
  if (!role) throw new AccountError('not_found');
  if (role.system) throw new AccountError('system_role');
  const [used] = await db
    .select({ n: count() })
    .from(schema.users)
    .where(eq(schema.users.roleId, id));
  if ((used?.n ?? 0) > 0) throw new AccountError('role_in_use');
  await db.delete(schema.roles).where(eq(schema.roles.id, id));
}

// ---------------------------------------------------------------- users

async function activeAdminIds(db: Database): Promise<string[]> {
  const rows = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
    .where(and(eq(schema.roles.key, ADMIN_ROLE), isNull(schema.users.disabledAt)));
  return rows.map((r) => r.id);
}

async function roleKeyOf(db: Executor, roleId: string): Promise<string> {
  const [role] = await db
    .select({ key: schema.roles.key })
    .from(schema.roles)
    .where(eq(schema.roles.id, roleId));
  if (!role) throw new AccountError('not_found');
  return role.key;
}

export async function listUsers(db: Database) {
  return db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      displayName: schema.users.displayName,
      roleName: schema.roles.name,
      roleKey: schema.roles.key,
      locale: schema.users.locale,
      disabledAt: schema.users.disabledAt,
      lockedUntil: schema.users.lockedUntil,
      totpEnabledAt: schema.users.totpEnabledAt,
      lastLoginAt: schema.users.lastLoginAt,
    })
    .from(schema.users)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
    .orderBy(asc(schema.users.createdAt));
}

export async function getUser(db: Database, id: string) {
  const [user] = await db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      displayName: schema.users.displayName,
      roleId: schema.users.roleId,
      locale: schema.users.locale,
      disabledAt: schema.users.disabledAt,
      lockedUntil: schema.users.lockedUntil,
      totpEnabledAt: schema.users.totpEnabledAt,
      lastLoginAt: schema.users.lastLoginAt,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, id));
  return user ?? null;
}

export interface NewUser {
  email: string;
  displayName: string;
  password: string;
  roleId: string;
  locale: AdminLocale;
}

export async function createUser(db: Executor, input: NewUser): Promise<string> {
  const email = input.email.trim();
  if (!isEmailAddress(email)) throw new AccountError('invalid_email');
  const problem = checkPassword(input.password);
  if (problem) throw passwordError(problem);
  await roleKeyOf(db, input.roleId);
  try {
    const [user] = await db
      .insert(schema.users)
      .values({
        email,
        displayName: input.displayName.trim() || email,
        passwordHash: await hashPassword(input.password),
        roleId: input.roleId,
        locale: input.locale,
      })
      .returning({ id: schema.users.id });
    return user!.id;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AccountError('email_taken');
    throw error;
  }
}

export async function updateUser(
  db: Database,
  actorId: string,
  id: string,
  input: { displayName: string; roleId: string; locale: AdminLocale },
): Promise<void> {
  const user = await getUser(db, id);
  if (!user) throw new AccountError('not_found');
  if (input.roleId !== user.roleId) {
    if (id === actorId) throw new AccountError('self');
    const admins = await activeAdminIds(db);
    const newKey = await roleKeyOf(db, input.roleId);
    if (newKey !== ADMIN_ROLE && admins.length === 1 && admins[0] === id) {
      throw new AccountError('last_admin');
    }
  }
  await db
    .update(schema.users)
    .set({
      displayName: input.displayName.trim() || user.email,
      roleId: input.roleId,
      locale: input.locale,
      updatedAt: new Date(),
    })
    .where(eq(schema.users.id, id));
}

/** Disabling ends every session of the account at once, and the links to reset its password. */
export async function setUserDisabled(
  db: Database,
  actorId: string,
  id: string,
  disabled: boolean,
): Promise<void> {
  const user = await getUser(db, id);
  if (!user) throw new AccountError('not_found');
  if (disabled) {
    if (id === actorId) throw new AccountError('self');
    const admins = await activeAdminIds(db);
    if (admins.length === 1 && admins[0] === id) throw new AccountError('last_admin');
  }
  await db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .update(schema.users)
      .set({ disabledAt: disabled ? now : null, updatedAt: now })
      .where(eq(schema.users.id, id));
    if (!disabled) return;
    await revokeUserSessions(tx, id);
    await invalidateResets(tx, id, now);
  });
}

/** Ends every link to reset the account's password that still works (docs/adr/0043). */
export async function invalidateResets(tx: Executor, userId: string, now: Date): Promise<void> {
  const r = schema.passwordResets;
  await tx
    .update(r)
    .set({ invalidatedAt: now })
    .where(and(eq(r.userId, userId), isNull(r.usedAt), isNull(r.invalidatedAt)));
}

export interface PasswordChange {
  /** Who changes it: the notice mail says so. */
  by: PasswordChangedBy;
  /** The caller's own session, which goes on. */
  keepSessionId?: string;
}

/**
 * Stores a new password's hash, ends the other sessions and every reset link, and queues the
 * notice mail, all in the caller's transaction. False when there is no such account.
 */
export async function applyPassword(
  tx: Executor,
  id: string,
  passwordHash: string,
  change: PasswordChange,
): Promise<boolean> {
  const now = new Date();
  const u = schema.users;
  const [user] = await tx
    .update(u)
    .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
    .where(eq(u.id, id))
    .returning({ email: u.email, locale: u.locale, totpEnabledAt: u.totpEnabledAt });
  if (!user) return false;
  // A lock also guards the second step: whoever only has the mailbox must not be able to lift it
  // and go on guessing codes.
  if (change.by !== 'reset' || !user.totpEnabledAt) await unlockUser(tx, id);
  await revokeUserSessions(tx, id, change.keepSessionId);
  await invalidateResets(tx, id, now);
  await queueMail(tx, {
    kind: 'password_changed',
    to: user.email,
    locale: user.locale === 'zh' ? 'zh' : 'en',
    params: { by: change.by, at: now.toISOString() },
  });
  return true;
}

/** Sets a new password and ends every session except `keepSessionId` (the caller's own). */
export async function setPassword(
  db: Database,
  id: string,
  password: string,
  change: PasswordChange,
): Promise<void> {
  const problem = checkPassword(password);
  if (problem) throw passwordError(problem);
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    if (!(await applyPassword(tx, id, passwordHash, change))) throw new AccountError('not_found');
  });
}

export async function unlockUser(db: Executor, id: string): Promise<void> {
  await db
    .update(schema.users)
    .set({ lockedUntil: null, failedLoginCount: 0, failedLoginAt: null })
    .where(eq(schema.users.id, id));
}

export async function setOwnProfile(
  db: Database,
  id: string,
  input: { displayName: string; locale: AdminLocale; timeZone: string | null },
): Promise<void> {
  const displayName = input.displayName.trim();
  await db
    .update(schema.users)
    .set({
      ...(displayName ? { displayName } : {}),
      locale: input.locale,
      timeZone: input.timeZone,
      updatedAt: new Date(),
    })
    .where(eq(schema.users.id, id));
}

// ---------------------------------------------------------------- TOTP enrolment

/** Stores a new, not yet confirmed secret and returns it for the authenticator app. */
export async function beginTotp(db: Database, id: string, encryptionKey: Buffer): Promise<string> {
  const secret = generateTotpSecret();
  await db
    .update(schema.users)
    .set({ totpSecret: encrypt(secret, encryptionKey), totpEnabledAt: null, totpLastStep: null })
    .where(and(eq(schema.users.id, id), isNull(schema.users.totpEnabledAt)));
  return secret;
}

export async function pendingTotpSecret(
  db: Database,
  id: string,
  encryptionKey: Buffer,
): Promise<string | null> {
  const [user] = await db
    .select({ secret: schema.users.totpSecret, enabledAt: schema.users.totpEnabledAt })
    .from(schema.users)
    .where(eq(schema.users.id, id));
  if (!user?.secret || user.enabledAt) return null;
  return decrypt(user.secret, encryptionKey);
}

export async function confirmTotp(
  db: Database,
  id: string,
  code: string,
  encryptionKey: Buffer,
  now: Date,
): Promise<void> {
  const secret = await pendingTotpSecret(db, id, encryptionKey);
  const step = secret ? verifyTotp(secret, code, now, null) : null;
  if (step === null) throw new AccountError('totp_invalid');
  await db
    .update(schema.users)
    .set({ totpEnabledAt: now, totpLastStep: step })
    .where(eq(schema.users.id, id));
}

export async function disableTotp(db: Database, id: string): Promise<void> {
  await db
    .update(schema.users)
    .set({ totpSecret: null, totpEnabledAt: null, totpLastStep: null })
    .where(eq(schema.users.id, id));
}

/** Checks a user's own password, e.g. before changing it or turning off two-step verification. */
export async function verifyUserPassword(
  db: Database,
  id: string,
  password: string,
): Promise<boolean> {
  const [user] = await db
    .select({ hash: schema.users.passwordHash })
    .from(schema.users)
    .where(eq(schema.users.id, id));
  return user ? verifyPassword(user.hash, password) : false;
}
