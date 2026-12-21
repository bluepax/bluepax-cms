import { requirePermission } from '#lib/server/guard.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import { listRegions } from '#lib/server/modules/regions/regions.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, REGIONS_PERMISSION);
  const deleted = url.searchParams.get('deleted');
  return {
    regions: await listRegions(getDatabase()),
    deleted: deleted === 'region' || deleted === 'office' ? deleted : null,
  };
};
