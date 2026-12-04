import { requirePermission } from '#lib/server/guard.ts';
import { listNotFound, NOT_FOUND_RANGES } from '#lib/server/modules/seo/not-found.ts';
import { exportInstanceConfig } from '#lib/server/instance.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import { SEO_EDIT } from '#lib/server/seo-actions.ts';
import type { PageServerLoad } from './$types';

// The 404 log (docs/adr/0023): paths the frontend reported, per range of days, most reported
// first, each with a link to add a redirect for it.
export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, SEO_EDIT);
  const db = getDatabase();
  const asked = Number(url.searchParams.get('days'));
  const days = (NOT_FOUND_RANGES as readonly number[]).includes(asked) ? asked : 7;
  const q = url.searchParams.get('q') ?? '';
  const [list, config] = await Promise.all([
    listNotFound(db, { days, q, page: Number(url.searchParams.get('page')) || 1 }),
    exportInstanceConfig(db),
  ]);
  return { list, days, q, ranges: NOT_FOUND_RANGES, keptDays: config.logs.notFoundDays };
};
