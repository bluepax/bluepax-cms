// API tokens (docs/spec/README.md chapters 15, 19 and 22; docs/adr/0012, 0025), issued by admins on the
// "接入与 API" page, of two kinds:
// - Delivery Tokens (`bpxd_…`) for the one frontend: `delivery:read`, `events:write`.
// - Management Tokens (`bpxm_…`) for operations and internal systems: `system:read`. They are
//   not tied to an account: what one can do depends on its scopes only.
// Both are stored as a SHA-256 hash only and shown once; at most 10 of each kind are active.
// Rotating means issuing a new token, switching over and revoking the old one; both work in
// between. A token of one kind is unknown to the other API. Issuing and revoking are audited.
import {
  DELIVERY_SCOPES,
  MANAGEMENT_SCOPES,
  schema,
  type Database,
  type DeliveryScope,
  type Executor,
  type ManagementScope,
  type TokenKind,
} from '@bluepax/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { randomToken, sha256Hex } from '../../security/crypto.ts';
import { InvalidInputError, parseInput } from '../site/values.ts';

export interface Actor {
  id: string;
  ip: string | null;
}

/** Every Delivery Token starts with this, so a leaked one is easy to recognise. */
export const DELIVERY_TOKEN_PREFIX = 'bpxd_';
/** Every Management Token starts with this. */
export const MANAGEMENT_TOKEN_PREFIX = 'bpxm_';

interface KindSpec {
  prefix: string;
  scopes: readonly string[];
}

const KINDS: Record<TokenKind, KindSpec> = {
  delivery: { prefix: DELIVERY_TOKEN_PREFIX, scopes: DELIVERY_SCOPES },
  management: { prefix: MANAGEMENT_TOKEN_PREFIX, scopes: MANAGEMENT_SCOPES },
};

type ScopeOf<K extends TokenKind> = K extends 'delivery' ? DeliveryScope : ManagementScope;

/** Characters of the token shown in lists (the prefix and a few random ones). */
const SHOWN_LENGTH = 11;
/** Active tokens of a kind at the same time: enough for a rotation, few enough to keep track. */
export const MAX_ACTIVE_TOKENS = 10;
/** Expiry choices of the form, in days; null never expires. */
export const TOKEN_EXPIRY_DAYS = [30, 90, 365] as const;
/** By default a Delivery Token can do what the frontend needs (chapter 15). */
export const DEFAULT_SCOPES: readonly DeliveryScope[] = DELIVERY_SCOPES;
/** `last_used_at` is written at most this often per token. */
const LAST_USED_INTERVAL_MS = 60_000;

function issueSchema(scopes: readonly string[]) {
  const values = scopes as readonly [string, ...string[]];
  return z.strictObject({
    name: z.string().trim().min(1).max(100),
    scopes: z
      .array(z.enum(values))
      .min(1)
      .transform((picked) => values.filter((s) => picked.includes(s))),
    expiresInDays: z.union([z.literal(TOKEN_EXPIRY_DAYS), z.null()]).default(null),
  });
}

export interface IssueTokenInput<S extends string = DeliveryScope> {
  name: string;
  scopes: S[];
  expiresInDays?: (typeof TOKEN_EXPIRY_DAYS)[number] | null | undefined;
}

export interface TokenRecord<S extends string = DeliveryScope> {
  id: string;
  name: string;
  prefix: string;
  scopes: S[];
  createdAt: Date;
  createdBy: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  status: 'active' | 'expired' | 'revoked';
}

function statusOf(
  row: { revokedAt: Date | null; expiresAt: Date | null },
  now: Date,
): TokenRecord['status'] {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && row.expiresAt <= now) return 'expired';
  return 'active';
}

/** All tokens of a kind, newest first, without their hashes. */
export async function listTokens<K extends TokenKind>(
  db: Executor,
  kind: K,
  now = new Date(),
): Promise<TokenRecord<ScopeOf<K>>[]> {
  const { scopes } = KINDS[kind];
  const rows = await db
    .select({
      id: schema.apiTokens.id,
      name: schema.apiTokens.name,
      prefix: schema.apiTokens.prefix,
      scopes: schema.apiTokens.scopes,
      createdAt: schema.apiTokens.createdAt,
      createdBy: schema.users.displayName,
      expiresAt: schema.apiTokens.expiresAt,
      lastUsedAt: schema.apiTokens.lastUsedAt,
      revokedAt: schema.apiTokens.revokedAt,
    })
    .from(schema.apiTokens)
    .leftJoin(schema.users, eq(schema.users.id, schema.apiTokens.createdBy))
    .where(eq(schema.apiTokens.kind, kind))
    .orderBy(desc(schema.apiTokens.createdAt));
  return rows.map((row) => ({
    ...row,
    scopes: row.scopes.filter((s): s is ScopeOf<K> => scopes.includes(s)),
    status: statusOf(row, now),
  }));
}

/**
 * Issues a token of a kind. The returned `token` is the only time it can be seen; the database
 * keeps its hash. At most MAX_ACTIVE_TOKENS of the kind may be active (`too_many_tokens`).
 */
