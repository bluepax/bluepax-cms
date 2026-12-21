// Processing state of media items (docs/adr/0028): the media pages and the site branding page ask
// for it while derived files are pending and reload once they are done. `?ids=<id>,<id>`, at most
// 100. Whoever may browse the library in the media picker may ask.
import { error, json } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requireUser } from '#lib/server/guard.ts';
import { mediaContext, PICKER_PERMISSIONS } from '#lib/server/media-actions.ts';
import { processingOf } from '#lib/server/modules/media/library.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import type { RequestHandler } from './$types';

const MAX_IDS = 100;

export const GET: RequestHandler = async ({ locals, url }) => {
  const user = requireUser(locals);
  if (!PICKER_PERMISSIONS.some((p) => can(user, p))) error(403, m.forbidden());
  const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, MAX_IDS);
  return json(
    { items: await processingOf(mediaContext().db, ids) },
    { headers: { 'cache-control': 'no-store' } },
  );
};
