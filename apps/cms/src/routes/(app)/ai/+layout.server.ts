import { requirePermission } from '#lib/server/guard.ts';
import { AI_MANAGE } from '#lib/server/modules/ai/settings.ts';
import type { LayoutServerLoad } from './$types';

// The ai module's pages (chapter 14, "AI 供应商"; docs/adr/0074): the providers and the usage,
// both for admins only, and only while the module is on (404 otherwise). Pages and actions
// check again, since actions skip layout loads.
export const load: LayoutServerLoad = ({ locals }) => {
  requirePermission(locals, AI_MANAGE);
  return {};
};