export async function issueToken<K extends TokenKind>(
  db: Database,
  kind: K,
  input: IssueTokenInput<ScopeOf<K>>,
  actor: Actor,
  now = new Date(),
): Promise<{ token: string; id: string }> {
  const spec = KINDS[kind];
  const value = parseInput(issueSchema(spec.scopes), input);
  const token = spec.prefix + randomToken(32);
  const prefix = token.slice(0, SHOWN_LENGTH);
  const expiresAt = value.expiresInDays
    ? new Date(now.getTime() + value.expiresInDays * 86_400_000)
    : null;
  return db.transaction(async (tx) => {
    // Serialise issuing, so two requests cannot both pass the limit.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bluepax:api:tokens'))`);
    const active = (await listTokens(tx, kind, now)).filter((t) => t.status === 'active');
    if (active.length >= MAX_ACTIVE_TOKENS) {
      throw new InvalidInputError(['form'], 'too many active tokens', 'too_many_tokens', {
        max: MAX_ACTIVE_TOKENS,
      });
    }
    const [row] = await tx
      .insert(schema.apiTokens)
      .values({
        kind,
        name: value.name,
        prefix,
        tokenHash: sha256Hex(token),
        scopes: value.scopes,
        expiresAt,
        createdBy: actor.id,
        createdAt: now,
      })
      .returning({ id: schema.apiTokens.id });
    await audit(tx, {
      action: 'api.token_issue',
      actorId: actor.id,
      targetType: 'api_token',
      targetId: row!.id,
      details: {
        kind,
        name: value.name,
        prefix,
        scopes: value.scopes,
        expiresAt: expiresAt?.toISOString() ?? null,
      },
      ip: actor.ip,
    });
    return { token, id: row!.id };
  });
}

/** Revokes a token of a kind for good; requests with it get 401 from then on. */
export async function revokeToken(
  db: Database,
  kind: TokenKind,
  id: string,
  actor: Actor,
  now = new Date(),
): Promise<void> {
  if (!z.uuid().safeParse(id).success) throw new InvalidInputError(['not_found']);
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        name: schema.apiTokens.name,
        prefix: schema.apiTokens.prefix,
        revokedAt: schema.apiTokens.revokedAt,
      })
      .from(schema.apiTokens)
      .where(and(eq(schema.apiTokens.id, id), eq(schema.apiTokens.kind, kind)))
      .for('update');
    if (!row) throw new InvalidInputError(['not_found']);
    if (row.revokedAt) return;
    await tx
      .update(schema.apiTokens)
      .set({ revokedAt: now, revokedBy: actor.id })
      .where(eq(schema.apiTokens.id, id));
    await audit(tx, {
      action: 'api.token_revoke',
      actorId: actor.id,
      targetType: 'api_token',
      targetId: id,
      details: { kind, name: row.name, prefix: row.prefix },
      ip: actor.ip,
    });
  });
}

export interface AuthenticatedToken {
  id: string;
  scopes: ReadonlySet<string>;
}

const lastUsedWritten = new Map<string, number>();

/**
 * The active token of a kind a request presents, or null when it is unknown, of the other kind,
 * revoked or expired. Looked up by its hash, so the stored value never meets the presented one.
 */
export async function authenticateToken(
  db: Database,
  kind: TokenKind,
  token: string,
  now = new Date(),
): Promise<AuthenticatedToken | null> {
  if (!token.startsWith(KINDS[kind].prefix) || token.length > 200) return null;
  const [row] = await db
    .select({
      id: schema.apiTokens.id,
      scopes: schema.apiTokens.scopes,
      expiresAt: schema.apiTokens.expiresAt,
      revokedAt: schema.apiTokens.revokedAt,
    })
    .from(schema.apiTokens)
    .where(and(eq(schema.apiTokens.tokenHash, sha256Hex(token)), eq(schema.apiTokens.kind, kind)));
  if (!row || statusOf(row, now) !== 'active') return null;
  const last = lastUsedWritten.get(row.id) ?? 0;
  if (now.getTime() - last >= LAST_USED_INTERVAL_MS) {
    lastUsedWritten.set(row.id, now.getTime());
    await db
      .update(schema.apiTokens)
      .set({ lastUsedAt: now })
      .where(eq(schema.apiTokens.id, row.id));
  }
  return { id: row.id, scopes: new Set(row.scopes) };
}

/** All Delivery Tokens, newest first. */
export function listDeliveryTokens(db: Executor, now = new Date()): Promise<TokenRecord[]> {
  return listTokens(db, 'delivery', now);
}

/** Issues a Delivery Token; see `issueToken`. */
export function issueDeliveryToken(
  db: Database,
  input: IssueTokenInput,
  actor: Actor,
  now = new Date(),
): Promise<{ token: string; id: string }> {
  return issueToken(db, 'delivery', input, actor, now);
}

/** Revokes a Delivery Token; see `revokeToken`. */
export function revokeDeliveryToken(
  db: Database,
  id: string,
  actor: Actor,
  now = new Date(),
): Promise<void> {
  return revokeToken(db, 'delivery', id, actor, now);
}

/** The active Delivery Token a request presents; see `authenticateToken`. */
export function authenticateDeliveryToken(
  db: Database,
  token: string,
  now = new Date(),
): Promise<AuthenticatedToken | null> {
  return authenticateToken(db, 'delivery', token, now);
}
