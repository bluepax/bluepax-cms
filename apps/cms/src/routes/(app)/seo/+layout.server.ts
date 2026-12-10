import { requirePermission } from '#lib/server/guard.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import { SEO_EDIT, SEO_MANAGE } from '#lib/server/seo-actions.ts';
import type { LayoutServerLoad } from './$types';

// The SEO area (docs/adr/0023): editors work on the defaults, the redirect table and the 404
// log; robots and the site verification tags are admin only. Pages and actions check again,
// since actions skip layout loads.
export const load: LayoutServerLoad = ({ locals }) => {
  const user = requirePermission(locals, SEO_EDIT);
  return { canManage: can(user, SEO_MANAGE) };
};
