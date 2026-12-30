// Translations for the inputs of a form (docs/spec/README.md chapter 14, "名称的翻译";
// docs/adr/0080): the texts a form sends come back in another content language, and nothing is
// saved. Needs `ai.use` and the permission that saves that kind of form; 404 while the `ai`
// module is off. Only JSON from the admin's own pages is accepted.
import { error, json } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { checkedTransport } from '#lib/server/modules/ai/adapters.ts';
import { fillPermission, fillTranslations, parseFillRequest } from '#lib/server/modules/ai/fill.ts';
import { AI_USE } from '#lib/server/modules/ai/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { aiEndpointOverride, encryptionKey, getDatabase } from '#lib/server/runtime.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, request, url }) => {
  const user = requirePermission(locals, AI_USE);
  const origin = request.headers.get('origin');
  const type = request.headers.get('content-type') ?? '';
  if ((origin !== null && origin !== url.origin) || !type.startsWith('application/json')) {
    error(403, m.forbidden());
  }
  const input = parseFillRequest(await request.json().catch(() => null));
  if (!input) error(400, m.error_not_found());
  if (!can(user, fillPermission(input.kind))) error(403, m.forbidden());

  const result = await fillTranslations(
    getDatabase(),
    {
      encryptionKey: encryptionKey(),
      transport: checkedTransport(aiEndpointOverride()),
      localPrefix: aiEndpointOverride(),
    },
    user.id,
    input,
  );
  return result.ok ? json({ texts: result.texts }) : json({ error: result.error }, { status: 422 });
};
