import {
  DELIVERY_SCOPES,
  MANAGEMENT_SCOPES,
  type DeliveryScope,
  type ManagementScope,
  type TokenKind,
} from '@bluepax/db';
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { OPERATIONS } from '#lib/server/delivery/operations.ts';
import { MANAGE_OPERATIONS } from '#lib/server/manage/operations.ts';
import { field, requirePermission } from '#lib/server/guard.ts';
import { clientIp } from '#lib/server/http.ts';
import {
  frontendState,
  rotateFormKey,
  rotatePreviewSecret,
  saveFrontendBaseUrl,
} from '#lib/server/modules/api/frontend.ts';
import { API_MANAGE } from '#lib/server/modules/api/manifest.ts';
import {
  listDeliveries,
  resendDelivery,
  rotateWebhookSecret,
  saveWebhookSettings,
  sendTestEvent,
  WebhookError,
  webhookState,
} from '#lib/server/modules/api/webhooks.ts';
import {
  issueToken,
  listTokens,
  revokeToken,
  TOKEN_EXPIRY_DAYS,
  type Actor,
} from '#lib/server/modules/api/tokens.ts';
import { InvalidInputError } from '#lib/server/modules/site/values.ts';
import { activeModules } from '#lib/server/instance.ts';
import { registry } from '#lib/server/modules.ts';
import { encryptionKey, getDatabase } from '#lib/server/runtime.ts';
import type { Actions, PageServerLoad } from './$types';

// "接入与 API" (chapter 15, docs/adr/0012, 0022, 0025): the frontend base URL, Delivery Tokens,
// Management Tokens, the preview secret, the form key (docs/adr/0044), the webhook with its deliveries, and the API
// documentation with a console. Admin only (`api.manage`): editors get 403, also for every form.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, API_MANAGE);
  const db = getDatabase();
  // A delivery that went through needs nobody: the list opens with the failed ones.
  const failedOnly = url.searchParams.get('deliveries') !== 'all';
  return {
    frontend: await frontendState(db),
    /** The form key belongs to the inquiries module and is shown while that is on. */
    inquiries: (await activeModules(db, registry)).has('inquiries'),
    webhook: await webhookState(db),
    deliveries: await listDeliveries(db, { failedOnly }),
    failedOnly,
    tokens: await listTokens(db, 'delivery'),
    scopes: [...DELIVERY_SCOPES],
    managementTokens: await listTokens(db, 'management'),
    managementScopes: [...MANAGEMENT_SCOPES],
    expiryDays: [...TOKEN_EXPIRY_DAYS],
    apis: [
      {
        id: 'delivery' as const,
        prefix: '/api/delivery/v1',
        operations: OPERATIONS.map((op) => ({
          operationId: op.operationId,
          path: op.path,
          summary: op.summary,
          params: op.params.map((p) => ({ name: p.name, in: p.in, required: p.required })),
        })),
      },
      {
        id: 'management' as const,
        prefix: '/api/manage/v1',
        operations: MANAGE_OPERATIONS.map((op) => ({
          operationId: op.operationId,
          path: op.path,
          summary: op.summary,
          params: [],
        })),
      },
    ],
  };
};

/** Runs one form of the page; invalid input comes back as 400 with the form's name and fields. */
async function apiAction<T>(
  event: RequestEvent,
  name: string,
  run: (form: FormData, actor: Actor) => Promise<T>,
) {
  const user = requirePermission(event.locals, API_MANAGE);
  const form = await event.request.formData();
  try {
    return { saved: name, result: await run(form, { id: user.id, ip: clientIp(event) }) };
  } catch (err) {
    if (err instanceof WebhookError) {
      if (err.code === 'not_found') error(404, m.error_not_found());
      return fail(err.code === 'in_progress' ? 409 : 400, {
        failed: name,
        invalid: [],
        reason: err.code,
      });
    }
    if (!(err instanceof InvalidInputError)) throw err;
    if (err.fields.includes('not_found')) error(404, m.error_not_found());
    return fail(400, {
      failed: name,
      invalid: err.fields,
      ...(err.reason && { reason: err.reason }),
      ...(err.details && { details: err.details }),
    });
  }
}

/** Issues a token of a kind from the form of its card. */
async function issue<K extends TokenKind>(
  form: FormData,
  actor: Actor,
  kind: K,
  scopes: readonly (K extends 'delivery' ? DeliveryScope : ManagementScope)[],
): Promise<{ token: string }> {
  const days = Number(field(form, 'expiresInDays'));
  const picked = form.getAll('scopes');
  const { token } = await issueToken(
    getDatabase(),
    kind,
    {
      name: field(form, 'name'),
      scopes: scopes.filter((s) => picked.includes(s)),
      expiresInDays: (TOKEN_EXPIRY_DAYS as readonly number[]).includes(days)
        ? (days as (typeof TOKEN_EXPIRY_DAYS)[number])
        : null,
    },
    actor,
  );
  // Shown once, in this response only.
  return { token };
}

export const actions: Actions = {
  frontend: (event) =>
    apiAction(event, 'frontend', async (form, actor) => {
      await saveFrontendBaseUrl(getDatabase(), field(form, 'baseUrl'), actor);
      return null;
    }),
  issue: (event) =>
    apiAction(event, 'issue', (form, actor) => issue(form, actor, 'delivery', DELIVERY_SCOPES)),
  revoke: (event) =>
    apiAction(event, 'revoke', async (form, actor) => {
      await revokeToken(getDatabase(), 'delivery', field(form, 'id'), actor);
      return null;
    }),
  issueManagement: (event) =>
    apiAction(event, 'issueManagement', (form, actor) =>
      issue(form, actor, 'management', MANAGEMENT_SCOPES),
    ),
  revokeManagement: (event) =>
    apiAction(event, 'revokeManagement', async (form, actor) => {
      await revokeToken(getDatabase(), 'management', field(form, 'id'), actor);
      return null;
    }),
  preview: (event) =>
    apiAction(event, 'preview', async (_form, actor) => ({
      secret: await rotatePreviewSecret(getDatabase(), encryptionKey(), actor),
    })),
  formKey: (event) =>
    apiAction(event, 'formKey', async (_form, actor) => {
      const db = getDatabase();
      if (!(await activeModules(db, registry)).has('inquiries')) error(404, m.error_not_found());
      // Shown once, in this response only.
      return { formKey: await rotateFormKey(db, actor) };
    }),
  webhook: (event) =>
    apiAction(event, 'webhook', async (form, actor) => {
      await saveWebhookSettings(
        getDatabase(),
        { url: field(form, 'webhookUrl'), allowPrivate: form.get('allowPrivate') === 'on' },
        actor,
      );
      return null;
    }),
  webhookSecret: (event) =>
    apiAction(event, 'webhookSecret', async (_form, actor) => ({
      // Shown once, in this response only.
      secret: await rotateWebhookSecret(getDatabase(), encryptionKey(), actor),
    })),
  webhookTest: (event) =>
    apiAction(event, 'webhookTest', async (_form, actor) => ({
      id: await sendTestEvent(getDatabase(), actor),
    })),
  resend: (event) =>
    apiAction(event, 'resend', async (form, actor) => ({
      id: await resendDelivery(getDatabase(), field(form, 'id'), actor),
    })),
};
