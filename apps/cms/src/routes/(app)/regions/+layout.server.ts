import { requirePermission } from '#lib/server/guard.ts';
import { exportInstanceConfig } from '#lib/server/instance.ts';
import { REGIONS_PERMISSION } from '#lib/server/modules/regions/manifest.ts';
import { getDatabase } from '#lib/server/runtime.ts';
import type { LayoutServerLoad } from './$types';

// Regions and offices (chapter 4, "区域与分部"; docs/adr/0036): admins only, and only while the
// module is on (404 otherwise). Actions check again since they skip layout loads.
export const load: LayoutServerLoad = async ({ locals }) => {
  requirePermission(locals, REGIONS_PERMISSION);
  const { languages, regions } = await exportInstanceConfig(getDatabase());
  return {
    languages: languages.content,
    primaryLanguage: languages.primary,
    relationTypes: regions.relationTypes,
  };
};
