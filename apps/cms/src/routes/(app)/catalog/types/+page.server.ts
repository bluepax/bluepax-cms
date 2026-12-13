import { CATALOG_MANAGE } from '#lib/server/catalog-actions.ts';
import { requirePermission } from '#lib/server/guard.ts';
import { listTypes } from '#lib/server/modules/catalog/types.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  requirePermission(locals, CATALOG_MANAGE);
  return { types: await listTypes(getDatabase()), deleted: url.searchParams.has('deleted') };
};
