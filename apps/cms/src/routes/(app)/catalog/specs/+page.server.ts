import { CATALOG_MANAGE } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { listSpecs } from '#lib/server/modules/catalog/specs.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_MANAGE);
  return { specs: await listSpecs(getDatabase()), deleted: url.searchParams.has('deleted') };
};
