import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { requirePermission, requireUser } from '#lib/server/guard.ts';
import { AI_MANAGE, AI_USE } from '#lib/server/modules/ai/settings.ts';
import { can } from '#lib/server/modules/users/auth.ts';
import type { LayoutServerLoad } from './$types';

// The ai module's pages (chapter 14, "AI 供应商", "写作", "品牌事实库", "提示词模板";
// docs/adr/0074–0076), only while the module is on (404 otherwise): the providers, the usage
// and the prompt templates for admins (`ai.manage`), writing and the brand fact library for
// whoever may use AI (`ai.use`). The layout lets in who holds either and tells the tabs which; pages and actions
// check their own permission again, since actions skip layout loads.
export const load: LayoutServerLoad = ({ locals }) => {
  const user = requireUser(locals);
  if (can(user, AI_MANAGE)) requirePermission(locals, AI_MANAGE);
  else if (can(user, AI_USE)) requirePermission(locals, AI_USE);
  else if (user.inactiveModules?.has('ai')) error(404, m.error_not_found());
  else error(403, m.forbidden());
  return { aiTabs: { manage: can(user, AI_MANAGE), use: can(user, AI_USE) } };
};
