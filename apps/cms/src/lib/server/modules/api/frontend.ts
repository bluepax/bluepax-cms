// The one frontend of the instance (docs/spec/README.md chapter 15, "一个实例只对接一个前台";
// docs/adr/0012): its base URL is the `frontend.baseUrl` configuration item, edited on the
// "接入与 API" page; its preview secret is stored encrypted, shown once and rotated there,
// and so is the form key of the Inquiry API, as a hash (docs/adr/0044).
import { httpUrl } from '@bluepax/presets';
import { schema, type Database, type Executor } from '@bluepax/db';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit.ts';
import { instanceSettings, updateInstanceConfig } from '../../instance.ts';
import { decrypt, encrypt, randomToken, sha256Hex } from '../../security/crypto.ts';
import { emitSiteUpdated } from '../../webhooks/outbox.ts';
import { configInputError, InvalidInputError } from '../site/values.ts';
import { createPreviewToken, previewUrl, type PreviewTarget } from './preview.ts';
import type { Actor } from './tokens.ts';

export const FRONTEND_KEY = 'default';
/** Preview secrets start with this, so they are easy to recognise. */
export const PREVIEW_SECRET_PREFIX = 'bpxp_';
/** Form keys of the Inquiry API start with this. */
export const FORM_KEY_PREFIX = 'bpxf_';
/** `form_key_last_used_at` is written at most this often. */
const LAST_USED_INTERVAL_MS = 60_000;

export interface FrontendState {
  baseUrl: string;
  previewSecretSet: boolean;
  previewSecretChangedAt: Date | null;
  formKeySet: boolean;
  formKeyChangedAt: Date | null;
  formKeyLastUsedAt: Date | null;
}

async function frontendRow(db: Executor) {
  const [row] = await db
    .select()
    .from(schema.frontends)
    .where(eq(schema.frontends.key, FRONTEND_KEY));
  return row;
}

export async function frontendState(db: Executor): Promise<FrontendState> {
  const config = await instanceSettings(db);
  const row = await frontendRow(db);
  return {
    baseUrl: config.frontend.baseUrl,
    previewSecretSet: Boolean(row?.previewSecret),
    previewSecretChangedAt: row?.previewSecretChangedAt ?? null,
    formKeySet: Boolean(row?.formKeyHash),
    formKeyChangedAt: row?.formKeyChangedAt ?? null,
    formKeyLastUsedAt: row?.formKeyLastUsedAt ?? null,
  };
}

/** Changes the frontend base URL (configuration `frontend.baseUrl`), audited with both values. */
export async function saveFrontendBaseUrl(
  db: Database,
  baseUrl: string,
  actor: Actor,
): Promise<string> {
  if (!httpUrl.safeParse(baseUrl).success) throw new InvalidInputError(['baseUrl']);
  return db.transaction(async (tx) => {
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (c) => ({
        ...c,
        frontend: { ...c.frontend, baseUrl },
      }));
    } catch (error) {
      configInputError(error, 'frontend');
    }
    const from = result.before.frontend.baseUrl;
    const to = result.after.frontend.baseUrl;
    if (from !== to) {
      await audit(tx, {
        action: 'api.frontend_update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'frontend',
        details: { baseUrl: { from, to } },
        ip: actor.ip,
      });
      await emitSiteUpdated(tx);
    }
    return to;
  });
}

/**
 * Creates or replaces the preview secret and returns it; this is the only time it is shown.
 * Preview links signed with the old secret stop working.
 */
export async function rotatePreviewSecret(
  db: Database,
  key: Buffer,
  actor: Actor,
  now = new Date(),
): Promise<string> {
  const secret = PREVIEW_SECRET_PREFIX + randomToken(32);
  await db.transaction(async (tx) => {
    const value = { previewSecret: encrypt(secret, key), previewSecretChangedAt: now };
    const [row] = await tx
      .insert(schema.frontends)
      .values({ key: FRONTEND_KEY, ...value })
      .onConflictDoUpdate({
        target: schema.frontends.key,
        set: { ...value, updatedAt: sql`now()` },
      })
      .returning({ id: schema.frontends.id });
    await audit(tx, {
      action: 'api.preview_secret_rotate',
      actorId: actor.id,
      targetType: 'frontend',
      targetId: row!.id,
      ip: actor.ip,
    });
  });
  return secret;
}

/** The current preview secret, or null before the first one is created. */
export async function previewSecret(db: Executor, key: Buffer): Promise<string | null> {
  const row = await frontendRow(db);
  return row?.previewSecret ? decrypt(row.previewSecret, key) : null;
}

/**
 * Creates or replaces the form key of the Inquiry API and returns it; this is the only time it
 * is shown, and only its hash is stored. There is one key: submissions with the old one are
 * refused from now on (docs/adr/0044).
 */
export async function rotateFormKey(db: Database, actor: Actor, now = new Date()): Promise<string> {
  const formKey = FORM_KEY_PREFIX + randomToken(32);
  await db.transaction(async (tx) => {
    const value = {
      formKeyHash: sha256Hex(formKey),
      formKeyChangedAt: now,
      formKeyLastUsedAt: null,
    };
    const [row] = await tx
      .insert(schema.frontends)
      .values({ key: FRONTEND_KEY, ...value })
      .onConflictDoUpdate({
        target: schema.frontends.key,
        set: { ...value, updatedAt: sql`now()` },
      })
      .returning({ id: schema.frontends.id });
    await audit(tx, {
      action: 'api.form_key_rotate',
      actorId: actor.id,
      targetType: 'frontend',
      targetId: row!.id,
      ip: actor.ip,
    });
  });
  return formKey;
}

/** Whether a request presents the current form key; looked up by its hash, like tokens. */
export async function validFormKey(
  db: Database,
  formKey: string,
  now = new Date(),
): Promise<boolean> {
  if (!formKey.startsWith(FORM_KEY_PREFIX) || formKey.length > 200) return false;
  const [row] = await db
    .select({ id: schema.frontends.id, lastUsedAt: schema.frontends.formKeyLastUsedAt })
    .from(schema.frontends)
    .where(eq(schema.frontends.formKeyHash, sha256Hex(formKey)));
  if (!row) return false;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_INTERVAL_MS) {
    await db
      .update(schema.frontends)
      .set({ formKeyLastUsedAt: now })
      .where(eq(schema.frontends.id, row.id));
  }
  return true;
}

/** Thrown when a preview link is asked for before an admin has created the preview secret. */
export class PreviewUnavailableError extends Error {
  override name = 'PreviewUnavailableError';
}

/**
 * A signed preview link of a page, post or catalog item language version (chapter 6, "带签名的预览链接"), to
 * the frontend's preview route. Null when that language version does not exist.
 */
export async function createPreviewLink(
  db: Executor,
  key: Buffer,
  target: PreviewTarget,
  now = new Date(),
): Promise<{ url: string; expiresAt: Date } | null> {
  if (!z.uuid().safeParse(target.id).success) return null;
  const t =
    target.type === 'page'
      ? schema.pagesTranslations
      : target.type === 'post'
        ? schema.postsTranslations
        : schema.catalogItemsTranslations;
  const [row] = await db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.entityId, target.id), eq(t.locale, target.locale)));
  if (!row) return null;
  const secret = await previewSecret(db, key);
  if (!secret) throw new PreviewUnavailableError('no preview secret');
  const { baseUrl } = (await instanceSettings(db)).frontend;
  const { token, expiresAt } = createPreviewToken(secret, target, now);
  return { url: previewUrl(baseUrl, token), expiresAt };
}
