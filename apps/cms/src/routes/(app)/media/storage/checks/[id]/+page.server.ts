import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission } from '#lib/server/guard.ts';
import { siteTimeZone } from '#lib/server/instance.ts';
import { STORAGE_PERMISSION, mediaContext } from '#lib/server/media-actions.ts';
import { storageCheck } from '#lib/server/modules/media/origin-check.ts';
import type { PageServerLoad } from './$types';

// The full report of one origin check of the frontend (docs/adr/0031): every page with its
// outcome and every address with where it points, where it should, the answer and the recorded
// headers. Admins only, like the storage settings.
export const load: PageServerLoad = async ({ locals, params, depends }) => {
  requirePermission(locals, STORAGE_PERMISSION);
  // Reloaded while the check is still queued or running.
  depends('app:storage-check');
  const { db } = mediaContext();
  const [check, timeZone] = await Promise.all([storageCheck(db, params.id), siteTimeZone(db)]);
  if (!check) error(404, m.error_not_found());
  return { check, timeZone };
};
